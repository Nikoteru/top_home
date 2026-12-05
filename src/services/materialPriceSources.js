const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { normalizeUnit, decimal, titleMatches } = require('../utils/materialPricePolicy');

const MAX_BYTES = 1024 * 1024;
const MAX_PAGES = 6;
const REQUEST_TIMEOUT_MS = 12000;
const EXTRACT_TIMEOUT_MS = 60000;
const DEFAULT_DOMAINS = ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru'];
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function error(code) { return Object.assign(new Error(code), { code }); }
function aborted(signal) { return signal?.reason?.name === 'TimeoutError' ? error('TIMEOUT') : Object.assign(error('ABORT_ERR'), { name: 'AbortError' }); }
function checkAbort(signal) { if (signal?.aborted) throw aborted(signal); }
function deadlineSignal(signal, timeout) { return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]); }
function text(value) { return String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim(); }
function key(value) { return text(value).toLocaleLowerCase('ru').replaceAll('ё', 'е'); }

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

async function requestPage(url, address, { signal, timeout, allowRss = false }) {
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
        headers: { Accept: allowRss ? 'application/rss+xml,application/xml,text/xml;q=0.9' : 'text/html,application/ld+json,application/json,text/plain;q=0.8', 'Accept-Encoding': 'identity', 'User-Agent': 'LadogaMaterialPriceTracker/1.0' },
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
        if (REDIRECTS.has(incoming.statusCode)) {
          finish(null, { status: incoming.statusCode, headers, body: Buffer.alloc(0) });
          incoming.destroy();
          return;
        }
        const length = headers['content-length'];
        if (length && /^\d+$/u.test(length) && BigInt(length) > BigInt(MAX_BYTES)) { finish(error('BODY_LIMIT')); return; }
        const contentType = headers['content-type'] || '';
        if (!/^(?:text\/(?:html|plain)|application\/(?:ld\+json|json|xhtml\+xml))(?:;|$)/iu.test(contentType)
          && !(allowRss && /^(?:text\/xml|application\/(?:rss\+xml|xml))(?:;|$)/iu.test(contentType))) {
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

async function fetchPublicPage(value, { signal, allowDomain = () => true, allowRss = false } = {}) {
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let url = publicUrl(value);
  for (let hop = 0; hop <= 3; hop++) {
    checkAbort(signal);
    if (!allowDomain(url.hostname)) throw error('SOURCE_DOMAIN');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }]
      : await bounded(dns.lookup(host, { all: true, verbatim: true }), signal, deadline - Date.now());
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) throw error('PRIVATE_ADDRESS');
    const page = await requestPage(url, addresses[0], { signal, timeout: deadline - Date.now(), allowRss });
    if (REDIRECTS.has(page.status)) {
      if (hop === 3 || typeof page.headers.location !== 'string') throw error('REDIRECT_LIMIT');
      url = publicUrl(page.headers.location, url);
      continue;
    }
    if (page.status !== 200) throw error('HTTP_STATUS');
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
  return text(decodeHtml(String(value || '').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg)>/giu, ' ')
    .replace(/<[^>]*>/g, ' ')));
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
  for (const [, attributes, body] of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)) {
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
    url: publicUrl(page.url || initialUrl).href, title, products, collection,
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
  const specifications = [product?.priceSpecification || [], offer?.priceSpecification || []].flat();
  for (const context of [product, offer, ...specifications]) {
    if (!context || typeof context !== 'object') continue;
    if (['validForMemberTier', 'eligibleCustomerType', 'requiresMembership', 'isMemberPrice', 'memberPrice',
      'coupon', 'couponCode', 'discountCode', 'promoCode', 'eligibleTransactionVolume', 'billingDuration', 'priceComponent']
      .some((field) => present(context[field]))) return true;
    if (['eligibleQuantity', 'minimumOrderQuantity', 'minimumQuantity', 'minOrderQuantity', 'minimumOrder', 'minOrder', 'referenceQuantity']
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

function groundedOffer(offer, page, entry, unit) {
  if (!offer || offer.match !== true || offer.inStock !== true || offer.vatIncluded !== true
    || offer.condition !== 'new' || offer.priceKind !== 'exact') return null;
  const price = priceText(offer.price);
  const quote = text(offer.evidenceQuote);
  if (!price || quote.length < 8 || quote.length > 2000 || !page.groundText.includes(quote)
    || normalizeUnit(offer.unit) !== normalizeUnit(unit.value)) return null;
  const product = page.products.find((candidate) => key(candidate.name) && (key(candidate.name).includes(key(offer.title)) || key(offer.title).includes(key(candidate.name))));
  const actualTitle = product?.name || (key(page.title).includes(key(offer.title)) ? page.title : '');
  if (!key(offer.title) || !actualTitle || !titleMatches(entry.title, actualTitle)) return null;
  // Without a product-level structured offer, the quote itself must bind the
  // requested title to its price; a cheap recommendation elsewhere is not proof.
  if (!product && !key(quote).includes(key(offer.title))) return null;
  const listedOffers = product ? productOffers(product) : [];
  if (listedOffers.some((listed) => priceText(listed.price)) && !listedOffers.some((listed) => comparablePrice(listed.price) === comparablePrice(price))) return null;
  const listed = listedOffers.find((candidate) => comparablePrice(candidate.price) === comparablePrice(price));
  if (conditionalOffer(product, listed) || (!listed && listedOffers.some((candidate) => conditionalOffer(product, candidate)))) return null;
  if (listed?.priceCurrency && listed.priceCurrency !== 'RUB') return null;
  const quotedUnit = unitIn(quote, offer.unit);
  if (!quotedUnit && !unitIn(text(productUnit(product || {}, listed || {})), offer.unit)) return null;
  const priceMatch = pricesIn(quote).find((match) => {
    if (comparablePrice(match[0]) !== comparablePrice(price)) return false;
    const following = quote.slice(match.index + match[0].length, match.index + match[0].length + 18);
    const preceding = quote.slice(Math.max(0, match.index - 18), match.index);
    if (/(?:^|[^\p{L}])(?:от|from)\s*$/iu.test(preceding)) return false;
    return listed?.priceCurrency === 'RUB' || /^\s*(?:₽|руб(?:\.|ля|лей)?|RUB)(?:$|[^\p{L}])/iu.test(following)
      || /(?:₽|руб(?:\.|ля|лей)?|RUB)\s*[:=]?\s*$/iu.test(preceding);
  });
  if (!priceMatch) return null;
  const body = page.groundText;
  const negativeStock = /нет\s+в\s+наличии|не\s+в\s+наличии|нет\s+на\s+складе|out\s+of\s+stock/iu;
  const hasStock = listed?.availability ? /(?:^|\/)InStock$/u.test(listed.availability)
    : !negativeStock.test(body) && /(?:^|[^\p{L}])в\s+наличии(?:$|[^\p{L}])|in\s+stock/iu.test(body);
  const vatFlag = listed?.priceSpecification?.valueAddedTaxIncluded;
  const negativeVat = /без\s+ндс|ндс\s+не\s+(?:включ|уч)/iu;
  const hasVat = typeof vatFlag === 'boolean' ? vatFlag : !negativeVat.test(body)
    && /(?:с\s+ндс|включая\s+ндс|ндс\s+(?:включ[её]н|учт[её]н)|включа(?:ет|ют)\s+ндс)/iu.test(body);
  const region = regionOf(body);
  if (!hasStock || !hasVat || !region || /нет\s+в\s+наличии|не\s+в\s+наличии|без\s+ндс|ндс\s+не\s+(?:включ|уч)/iu.test(quote)
    || /уцен[её]н|б\s*\/\s*у|витринный\s+образец|восстановлен/iu.test(actualTitle + ' ' + quote)
    || /UsedCondition|RefurbishedCondition/u.test(product?.itemCondition || listed?.itemCondition || '')) return null;
  return {
    ...offer, title: text(actualTitle), url: page.url, supplier: new URL(page.url).hostname.replace(/^www\./u, ''),
    price, unit: offer.unit, inStock: true, vatIncluded: true, region, currency: 'RUB',
    condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, verified: true,
  };
}

function directOffer(page, entry, unit) {
  for (const product of page.products) {
    if (!titleMatches(entry.title, product.name)) continue;
    for (const offer of productOffers(product)) {
      const sourceUnit = text(productUnit(product, offer));
      if (conditionalOffer(product, offer) || !priceText(offer.price) || !unitIn(sourceUnit, unit.value) || offer.priceCurrency !== 'RUB'
        || !/(?:^|\/)InStock$/u.test(offer.availability || '')
        || !/(?:^|\/)NewCondition$/u.test(offer.itemCondition || product.itemCondition || '')) continue;
      const candidate = groundedOffer({ title: product.name, price: offer.price, unit: unit.value,
        inStock: true, vatIncluded: true, condition: 'new', priceKind: 'exact', match: true,
        evidenceQuote: JSON.stringify(product) }, page, entry, unit);
      if (candidate) return candidate;
    }
  }
  return null;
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

function createMaterialPriceSources({ fetchPage = fetchPublicPage, search, extract } = {}) {
  return {
    async findOffers(entry, unit, settings = {}, { signal } = {}) {
      checkAbort(signal);
      if (!entry || !unit?.value) return { offers: [], reason: 'Не заданы материал или единица измерения.' };
      const domains = domainsFrom(settings);
      let pages = 0;
      const failures = [];
      const offers = [];
      const candidates = [];
      const seen = new Set();
      const add = (value, explicit = false) => {
        try {
          const url = publicUrl(typeof value === 'string' ? value : value?.url);
          if (!explicit && !domainAllowed(url.hostname, domains)) return;
          if (!seen.has(url.href)) { seen.add(url.href); candidates.push({ url: url.href, explicit }); }
        } catch { /* Unsafe/unrelated URLs are never fetched. */ }
      };
      for (const value of (Array.isArray(entry.priceTracking?.sourceUrls) ? entry.priceTracking.sourceUrls : []).slice(0, 5)) add(value, true);
      if (domains.length && candidates.length < 5) {
        const query = text(entry.priceTracking?.query
          || `${entry.title} ${unit.value} купить Московская область (${domains.map((domain) => 'site:' + domain).join(' OR ')})`).slice(0, 500);
        const discover = async (engine) => {
          pages++;
          try {
            const searchSignal = deadlineSignal(signal, REQUEST_TIMEOUT_MS);
            let results;
            if (search) results = await bounded(search(query, { signal: searchSignal, domains }), searchSignal, REQUEST_TIMEOUT_MS);
            else {
              const bing = engine === 'bing';
              const searchUrl = bing ? 'https://www.bing.com/search?format=rss&setlang=ru&cc=RU&q=' + encodeURIComponent(query)
                : 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
              const raw = await bounded(fetchPage(searchUrl, {
                signal: searchSignal, allowRss: bing,
                allowDomain: (hostname) => bing ? hostname === 'www.bing.com' || hostname === 'bing.com'
                  : hostname === 'html.duckduckgo.com' || hostname === 'duckduckgo.com',
              }), searchSignal, REQUEST_TIMEOUT_MS);
              preparePage(raw, searchUrl);
              const markup = typeof raw === 'string' ? raw : (raw.html || raw.text || '');
              results = bing ? rssLinks(markup) : searchLinks(markup);
            }
            for (const result of (Array.isArray(results) ? results : []).slice(0, 30)) add(result);
          } catch (failure) { if (signal?.aborted || failure?.name === 'AbortError') throw aborted(signal); failures.push(failure?.code || 'SEARCH'); }
        };
        const beforeSearch = candidates.length;
        await discover('duckduckgo');
        if (!search && candidates.length === beforeSearch && pages < MAX_PAGES) await discover('bing');
      }
      for (const candidate of candidates) {
        if (pages >= MAX_PAGES) break;
        checkAbort(signal);
        pages++;
        try {
          const pageSignal = deadlineSignal(signal, REQUEST_TIMEOUT_MS);
          const raw = await bounded(fetchPage(candidate.url, { signal: pageSignal, allowDomain: (host) => candidate.explicit || domainAllowed(host, domains) }), pageSignal, REQUEST_TIMEOUT_MS);
          const page = preparePage(raw, candidate.url);
          if (!candidate.explicit && !domainAllowed(new URL(page.url).hostname, domains)) throw error('SOURCE_DOMAIN');
          if (page.collection || /\/(?:search|poisk)(?:\/|$)/iu.test(new URL(page.url).pathname)
            || [...new URL(page.url).searchParams.keys()].some((name) => /^(?:q|query|search|searchtext)$/iu.test(name))) throw error('SEARCH_PAGE');
          let offer = directOffer(page, entry, unit);
          if (!offer && extract) {
            const extractSignal = deadlineSignal(signal, EXTRACT_TIMEOUT_MS);
            const result = await bounded(extract({ entry, unit, url: page.url, title: page.title, text: page.text, structuredProducts: page.products }, { signal: extractSignal }), extractSignal, EXTRACT_TIMEOUT_MS);
            offer = groundedOffer(result, page, entry, unit);
          }
          if (offer) offers.push(offer);
        } catch (failure) {
          if (signal?.aborted || failure?.name === 'AbortError') throw aborted(signal);
          failures.push(failure?.code || 'EXTRACT');
        }
      }
      if (offers.length) return { offers };
      return { offers: [], reason: failures.includes('CAPTCHA') ? 'Источник требует CAPTCHA или проверку браузера; обход не выполняется.'
        : failures.includes('BODY_LIMIT') ? 'Страница источника превышает допустимый размер 1 МБ.'
          : failures.includes('TIMEOUT') ? 'Источники не ответили в установленное время.'
            : !candidates.length ? 'Не найдены доступные публичные страницы разрешённых магазинов.'
              : 'Нет предложений с подтверждёнными товаром, ценой, единицей, наличием, НДС и регионом Москва/Московская область.' };
    },
  };
}

module.exports = { createMaterialPriceSources, fetchPublicPage };
