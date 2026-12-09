const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { stripPriceHtml, scriptBlocks } = require('../utils/materialPriceHtml');
const { normalizeUnit, decimal, titleMatches, materialMatchTitle, supplierKey } = require('../utils/materialPricePolicy');
const { extractSupplierOffer, createSupplierPolicyCache } = require('./materialPriceSupplierAdapters');
const { createMaterialPriceCatalogs, rankCatalogCandidates } = require('./materialPriceCatalogs');
const { convertMaterialPriceOffer } = require('../utils/materialPriceConversion');
const { matchesAllowedPackageSize } = require('../utils/materialPricePackageSize');

const MAX_BYTES = 1024 * 1024;
// Discovery must not consume the product-page slots needed for independent
// suppliers. Both kinds of requests remain bounded, as does each request body.
const MAX_SEARCH_PAGES = 7;
const MAX_PRODUCT_PAGES = 10;
const MAX_CANDIDATES = 65;
const MAX_CANDIDATES_PER_SUPPLIER = 6;
const REQUEST_TIMEOUT_MS = 25000;
const EXTRACT_TIMEOUT_MS = 120000;
const ENGINE_TIMEOUT_MS = 8000;
const ENGINE_BUDGET_MS = 24000;
const DEFAULT_TIMING_POLICY = Object.freeze({ requestTimeoutMs: REQUEST_TIMEOUT_MS, extractTimeoutMs: EXTRACT_TIMEOUT_MS,
  engineTimeoutMs: ENGINE_TIMEOUT_MS, engineBudgetMs: ENGINE_BUDGET_MS, materialTimeoutMs: 300000,
  retryDelayMs: 500, transientCooldownMs: 60000, blockedCooldownMs: 300000 });
const DEFAULT_DOMAINS = ['elka-palka.ru', 'gostles.ru', 'emwoody.ru', 'shop.rvul.ru', 'gnature.ru', 'kraskivtsvet.ru', 'petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru'];
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function error(code) { return Object.assign(new Error(code), { code }); }
function aborted(signal) { return signal?.reason?.name === 'TimeoutError' ? error('TIMEOUT') : Object.assign(error('ABORT_ERR'), { name: 'AbortError' }); }
function checkAbort(signal) { if (signal?.aborted) throw aborted(signal); }
function deadlineSignal(signal, timeout) { return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]); }
function text(value) { return String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim(); }
function key(value) { return text(value).toLocaleLowerCase('ru').replaceAll('ё', 'е'); }
function timingPolicy(values = {}) {
  const policy = { ...DEFAULT_TIMING_POLICY };
  for (const field of Object.keys(policy)) if (values[field] !== undefined) {
    const minimum = field === 'retryDelayMs' ? 0 : 1;
    const maximum = field === 'retryDelayMs' ? 5000 : 300000;
    if (!Number.isSafeInteger(values[field]) || values[field] < minimum || values[field] > maximum) throw error('TIMING_POLICY');
    policy[field] = values[field];
  }
  return policy;
}
function transientFailure(failure) {
  return ['TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'RESPONSE_ABORTED'].includes(failure?.code)
    || failure?.name === 'AbortError' || failure?.code === 'HTTP_STATUS' && (failure.httpStatus === 429 || failure.httpStatus >= 500 && failure.httpStatus <= 599);
}
function retryAfter(headers) {
  const value = headers?.['retry-after'];
  if (typeof value !== 'string') return undefined;
  const delay = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}
function retryPause(milliseconds, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(aborted(signal)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function bounded(promise, signal, milliseconds) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (failure, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) reject(failure); else resolve(value);
    };
    const onAbort = () => finish(aborted(signal));
    const timer = setTimeout(() => finish(error('TIMEOUT')), Math.max(1, milliseconds));
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then((value) => finish(null, value), (failure) => finish(failure));
  });
}

function isPublicAddress(address) {
  if (net.isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  if (net.isIP(address) !== 6) return false;
  const first = parseInt(address.split(':')[0] || '0', 16);
  // Only global unicast IPv6. This also rejects IPv4-mapped/private addresses,
  // localhost, link-local, multicast, NAT64 and local-interface zone identifiers.
  if (first < 0x2000 || first > 0x3fff || first === 0x2002 || first === 0x3fff) return false;
  if (first === 0x2001) {
    const second = parseInt(address.split(':')[1] || '0', 16);
    if (second <= 0x1ff || second === 0xdb8) return false;
  }
  return !address.includes('%');
}

function publicUrl(value, base) {
  if (typeof value !== 'string' || value.length > 2048) throw error('UNSAFE_URL');
  let url;
  try { url = new URL(value, base); } catch { throw error('UNSAFE_URL'); }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/u, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || !hostname || hostname === 'localhost' || hostname.endsWith('.localhost')
    || hostname.endsWith('.local') || hostname.endsWith('.internal')
    || (net.isIP(hostname) ? !isPublicAddress(hostname) : !hostname.includes('.'))) throw error('UNSAFE_URL');
  url.hash = '';
  return url;
}

async function requestPage(url, address, { signal, timeout, allowRss = false, allowXml = false }) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    let request;
    let response;
    let settled = false;
    const finish = (failure, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) {
        response?.destroy();
        request?.destroy();
        reject(failure);
      } else resolve(result);
    };
    const onAbort = () => finish(aborted(signal));
    const timer = setTimeout(() => finish(error('TIMEOUT')), Math.max(1, timeout));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      request = https.request(url, {
        method: 'GET', agent: false, maxHeaderSize: 16384, rejectUnauthorized: true,
        headers: { Accept: allowRss || allowXml ? 'application/rss+xml,application/xml,text/xml;q=0.9' : 'text/html,application/ld+json,application/json,text/plain;q=0.8', 'Accept-Encoding': 'identity', 'User-Agent': 'LadogaMaterialPriceTracker/1.0' },
        // Pin the checked DNS answer instead of resolving again at connect time.
        lookup: (hostname, options, callback) => {
          if (typeof options === 'function') { callback = options; options = {}; }
          if (options?.all) callback(null, [address]);
          else callback(null, address.address, address.family);
        },
      }, (incoming) => {
        response = incoming;
        const headers = incoming.headers;
        incoming.on('error', (failure) => finish(failure));
        incoming.on('aborted', () => finish(error('RESPONSE_ABORTED')));
        if (incoming.statusCode !== 200) {
          finish(null, { status: incoming.statusCode, headers, body: Buffer.alloc(0) });
          incoming.destroy();
          return;
        }
        const length = headers['content-length'];
        if (length && /^\d+$/u.test(length) && BigInt(length) > BigInt(MAX_BYTES)) { finish(error('BODY_LIMIT')); return; }
        const contentType = headers['content-type'] || '';
        if (!/^(?:text\/(?:html|plain)|application\/(?:ld\+json|json|xhtml\+xml))(?:;|$)/iu.test(contentType)
          && !((allowRss || allowXml) && /^(?:text\/xml|application\/(?:rss\+xml|xml))(?:;|$)/iu.test(contentType))) {
          finish(error('CONTENT_TYPE')); return;
        }
        let size = 0;
        const chunks = [];
        incoming.on('data', (chunk) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_BYTES) { finish(error('BODY_LIMIT')); return; }
          chunks.push(bytes);
        });
        incoming.on('end', () => finish(null, { status: incoming.statusCode, headers, body: Buffer.concat(chunks) }));
      });
      request.on('error', (failure) => finish(failure));
      request.end();
    } catch (failure) { finish(failure); }
  });
}

async function fetchPublicPage(value, { signal, allowDomain = () => true, allowRss = false, allowXml = false, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + Math.max(1, Math.min(300000, timeoutMs));
  let url = publicUrl(value);
  for (let hop = 0; hop <= 3; hop++) {
    checkAbort(signal);
    if (!allowDomain(url.hostname)) throw error('SOURCE_DOMAIN');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }]
      : await bounded(dns.lookup(host, { all: true, verbatim: true }), signal, deadline - Date.now());
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) throw error('PRIVATE_ADDRESS');
    const page = await requestPage(url, addresses[0], { signal, timeout: deadline - Date.now(), allowRss, allowXml });
    if (REDIRECTS.has(page.status)) {
      if (hop === 3 || typeof page.headers.location !== 'string') throw error('REDIRECT_LIMIT');
      url = publicUrl(page.headers.location, url);
      continue;
    }
    if (page.status !== 200) throw Object.assign(error('HTTP_STATUS'), { httpStatus: page.status, retryAfterMs: retryAfter(page.headers) });
    let bytes = page.body;
    const encoding = page.headers['content-encoding'];
    const decoder = { gzip: zlib.gunzip, deflate: zlib.inflate, br: zlib.brotliDecompress }[encoding];
    if (encoding && encoding !== 'identity' && !decoder) throw error('CONTENT_ENCODING');
    if (decoder) {
      try { bytes = await bounded(promisify(decoder)(bytes, { maxOutputLength: MAX_BYTES }), signal, deadline - Date.now()); }
      catch (failure) { if (failure?.code === 'ERR_BUFFER_TOO_LARGE') throw error('BODY_LIMIT'); throw failure; }
    }
    if (bytes.length > MAX_BYTES) throw error('BODY_LIMIT');
    checkAbort(signal);
    const charset = /charset\s*=\s*["']?windows-1251/iu.test(page.headers['content-type']) ? 'windows-1251' : 'utf-8';
    return { url: url.href, html: new TextDecoder(charset).decode(bytes) };
  }
  throw error('REDIRECT_LIMIT');
}

function decodeHtml(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', thinsp: ' ', sup2: '²', sup3: '³', times: '×', ndash: '–', mdash: '—', rub: '₽' };
  return String(value || '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (original, entity) => {
    if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? original;
    const code = /^#x/iu.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
  });
}

function stripHtml(value) {
  return text(decodeHtml(stripPriceHtml(value)));
}

function jsonWithoutNumericRounding(value) {
  return JSON.parse(value.replace(/("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi,
    (original, quoted, number) => quoted || JSON.stringify(number)));
}

function structuredProducts(html) {
  const products = [];
  let collection = false;
  let visited = 0;
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 8 || ++visited > 400 || products.length >= 8) return;
    if (!Array.isArray(value)) {
      const types = [value['@type']].flat();
      if (types.some((type) => /(?:^|\/)(?:ItemList|CollectionPage|SearchResultsPage)$/u.test(type || ''))) collection = true;
      if (types.some((type) => /(?:^|\/)Product$/u.test(type || ''))) products.push(value);
    }
    for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child, depth + 1);
  }
  for (const [attributes, body] of scriptBlocks(html)) {
    if (!/\btype\s*=\s*["']application\/ld\+json["']/iu.test(attributes) || body.length > 150000) continue;
    try { visit(jsonWithoutNumericRounding(body)); } catch { /* Invalid metadata is not evidence. */ }
  }
  return { products, collection };
}

function preparePage(raw, initialUrl) {
  const page = typeof raw === 'string' ? { html: raw } : raw;
  if (!page || typeof page !== 'object') throw error('PAGE_FORMAT');
  const html = typeof page.html === 'string' ? page.html : '';
  const plain = typeof page.text === 'string' ? text(page.text) : stripHtml(html);
  if (Buffer.byteLength(html || plain, 'utf8') > MAX_BYTES) throw error('BODY_LIMIT');
  const metadata = html ? structuredProducts(html) : { products: Array.isArray(page.structuredProducts) ? page.structuredProducts.slice(0, 8) : [], collection: false };
  const { products, collection } = metadata;
  const h1 = stripHtml(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/iu)?.[1]);
  const title = h1 || text(page.title) || stripHtml(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1]);
  if (/подтвердите[^.]{0,80}(?:не робот|человек)|проверка безопасности|verify (?:that )?you are human|captcha challenge|unusual traffic|bots use duckduckgo|access denied|enable javascript and cookies/iu.test(plain + ' ' + title)
    || (plain.length < 2000 && /(?:anomaly\.js|showcaptcha|smartcaptcha|captcha-form)/iu.test(html))) throw error('CAPTCHA');
  const serialized = products.map((product) => JSON.stringify(product)).join('\n');
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/iu)?.[1];
  const mainText = main ? stripHtml(main) : plain;
  const position = title ? key(mainText).indexOf(key(title)) : -1;
  const focused = mainText.slice(Math.max(0, position - 150), Math.max(0, position - 150) + 3900);
  const hints = [];
  for (const pattern of [/моск(?:ва|ве|вы|ву|овская\s+область)/iu, /(?:с\s+НДС|включая\s+НДС|НДС\s+включ[её]н)/iu, /(?:в\s+наличии|in\s+stock)/iu]) {
    const match = pattern.exec(plain);
    if (match) hints.push(plain.slice(Math.max(0, match.index - 50), match.index + 130));
  }
  return {
    url: publicUrl(page.url || initialUrl).href, title, hasPrimaryTitle: Boolean(h1), products, collection,
    groundText: text(plain + '\n' + serialized),
    text: text(focused + '\nJSON-LD: ' + serialized.slice(0, 1600) + '\n' + hints.join('\n')).slice(0, 6200),
  };
}

function priceText(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/[\s\u00a0\u202f]/gu, '').replace(',', '.');
  return decimal(clean) ? clean : null;
}
function comparablePrice(value) { return priceText(value)?.replace(/^0+(?=\d)/u, '').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, ''); }
function pricesIn(value) {
  return [...value.matchAll(/(?<![\d.,])(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?(?![\d.,])/gu)];
}
function unitIn(value, unit) {
  const aliases = {
    шт: ['шт', 'штука', 'штуку', 'штук'], м2: ['м²', 'м2', 'кв. м', 'кв.м', 'квадратный метр'],
    м3: ['м³', 'м3', 'куб. м', 'куб.м', 'кубический метр'], мп: ['пог. м', 'пог.м', 'п.м', 'погонный метр'],
    компл: ['компл', 'комплект', 'комплекта'], рул: ['рул', 'рулон', 'рулона'], '10л': ['10л', '10 л', '10 литров'],
  };
  return (aliases[normalizeUnit(unit)] || [unit]).some((alias) => {
    const escaped = key(alias).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s*');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(value);
  });
}
function quotedPriceBasis(quote, match) {
  const following = quote.slice(match.index + match[0].length, match.index + match[0].length + 100);
  const basis = following.match(/^\s*(?:(?:₽|руб(?:\.|ля|лей)?|RUB)\s*)?(?:\/|за(?=\s|\d))\s*(?:(\d+(?:[.,]\d+)?)\s*)?(м[²³23]|кв\.?\s*м|куб\.?\s*м|пог\.?\s*м|п\.?\s*м|мп|м|шт\.?|штук(?:а|у|и|ов)?|лист(?:а|ов)?|уп\.?|упак\.?|упаковк[ауи]|упаковок|кг|компл\.?|комплект(?:а)?|рул\.?|рулон(?:а)?)(?=$|[^\p{L}\p{N}])/iu);
  if (!basis) return null;
  const sourceUnit = /^упаковк[ауи]$/iu.test(basis[2]) ? 'упаковка' : basis[2];
  return { quantity: basis[1] || '1', unit: sourceUnit };
}
function productOffers(product) { return [product?.offers || []].flat().filter((offer) => offer && typeof offer === 'object' && !/AggregateOffer/u.test(offer['@type'] || '')); }
function productUnit(product, offer) {
  return offer.unitText || offer.priceSpecification?.referenceQuantity?.unitText || offer.priceSpecification?.unitText
    || product.unitText || (product.additionalProperty || []).find?.((property) => /единиц|unit/iu.test(property.name || ''))?.value;
}
function conditionalOffer(product, offer) {
  const present = (value) => value !== undefined && value !== null && value !== false && value !== ''
    && (!Array.isArray(value) || value.length > 0);
  const restrictedQuantity = (value) => {
    if (!present(value)) return false;
    if (Array.isArray(value)) return value.some(restrictedQuantity);
    if (typeof value === 'object') {
      const bounds = ['value', 'minValue', 'maxValue', 'minimumValue', 'maximumValue'].filter((field) => present(value[field]));
      return !bounds.length || bounds.some((field) => restrictedQuantity(value[field]));
    }
    const raw = String(value).trim();
    if (/^0+(?:[.,]0+)?$/u.test(raw)) return false;
    const amount = decimal(raw);
    return !amount || amount > decimal('1');
  };
  const restrictedPriceBasis = (value) => {
    if (!present(value)) return false;
    if (Array.isArray(value)) return value.some(restrictedPriceBasis);
    if (typeof value === 'object') {
      const bounds = ['value', 'minValue', 'maxValue', 'minimumValue', 'maximumValue'].filter(field => present(value[field]));
      return !bounds.length || bounds.some(field => restrictedPriceBasis(value[field]));
    }
    return decimal(String(value).trim()) !== decimal('1');
  };
  const specifications = [product?.priceSpecification || [], offer?.priceSpecification || []].flat();
  for (const context of [product, offer, ...specifications]) {
    if (!context || typeof context !== 'object') continue;
    if (['validForMemberTier', 'eligibleCustomerType', 'requiresMembership', 'isMemberPrice', 'memberPrice',
      'coupon', 'couponCode', 'discountCode', 'promoCode', 'eligibleTransactionVolume', 'billingDuration', 'priceComponent']
      .some((field) => present(context[field]))) return true;
    if (restrictedPriceBasis(context.referenceQuantity)) return true;
    if (['eligibleQuantity', 'minimumOrderQuantity', 'minimumQuantity', 'minOrderQuantity', 'minimumOrder', 'minOrder']
      .some((field) => restrictedQuantity(context[field]))) return true;
    if (/member|loyalty|coupon|promo.?code|club|subscription|strikethrough|listprice|msrp|conditional|compoundpricespecification|по\s+(?:карте|купону)|с\s+(?:картой|промокодом)|клубн|оптов|минимальн|от\s+\d/iu
      .test(text([context['@type'], context.priceType, context.name, context.description].filter(Boolean).join(' ')))) return true;
  }
  return false;
}
function regionOf(value) {
  if (/московск(?:ая|ой|ую)\s+област(?:ь|и)/iu.test(value)) return 'Московская область';
  return /(?:^|[^\p{L}])москв(?:а|е|ы|у|ой)(?:$|[^\p{L}])/iu.test(value) ? 'Москва' : null;
}

function groundedOffer(offer, page, entry, unit, onReject) {
  const reject = (code) => { onReject?.(code); return null; };
  if (!offer || offer.match !== true || offer.inStock !== true || ![true, null].includes(offer.vatIncluded)
    || offer.condition !== 'new' || offer.priceKind !== 'exact') return reject('OFFER_FACTS_NOT_PROVEN');
  const price = priceText(offer.price);
  const quote = text(offer.evidenceQuote);
  if (!price) return reject('INVALID_PRICE');
  if (quote.length < 8 || quote.length > 2000 || !page.groundText.includes(quote)) return reject('QUOTE_NOT_GROUNDED');
  if (normalizeUnit(offer.unit) !== normalizeUnit(unit.value)) return reject('UNIT_MISMATCH');
  const product = page.products.find((candidate) => key(candidate.name) && (key(candidate.name).includes(key(offer.title)) || key(offer.title).includes(key(candidate.name))));
  const actualTitle = product?.name || (key(page.title).includes(key(offer.title)) ? page.title : '');
  if (!key(offer.title) || !actualTitle || !titleMatches(materialMatchTitle(entry), actualTitle)) return reject('PRODUCT_MISMATCH');
  // Without a product-level structured offer, the quote itself must bind the
  // requested title to its price; a cheap recommendation elsewhere is not proof.
  if (!product && !key(quote).includes(key(offer.title))) return reject('PRODUCT_PRICE_NOT_BOUND');
  const listedOffers = product ? productOffers(product) : [];
  if (listedOffers.some((listed) => priceText(listed.price)) && !listedOffers.some((listed) => comparablePrice(listed.price) === comparablePrice(price))) return reject('PRICE_MISMATCH');
  const listed = listedOffers.find((candidate) => comparablePrice(candidate.price) === comparablePrice(price));
  if (conditionalOffer(product, listed) || (!listed && listedOffers.some((candidate) => conditionalOffer(product, candidate)))) return reject('CONDITIONAL_PRICE');
  if (listed?.priceCurrency && listed.priceCurrency !== 'RUB') return reject('CURRENCY_MISMATCH');
  // A price-specific structured unit takes precedence over words elsewhere in
  // the quotation (for example, a sheet's area next to its piece count). A model
  // cannot relabel a published area or pack price as the requested unit.
  const listedUnit = text(productUnit(product || {}, listed || {}));
  if (listedUnit && normalizeUnit(listedUnit) !== normalizeUnit(unit.value)) return reject('UNIT_MISMATCH');
  const quotedUnit = unitIn(quote, offer.unit);
  const priceMatches = pricesIn(quote).filter((match) => {
    if (comparablePrice(match[0]) !== comparablePrice(price)) return false;
    const following = quote.slice(match.index + match[0].length, match.index + match[0].length + 18);
    const preceding = quote.slice(Math.max(0, match.index - 18), match.index);
    if (/(?:^|[^\p{L}])(?:от|from)\s*$/iu.test(preceding)) return false;
    return listed?.priceCurrency === 'RUB' || /^\s*(?:₽|руб(?:\.|ля|лей)?|RUB)(?:$|[^\p{L}])/iu.test(following)
      || /(?:₽|руб(?:\.|ля|лей)?|RUB)\s*[:=]?\s*$/iu.test(preceding);
  });
  if (!priceMatches.length) return reject('PRICE_NOT_PROVEN');
  const quoteBases = priceMatches.map(match => quotedPriceBasis(quote, match)).filter(Boolean);
  if (!quotedUnit && !listedUnit && !quoteBases.length) return reject('UNIT_NOT_PROVEN');
  if (quoteBases.length) {
    const sameUnitBases = quoteBases.filter(basis => normalizeUnit(basis.unit) === normalizeUnit(unit.value) || unitIn(basis.unit, offer.unit));
    if (!sameUnitBases.length) return reject('UNIT_MISMATCH');
    if (!sameUnitBases.some(basis => decimal(basis.quantity) === decimal('1'))) return reject('PRICE_BASIS_MISMATCH');
  }
  const body = page.groundText;
  const negativeStock = /нет\s+в\s+наличии|не\s+в\s+наличии|нет\s+на\s+складе|out\s+of\s+stock/iu;
  const hasStock = listed?.availability ? /(?:^|\/)InStock$/u.test(listed.availability)
    : !negativeStock.test(body) && /(?:^|[^\p{L}])в\s+наличии(?:$|[^\p{L}])|in\s+stock/iu.test(body);
  const vatFlags = [product?.valueAddedTaxIncluded, listed?.valueAddedTaxIncluded,
    ...[product?.priceSpecification || [], listed?.priceSpecification || []].flat().map(specification => specification?.valueAddedTaxIncluded)];
  const vatFlag = vatFlags.includes(false) ? false : vatFlags.includes(true) ? true : undefined;
  const negativeVat = /без\s+ндс|ндс\s+не\s+(?:включ|уч)/iu;
  const hasVat = typeof vatFlag === 'boolean' ? vatFlag : !negativeVat.test(body)
    && /(?:с\s+ндс|включая\s+ндс|ндс\s+(?:включ[её]н|учт[её]н)|включа(?:ет|ют)\s+ндс)/iu.test(body);
  const nativeRetail = Boolean(product && key(product.name) === key(page.title) && listed
    && (!product.url || product.url === page.url) && (!listed.url || listed.url === page.url)
    && /(?:^|\/)Offer$/u.test(listed['@type'] || '') && listed.priceCurrency === 'RUB'
    && /(?:^|\/)InStock$/u.test(listed.availability || '')
    && [product.itemCondition, listed.itemCondition].filter(Boolean).length > 0
    && [product.itemCondition, listed.itemCondition].filter(Boolean).every(condition => /(?:^|\/)NewCondition$/u.test(condition)));
  const unstatedVat = vatFlag !== false && !negativeVat.test(body) && !hasVat && nativeRetail;
  const region = regionOf(body);
  if (!hasStock) return reject('STOCK_NOT_PROVEN');
  if (!hasVat && !unstatedVat) return reject('VAT_NOT_PROVEN');
  if (!region) return reject('REGION_NOT_PROVEN');
  if (/нет\s+в\s+наличии|не\s+в\s+наличии|без\s+ндс|ндс\s+не\s+(?:включ|уч)/iu.test(quote)) return reject('CONTRADICTORY_EVIDENCE');
  if (/уцен[её]н|б\s*\/\s*у|витринный\s+образец|восстановлен/iu.test(actualTitle + ' ' + quote)
    || [product?.itemCondition, listed?.itemCondition].some(condition => /UsedCondition|RefurbishedCondition/u.test(condition || ''))) return reject('CONDITION_NOT_NEW');
  return {
    ...offer, title: text(actualTitle), url: page.url, supplier: new URL(page.url).hostname.replace(/^www\./u, ''),
    price, unit: offer.unit, inStock: true, vatIncluded: hasVat ? true : null, retailPrice: nativeRetail,
    taxStatus: hasVat ? 'included' : 'not-stated', region, currency: 'RUB',
    condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, verified: true,
  };
}

function* directOffers(page, entry, unit) {
  for (const product of page.products) {
    if (!titleMatches(materialMatchTitle(entry), product.name)) continue;
    const listed = productOffers(product).toSorted((left, right) => Number(normalizeUnit(productUnit(product, right)) === normalizeUnit(unit.value))
      - Number(normalizeUnit(productUnit(product, left)) === normalizeUnit(unit.value)));
    for (const offer of listed) {
      const sourceUnit = text(productUnit(product, offer));
      if (conditionalOffer(product, offer) || !priceText(offer.price) || !sourceUnit || offer.priceCurrency !== 'RUB'
        || !/(?:^|\/)InStock$/u.test(offer.availability || '')
        || !/(?:^|\/)NewCondition$/u.test(offer.itemCondition || product.itemCondition || '')) continue;
      const actualUnit = normalizeUnit(sourceUnit) === normalizeUnit(unit.value) ? unit.value : sourceUnit;
      const candidate = groundedOffer({ title: product.name, price: offer.price, unit: actualUnit,
        inStock: true, vatIncluded: true, condition: 'new', priceKind: 'exact', match: true,
        evidenceQuote: JSON.stringify(product) }, page, entry, { value: actualUnit });
      if (candidate) yield candidate;
    }
  }
}

function logicalPackageOffer(offer, page) {
  if (!offer || normalizeUnit(offer.unit) !== 'шт') return offer;
  const packageWord = /(?:^|[^\p{L}])(уп\.?|упак(?:овк[аеиу])?\.?|пачк[аеиу]|рулон[ае]?|пакет)(?=$|[^\p{L}])/iu;
  const primary = page.products.find(product => key(product.name) === key(offer.title));
  const properties = (Array.isArray(primary?.additionalProperty) ? primary.additionalProperty : []).slice(0, 60)
    .filter(property => property && typeof property.name === 'string' && ['string', 'number'].includes(typeof property.value))
    .map(property => ({ name: key(property.name), value: text(property.value) })).filter(property => property.value.length <= 300);
  const titlePackage = offer.title.match(packageWord)?.[1];
  const packaging = properties.find(property => /^(?:тип упаковки|вид упаковки|упаковка|форма поставки)$/u.test(property.name)
    && /^(?:рулон|упаковка|упак\.?|пачка|пакет)$/iu.test(property.value));
  const countProperty = properties.find(property => /^(?:количество (?:штук|плит|листов) в упаковке|количество в упаковке|упаковка)$/u.test(property.name)
    && /^\d{1,6}(?:\s+(?:шт\.?|штук|плит|листов))?$/iu.test(property.value));
  const areaProperty = properties.find(property => /^(?:площадь(?: в)? (?:упаковки|упаковке|рулона|рулоне)|площадь,?\s*(?:м²|м2|кв\.?\s*м\.?))$/u.test(property.name)
    && /^\d+(?:[.,]\d+)?(?:\s*(?:м²|м2|кв\.?\s*м\.?))?$/iu.test(property.value));
  const titleCount = offer.title.match(/(?:^|[^\d.,])(\d+)\s*(?:шт\.?|штук|плит|листов)(?=$|[^\p{L}])/iu)?.[1];
  const titleArea = offer.title.match(/(?:^|[^\d.,])(\d+(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s*м\.?)(?=$|[^\p{L}])/iu)?.[1];
  const propertyCount = countProperty?.value.match(/^\d+/u)?.[0];
  const propertyArea = areaProperty?.value.match(/^\d+(?:[.,]\d+)?/u)?.[0];
  // A bulk count alone never proves that the supplier's retail "piece" means
  // one package. The package label must belong to this primary Product/SKU.
  const primaryPackFact = packaging && (Number(titleCount) > 1 || titleArea) || countProperty && Number(titleCount) > 1
    || areaProperty && /упаков|рулон/u.test(areaProperty.name);
  if (!titlePackage && !primaryPackFact) return offer;
  if (titleCount && propertyCount && Number(titleCount) !== Number(propertyCount)
    || titleArea && propertyArea && /м²|м2|кв\.?\s*м/iu.test(areaProperty.value + ' ' + areaProperty.name)
      && decimal(titleArea) !== decimal(propertyArea)) return null;
  const additions = [];
  if (!titlePackage) additions.push('упаковка');
  if (countProperty && !/\d+\s*(?:шт\.?|штук|плит|листов)(?=$|[^\p{L}])/iu.test(offer.title)) {
    const count = countProperty.value.match(/^\d+/u)?.[0];
    if (count && Number(count) > 0) additions.push(`${count} шт`);
  }
  if (areaProperty && !/\d+(?:[.,]\d+)?\s*(?:м²|м2|кв\.?\s*м\.?)(?=$|[^\p{L}])/iu.test(offer.title)) {
    const area = areaProperty.value.match(/^\d+(?:[.,]\d+)?/u)?.[0];
    // A naked number is usable only when the property name specifies m².
    if (area && (/м²|м2|кв\.?\s*м/iu.test(areaProperty.value + ' ' + areaProperty.name))) additions.push(`${area} м²`);
  }
  const listed = primary && productOffers(primary).find(price => comparablePrice(price.price) === comparablePrice(offer.price));
  const supplierUnit = text(primary && productUnit(primary, listed || {})) || offer.unit;
  return { ...offer, unit: 'упак', title: text(offer.title + ' ' + additions.join(' ')), sourcePackage: {
    supplierUnit, description: titlePackage || packaging?.value || 'упаковка', evidenceQuote: offer.evidenceQuote,
    ...(countProperty ? { count: countProperty.value } : {}), ...(areaProperty ? { area: areaProperty.value } : {}),
  } };
}

function domainsFrom(settings) {
  const configured = Array.isArray(settings?.sourceDomains) ? settings.sourceDomains : DEFAULT_DOMAINS;
  return [...new Set(configured.slice(0, 10).flatMap((domain) => {
    try { return [publicUrl('https://' + domain).hostname.replace(/^www\./u, '')]; } catch { return []; }
  }))];
}
function domainAllowed(hostname, domains) { return domains.some((domain) => hostname === domain || hostname.endsWith('.' + domain)); }
function searchLinks(html) {
  return [...String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/giu)].slice(0, 150).flatMap(([, href]) => {
    try {
      const link = new URL(decodeHtml(href), 'https://html.duckduckgo.com');
      const target = /(?:^|\.)duckduckgo\.com$/iu.test(link.hostname) ? link.searchParams.get('uddg') : link.href;
      return target ? [target] : [];
    } catch { return []; }
  });
}
function rssLinks(xml) {
  const source = String(xml);
  // RSS needs only literal item/link values. Never resolve DTDs or entities.
  if (!/<rss(?:\s|>)/iu.test(source) || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(source)) throw error('RSS_FORMAT');
  return [...source.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/giu)].slice(0, 30).flatMap(([, item]) => {
    const value = item.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/iu)?.[1];
    if (!value) return [];
    const literal = value.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/u, '$1');
    return [decodeHtml(literal).trim()];
  });
}

function conciseSearchTitle(entry) {
  // Usage notes copied from a worksheet are poor search terms. This only changes
  // discovery; the unabridged configured identity is still required by grounding.
  const identity = text(materialMatchTitle(entry));
  let concise = identity;
  for (let depth = 0; depth < 4; depth++) {
    const next = concise.replace(/\([^()]*\)/gu, ' ');
    if (next === concise) break;
    concise = next;
  }
  return (text(concise) || identity).slice(0, 350);
}

function supplierSearchPlan(domain, entry) {
  if (!['elka-palka.ru', 'gostles.ru'].includes(domain)) return null;
  const title = conciseSearchTitle(entry);
  // This supplier indexes board sections together with length variants. Search
  // by the section; exact dimensions still have to pass product-page grounding.
  const section = title.match(/(\d+(?:[.,]\d+)?)\s*[xх×*]\s*(\d+(?:[.,]\d+)?)/iu);
  const query = section ? `${section[1]}х${section[2]}` : title;
  if (domain === 'gostles.ru') return { domain, query, url: 'https://gostles.ru/search/?query=' + encodeURIComponent(query) };
  return { domain, query, url: 'https://elka-palka.ru/products?keyword=' + encodeURIComponent(query) };
}

function supplierSearchLinks(html, base) {
  if (new URL(base).hostname === 'gostles.ru') {
    const { catalogCards } = require('./materialPriceCatalogs');
    return catalogCards(html, base);
  }
  const links = [];
  for (const [, attributes] of String(html).matchAll(/<a\b([^>]*)>/giu)) {
    const classes = attributes.match(/\bclass\s*=\s*["']([^"']*)["']/iu)?.[1].split(/\s+/u) || [];
    if (!classes.includes('cover_box') || !classes.includes('with_hover')) continue;
    const href = attributes.match(/\bhref\s*=\s*["']([^"']*)["']/iu)?.[1];
    if (!href) continue;
    try {
      const url = publicUrl(decodeHtml(href), base);
      if (!/^\/[a-z\d][a-z\d-]*\/?$/iu.test(url.pathname) || url.search
        || /^\/(?:products|search|cart|checkout|order|login|account|contacts?)\/?$/iu.test(url.pathname)) continue;
      const title = stripHtml(attributes.match(/\btitle\s*=\s*["']([^"']*)["']/iu)?.[1] || '');
      links.push({ url: url.href, title });
    } catch { /* Not a public HTTPS product URL. */ }
    if (links.length >= 30) break;
  }
  return links;
}

function createMaterialPriceSources({ fetchPage = fetchPublicPage, search, extract, timingPolicy: timings } = {}) {
  const timing = timingPolicy(timings);
  const catalogs = createMaterialPriceCatalogs();
  const supplierPolicies = createSupplierPolicyCache();
  const unavailableEngines = new Map();
  async function fetchWithRetry(url, options, timeout, record, deadline) {
    const started = Date.now();
    record.attemptDetails ||= [];
    record.retries ||= 0;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        checkAbort(options.signal);
        const remaining = Math.min(timeout, deadline - Date.now());
        if (remaining <= 0) throw error('TIMEOUT');
        const attemptStarted = Date.now(), attemptSignal = deadlineSignal(options.signal, remaining);
        if (attempt > 0) record.retries++;
        record.attempts = (record.attempts || 0) + 1;
        const detail = { attempt: record.attempts, status: 'pending', elapsedMs: 0 };
        if (record.attemptDetails.length < 16) record.attemptDetails.push(detail);
        try {
          const result = await bounded(fetchPage(url, { ...options, signal: attemptSignal, timeoutMs: remaining }), attemptSignal, remaining);
          detail.status = 'ok';
          return result;
        } catch (failure) {
          detail.status = 'error'; detail.reason = failure?.name === 'AbortError' ? 'TIMEOUT' : failure?.code || 'FETCH';
          detail.elapsedMs = Math.max(0, Date.now() - attemptStarted);
          if (Number.isSafeInteger(failure?.httpStatus)) detail.httpStatus = failure.httpStatus;
          if (options.signal?.aborted || attempt || !transientFailure(failure)) throw failure;
          const pause = Math.max(timing.retryDelayMs, failure.retryAfterMs || 0);
          if (pause >= deadline - Date.now()) throw failure;
          await retryPause(pause, options.signal);
        } finally { if (detail.status === 'ok') detail.elapsedMs = Math.max(0, Date.now() - attemptStarted); }
      }
    } finally { record.elapsedMs = (record.elapsedMs || 0) + Math.max(0, Date.now() - started); }
  }
  return {
    async findOffers(entry, unit, settings = {}, { signal, previousSources = [] } = {}) {
      checkAbort(signal);
      const materialDeadline = Date.now() + timing.materialTimeoutMs;
      signal = deadlineSignal(signal, timing.materialTimeoutMs);
      const expired = () => signal?.aborted || Date.now() >= materialDeadline;
      if (!entry || !unit?.value) return { offers: [], reason: 'Не заданы материал или единица измерения.' };
      const domains = domainsFrom(settings);
      const failures = [];
      const offers = [];
      const minimum = Number.isSafeInteger(settings.minSources) ? Math.max(1, settings.minSources) : 2;
      const candidates = [];
      const seen = new Set();
      const verified = new Set();
      const attempts = new Map();
      let engineSpentMs = 0;
      const diagnostics = {
        searches: [], candidates: [], pages: [],
        limits: { searchPages: MAX_SEARCH_PAGES, productPages: MAX_PRODUCT_PAGES, candidates: MAX_CANDIDATES },
        counts: { searchPages: 0, productPages: 0, acceptedCandidates: 0, rejectedCandidates: 0, verifiedSuppliers: 0 },
        exhausted: { searchPages: false, productPages: false },
      };
      const stopped = () => {
        diagnostics.counts.verifiedSuppliers = verified.size;
        return Object.assign(signal?.aborted ? aborted(signal) : error('TIMEOUT'), { diagnostics, offers });
      };
      const add = (value, explicit = false, origin = 'explicit', allowedDomains = domains) => {
        const record = { origin, status: 'rejected' };
        let accepted = false;
        try {
          const url = publicUrl(typeof value === 'string' ? value : value?.url);
          record.url = url.href;
          const supplier = supplierKey(url.href);
          record.supplier = supplier;
          const supplierFull = candidates.filter((candidate) => candidate.supplier === supplier).length >= MAX_CANDIDATES_PER_SUPPLIER;
          const replace = supplierFull ? candidates.findIndex((candidate) => candidate.supplier === supplier
            && !candidate.explicit && !candidate.attempted && candidate.origin !== origin) : -1;
          if (!explicit && !domainAllowed(url.hostname, allowedDomains)) record.reason = 'SOURCE_DOMAIN';
          else if (seen.has(url.href)) record.reason = 'DUPLICATE_URL';
          else if ((candidates.length >= MAX_CANDIDATES || supplierFull) && replace < 0) record.reason = 'CANDIDATE_LIMIT';
          else {
            if (replace >= 0) {
              candidates[replace].record.status = 'superseded';
              candidates[replace].record.reason = 'FALLBACK_CANDIDATE';
              candidates.splice(replace, 1);
            }
            seen.add(url.href);
            record.status = 'queued';
            candidates.push({ url: url.href, supplier, explicit, origin, record, attempted: false });
            accepted = true;
          }
        } catch { record.reason = 'UNSAFE_URL'; /* Never log credentials from an unsafe URL. */ }
        diagnostics.counts[accepted ? 'acceptedCandidates' : 'rejectedCandidates']++;
        if (diagnostics.candidates.length < 80) diagnostics.candidates.push(record);
        return accepted;
      };
      for (const value of (Array.isArray(entry.priceTracking?.sourceUrls) ? entry.priceTracking.sourceUrls : []).slice(0, 5)) add(value, true);
      for (const value of (Array.isArray(previousSources) ? previousSources : []).slice(0, 10)) add(value, false, 'previous');
      const discoveryEnabled = domains.length && candidates.filter(candidate => candidate.origin === 'explicit').length < 5;
      const discover = async (engine, query, allowedDomains = domains, supplierPlan = null) => {
        const external = !search && !supplierPlan;
        const unavailable = external && unavailableEngines.get(engine);
        if (unavailable && unavailable.until > Date.now()) {
          diagnostics.searches.push({ engine, query, domains: allowedDomains, status: 'skipped', reason: 'ENGINE_UNAVAILABLE_CACHED', cachedReason: unavailable.reason,
            ...(unavailable.httpStatus ? { httpStatus: unavailable.httpStatus } : {}), cached: true, attempts: 0, elapsedMs: 0, resultCount: 0, acceptedCandidates: 0 });
          failures.push('ENGINE_UNAVAILABLE_CACHED');
          return [];
        }
        const searchStarted = Date.now();
        const engineDeadline = Math.min(materialDeadline, searchStarted + Math.max(0, timing.engineBudgetMs - engineSpentMs));
        const timeout = external ? Math.min(timing.engineTimeoutMs, engineDeadline - Date.now()) : timing.requestTimeoutMs;
        if (timeout <= 0) return [];
        if (diagnostics.counts.searchPages >= MAX_SEARCH_PAGES) { diagnostics.exhausted.searchPages = true; return []; }
        diagnostics.counts.searchPages++;
        const record = { engine: search ? 'injected' : engine, query, domains: allowedDomains, status: 'pending', resultCount: 0, acceptedCandidates: 0 };
        diagnostics.searches.push(record);
        const added = [];
        try {
          let results;
          if (search) {
            const started = Date.now(), searchSignal = deadlineSignal(signal, timeout);
            record.attempts = 1;
            try { results = await bounded(search(query, { signal: searchSignal, domains: allowedDomains }), searchSignal, timeout); }
            finally { record.elapsedMs = Math.max(0, Date.now() - started); }
          }
          else {
            const bing = engine === 'bing';
            const searchUrl = supplierPlan?.url || (bing ? 'https://www.bing.com/search?format=rss&setlang=ru&cc=RU&q=' + encodeURIComponent(query)
              : 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query));
            const raw = await fetchWithRetry(searchUrl, {
              signal, allowRss: bing,
              allowDomain: (hostname) => supplierPlan ? hostname === supplierPlan.domain || hostname === 'www.' + supplierPlan.domain
                : bing ? hostname === 'www.bing.com' || hostname === 'bing.com'
                : hostname === 'html.duckduckgo.com' || hostname === 'duckduckgo.com',
            }, timeout, record, external ? engineDeadline : materialDeadline);
            const page = preparePage(raw, searchUrl);
            if (supplierPlan && ![supplierPlan.domain, 'www.' + supplierPlan.domain].includes(new URL(page.url).hostname)) throw error('SOURCE_DOMAIN');
            const markup = typeof raw === 'string' ? raw : (raw.html || raw.text || '');
            results = supplierPlan ? rankCatalogCandidates(supplierSearchLinks(markup, 'https://' + supplierPlan.domain + '/'), entry)
              : bing ? rssLinks(markup) : searchLinks(markup);
          }
          const boundedResults = (Array.isArray(results) ? results : []).slice(0, 30);
          record.resultCount = boundedResults.length;
          for (const result of boundedResults) if (add(result, false, search ? 'injected' : engine, allowedDomains)) added.push(candidates.at(-1));
          record.acceptedCandidates = added.length;
          record.status = 'ok';
        } catch (failure) {
          if (expired()) {
            record.status = 'aborted'; record.reason = signal?.aborted ? aborted(signal).code : 'TIMEOUT'; throw stopped();
          }
          record.status = 'error'; record.reason = failure?.name === 'AbortError' ? 'TIMEOUT' : failure?.code || 'SEARCH'; failures.push(record.reason);
          if (Number.isSafeInteger(failure?.httpStatus)) record.httpStatus = failure.httpStatus;
          if (external && (['HTTP_STATUS', 'CAPTCHA'].includes(record.reason) || transientFailure(failure))) {
            const cooldown = record.reason === 'CAPTCHA' || failure.httpStatus === 403 ? timing.blockedCooldownMs : timing.transientCooldownMs;
            unavailableEngines.set(engine, { reason: record.reason, httpStatus: failure.httpStatus, until: Date.now() + cooldown });
          }
        } finally { if (external) engineSpentMs += Math.max(0, Date.now() - searchStarted); }
        return added;
      };
      const fetchCandidate = async (candidate) => {
        if (expired()) throw stopped();
        candidate.attempted = true;
        attempts.set(candidate.supplier, (attempts.get(candidate.supplier) || 0) + 1);
        diagnostics.counts.productPages++;
        const record = { url: candidate.url, supplier: candidate.supplier, fetch: { status: 'pending' }, extraction: { status: 'not_started' } };
        diagnostics.pages.push(record);
        let stage = 'fetch';
        try {
          const raw = await fetchWithRetry(candidate.url, { signal, allowDomain: (host) => candidate.explicit || domainAllowed(host, domains) }, timing.requestTimeoutMs, record.fetch, materialDeadline);
          if (expired()) throw stopped();
          stage = 'page';
          const page = preparePage(raw, candidate.url);
          if (!candidate.explicit && !domainAllowed(new URL(page.url).hostname, domains)) throw error('SOURCE_DOMAIN');
          record.fetch = { ...record.fetch, status: 'ok', resolvedUrl: page.url };
          if (page.collection || /\/(?:search|poisk)(?:\/|$)/iu.test(new URL(page.url).pathname)
            || [...new URL(page.url).searchParams.keys()].some((name) => /^(?:q|query|keyword|search|searchtext)$/iu.test(name))) throw error('SEARCH_PAGE');
          stage = 'extraction';
          record.extraction = { method: 'json-ld', status: 'rejected', reason: page.products.length
            ? page.products.some((product) => titleMatches(materialMatchTitle(entry), product.name)) ? 'STRUCTURED_FACTS_NOT_PROVEN' : 'PRODUCT_MISMATCH'
            : 'NO_STRUCTURED_PRODUCT' };
          const acceptSourceOffer = sourceOffer => {
            if (!sourceOffer) return null;
            const logicalOffer = logicalPackageOffer(sourceOffer, page);
            let converted = convertMaterialPriceOffer(logicalOffer, entry, unit);
            if (converted?.conversion && logicalOffer.sourcePackage?.supplierUnit) converted = { ...converted,
              conversion: { ...converted.conversion, supplierUnit: logicalOffer.sourcePackage.supplierUnit } };
            if (!converted) record.extraction.reason = 'UNIT_CONVERSION_NOT_PROVEN';
            if (converted && !matchesAllowedPackageSize(converted, entry)) { record.extraction.reason = 'PACKAGE_SIZE_MISMATCH'; return null; }
            return converted;
          };
          let offer = null;
          for (const sourceOffer of directOffers(page, entry, unit)) {
            offer = acceptSourceOffer(sourceOffer);
            if (offer) break;
          }
          if (!offer) {
            let supplierPolicy;
            if (supplierPolicies.supports(page.url)) {
              try {
                supplierPolicy = await supplierPolicies.get(page.url, { signal, fetch: async policyUrl => {
                  record.policyFetch = { status: 'pending', url: policyUrl };
                  const hostname = new URL(page.url).hostname;
                  const rawPolicy = await fetchWithRetry(policyUrl, { signal, allowDomain: host => host === hostname },
                    timing.requestTimeoutMs, record.policyFetch, materialDeadline);
                  const checkedPolicy = preparePage(rawPolicy, policyUrl);
                  record.policyFetch = { ...record.policyFetch, status: 'ok', resolvedUrl: checkedPolicy.url };
                  return rawPolicy;
                } });
                record.policyFetch ||= { status: 'ok', cached: true, attempts: 0, elapsedMs: 0, url: supplierPolicy?.url };
              } catch (failure) {
                if (expired()) throw stopped();
                const reason = failure?.name === 'AbortError' ? 'TIMEOUT' : failure?.code || 'SUPPLIER_POLICY';
                if (record.policyFetch) record.policyFetch = { ...record.policyFetch, status: reason === 'SUPPLIER_VAT_NOT_PROVEN' ? 'not-stated' : 'error', reason };
                else record.policyFetch = { status: 'skipped', cached: true, cachedReason: reason, attempts: 0, elapsedMs: 0 };
                failures.push(reason);
              }
            }
            offer = acceptSourceOffer(extractSupplierOffer({ html: typeof raw === 'string' ? raw : (raw.html || ''),
              url: page.url, entry, unit, title: page.title, products: page.products, groundText: page.groundText, supplierPolicy }));
            if (offer) record.extraction.method = 'supplier_adapter';
          }
          const impossibleIdentity = !titleMatches(materialMatchTitle(entry), page.title)
            && (page.products.length ? !page.products.some(product => titleMatches(materialMatchTitle(entry), product.name)) : page.hasPrimaryTitle);
          if (!offer && impossibleIdentity) record.extraction = { ...record.extraction, status: 'rejected', reason: 'PRODUCT_MISMATCH' };
          if (!offer && !impossibleIdentity && extract && verified.size < minimum) {
            record.extraction = { method: 'model', status: 'pending' };
            const extractSignal = deadlineSignal(signal, timing.extractTimeoutMs);
            const extractionStarted = Date.now();
            let result;
            try { result = await bounded(extract({ entry, unit, url: page.url, title: page.title, text: page.text, structuredProducts: page.products }, { signal: extractSignal }), extractSignal, timing.extractTimeoutMs); }
            finally { record.extraction.elapsedMs = Math.max(0, Date.now() - extractionStarted); }
            offer = acceptSourceOffer(groundedOffer(result, page, entry, { value: result?.unit }, (reason) => { record.extraction.reason = reason; }));
            record.extraction.status = offer ? 'verified' : 'rejected';
          }
          if (offer) {
            record.extraction.status = 'verified'; delete record.extraction.reason;
            offers.push(offer);
            verified.add(supplierKey(offer.url));
            candidate.record.status = 'verified';
          } else {
            candidate.record.status = 'unverified';
            candidate.record.reason = record.extraction.reason;
          }
        } catch (failure) {
          if (expired()) {
            const reason = signal?.aborted ? aborted(signal).code : 'TIMEOUT';
            if (stage === 'extraction') record.extraction = { ...record.extraction, status: 'aborted', reason };
            else record.fetch = { ...record.fetch, status: 'aborted', reason };
            candidate.record.status = 'aborted'; candidate.record.reason = reason;
            throw stopped();
          }
          const scopedTimeout = failure?.code === 'TIMEOUT' || failure?.name === 'AbortError';
          const code = stage === 'extraction' && record.extraction.method === 'model' && scopedTimeout ? 'MODEL_TIMEOUT'
            : scopedTimeout ? 'TIMEOUT' : failure?.code || (stage === 'extraction' ? 'EXTRACT' : 'FETCH');
          failures.push(code);
          if (stage === 'extraction') record.extraction = { ...record.extraction, status: 'error', reason: code };
          else if (stage === 'page' && record.fetch.status === 'ok') record.extraction = { status: 'skipped', reason: code };
          else record.fetch = { ...record.fetch, status: 'error', reason: code, ...(Number.isSafeInteger(failure?.httpStatus) ? { httpStatus: failure.httpStatus } : {}) };
          candidate.record.status = 'error'; candidate.record.reason = code;
        }
      };
      const discoverCatalog = async (domain) => {
        const record = { engine: 'catalog', query: conciseSearchTitle(entry), domains: [domain], status: 'pending', resultCount: 0, acceptedCandidates: 0, requests: [] };
        diagnostics.searches.push(record);
        const added = [];
        try {
          const results = await catalogs.findCandidates(domain, entry, { signal, fetch: async (url, { allowXml }) => {
            if (diagnostics.counts.searchPages >= MAX_SEARCH_PAGES) { diagnostics.exhausted.searchPages = true; throw error('CATALOG_LIMIT'); }
            diagnostics.counts.searchPages++;
            record.requests.push(url);
            const raw = await fetchWithRetry(url, { signal, allowXml,
              allowDomain: (hostname) => hostname === domain || hostname === 'www.' + domain }, timing.requestTimeoutMs, record, materialDeadline);
            // XML is consumed only by the literal bounded catalog parser. HTML
            // still passes the common CAPTCHA, body and final URL checks.
            if (!allowXml) preparePage(raw, url);
            return raw;
          } });
          record.cached = record.requests.length === 0;
          record.resultCount = results.length;
          for (const result of results) if (add(result, false, 'catalog', [domain])) added.push(candidates.at(-1));
          record.acceptedCandidates = added.length;
          record.status = 'ok';
        } catch (failure) {
          if (expired()) {
            record.status = 'aborted'; record.reason = signal?.aborted ? aborted(signal).code : 'TIMEOUT'; throw stopped();
          }
          const cachedFailure = !record.requests.length && failure?.code !== 'CATALOG_LIMIT';
          record.status = cachedFailure ? 'skipped' : 'error';
          record.reason = cachedFailure ? 'CATALOG_UNAVAILABLE_CACHED' : failure?.code || 'CATALOG';
          if (cachedFailure) Object.assign(record, { cached: true, cachedReason: failure?.code || 'CATALOG', attempts: 0, elapsedMs: 0 });
          failures.push(record.reason);
          if (Number.isSafeInteger(failure?.httpStatus)) record.httpStatus = failure.httpStatus;
        }
        return added;
      };
      // Recheck supplied URLs and prior verified sources before spending a
      // discovery request. The source minimum permits an update, but must not
      // stop comparison with a cheaper current offer. Give each supplier a slot
      // before revisiting another URL from the same shop.
      for (const candidate of candidates) {
        if (diagnostics.counts.productPages >= MAX_PRODUCT_PAGES) break;
        if (!attempts.has(candidate.supplier)) await fetchCandidate(candidate);
      }
      // Supplier catalogs are available independently of external engine access.
      // Their index/card links are discovery hints, never offer evidence. An
      // already verified shop can have a cheaper SKU or package in its catalog.
      if (domains.length && !search) {
        for (const domain of domains.filter(domain => catalogs.supports(domain, entry))) {
          if (diagnostics.counts.productPages >= MAX_PRODUCT_PAGES) break;
          await discoverCatalog(domain);
        }
        for (const candidate of candidates) {
          if (diagnostics.counts.productPages >= MAX_PRODUCT_PAGES) break;
          if (!candidate.attempted && !attempts.has(candidate.supplier)) await fetchCandidate(candidate);
        }
        // Exact size/kind/grade ranking has already removed unrelated catalog
        // pages. Compare remaining known alternatives fairly before optional
        // engine fallbacks, including other sizes of a proven package.
        while (diagnostics.counts.productPages < MAX_PRODUCT_PAGES) {
          const pending = candidates.filter(candidate => !candidate.attempted);
          pending.sort((a, b) => (attempts.get(a.supplier) || 0) - (attempts.get(b.supplier) || 0));
          if (!pending.length) break;
          await fetchCandidate(pending[0]);
        }
      }
      if (discoveryEnabled && verified.size < minimum) {
        const query = text(entry.priceTracking?.query
          || `${materialMatchTitle(entry)} купить Московская область (${domains.map((domain) => 'site:' + domain).join(' OR ')})`).slice(0, 500);
        await discover('duckduckgo', query);
      }
      // One candidate per supplier first, regardless of search engine ranking.
      // A host with many links cannot take all product slots from other shops.
      for (const candidate of candidates) {
        if (diagnostics.counts.productPages >= MAX_PRODUCT_PAGES) break;
        if (!attempts.has(candidate.supplier)) await fetchCandidate(candidate);
      }
      if (discoveryEnabled && !search) {
        for (const domain of domains) {
          if (verified.size >= minimum) break;
          const supplier = supplierKey('https://' + domain);
          if (verified.has(supplier)) continue;
          if (diagnostics.counts.productPages >= MAX_PRODUCT_PAGES) { diagnostics.exhausted.productPages = true; break; }
          // A nonempty result list is not success: the first pages may be search
          // pages, unavailable products, wrong dimensions or unprovable prices.
          const plan = supplierSearchPlan(domain, entry);
          if (plan) {
            const added = await discover('supplier', plan.query, [domain], plan);
            const candidate = added.find((item) => !item.attempted && !verified.has(item.supplier));
            if (candidate) await fetchCandidate(candidate);
          }
          if (!verified.has(supplier) && diagnostics.counts.productPages < MAX_PRODUCT_PAGES) {
            const added = await discover('bing', `${conciseSearchTitle(entry)} site:${domain}`, [domain]);
            const candidate = added.find((item) => !item.attempted && !verified.has(item.supplier));
            if (candidate) await fetchCandidate(candidate);
          }
        }
      }
      // Compare remaining discovered alternatives fairly. A verified supplier
      // can still publish a lower price for another matching product/package.
      while (diagnostics.counts.productPages < MAX_PRODUCT_PAGES) {
        const pending = candidates.filter((candidate) => !candidate.attempted);
        pending.sort((a, b) => (attempts.get(a.supplier) || 0) - (attempts.get(b.supplier) || 0));
        if (!pending.length) break;
        await fetchCandidate(pending[0]);
      }
      diagnostics.counts.verifiedSuppliers = verified.size;
      if (expired()) throw stopped();
      diagnostics.exhausted.productPages ||= diagnostics.counts.productPages >= MAX_PRODUCT_PAGES
        && candidates.some((candidate) => !candidate.attempted);
      if (offers.length) {
        if (verified.size >= minimum) return { offers, diagnostics };
        const providerReason = failures.includes('MODEL_TIMEOUT') ? ' Локальная модель не завершила проверку остальных предложений за установленное время.'
          : failures.includes('MODEL_UNAVAILABLE') ? ' Локальная модель Ollama недоступна для проверки остальных предложений.'
            : failures.includes('MODEL_HTTP_STATUS') ? ' Локальная модель Ollama вернула ошибку при проверке остальных предложений.'
              : failures.some(code => ['ENGINE_UNAVAILABLE_CACHED', 'CATALOG_UNAVAILABLE_CACHED'].includes(code)) ? ' Поиск выполнен не полностью: часть источников временно отложена после предыдущей ошибки.' : '';
        return { offers, diagnostics, reason: `Недостаточно сопоставимых предложений: ${verified.size}; нужно ${minimum} независимых поставщика.${providerReason}` };
      }
      return { offers: [], diagnostics, reason: failures.includes('CAPTCHA') ? 'Источник требует CAPTCHA или проверку браузера; обход не выполняется.'
        : failures.includes('BODY_LIMIT') ? 'Страница источника превышает допустимый размер 1 МБ.'
          : failures.includes('MODEL_TIMEOUT') ? 'Страницы получены, но локальная модель не завершила проверку предложения за установленное время.'
            : failures.includes('MODEL_UNAVAILABLE') ? 'Страницы получены, но локальная модель Ollama недоступна для проверки предложения.'
              : failures.includes('MODEL_HTTP_STATUS') ? 'Страницы получены, но локальная модель Ollama вернула ошибку при проверке предложения.'
          : failures.includes('TIMEOUT') ? diagnostics.pages.some(page => page.fetch.status === 'ok')
            ? 'В доступных страницах не подтверждено сопоставимое предложение. Часть остальных источников не ответила в установленное время.'
            : 'Источники не ответили в установленное время.'
            : failures.some(code => ['ENGINE_UNAVAILABLE_CACHED', 'CATALOG_UNAVAILABLE_CACHED'].includes(code)) ? 'Не найдены сопоставимые подтверждённые предложения. Поиск выполнен не полностью: часть источников временно отложена после предыдущей ошибки.'
            : !candidates.length ? 'Не найдены доступные публичные страницы разрешённых магазинов.'
              : 'Нет предложений с подтверждёнными товаром, розничной ценой, единицей, наличием и регионом Москва/Московская область.' };
    },
  };
}

module.exports = { createMaterialPriceSources, fetchPublicPage };
