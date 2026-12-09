const { stripPriceHtml } = require('../utils/materialPriceHtml');
const { materialMatchTitle, titleMatches, isTimberProduct } = require('../utils/materialPricePolicy');

const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 2000;
const MAX_CACHE_ENTRIES = 24;
const CACHE_MS = 15 * 60 * 1000;
const FAILURE_CACHE_MS = 60 * 1000;
const SUPPLIERS = new Set(['elka-palka.ru', 'gostles.ru', 'emwoody.ru', 'shop.rvul.ru', 'gnature.ru', 'kraskivtsvet.ru']);
function failure(code) { return Object.assign(new Error(code), { code }); }
function clean(value) { return String(value || '').normalize('NFC').replace(/\s+/gu, ' ').trim(); }
function normalized(value) { return clean(value).toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/(^|[^\p{L}])(?:осб|осп|osb|osp)(?=$|[^\p{L}])/gu, '$1osb'); }
function decode(value) {
  return String(value || '').replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/giu, (entity) => {
    const literal = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' }[entity.toLowerCase()];
    if (literal !== undefined) return literal;
    const number = /^&#x/iu.test(entity) ? parseInt(entity.slice(3, -1), 16) : parseInt(entity.slice(2, -1), 10);
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : '';
  });
}
function literal(value) { return decode(String(value || '').trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/u, '$1')).trim(); }
function ownUrl(value, base) {
  if (typeof value !== 'string' || value.length > 2048) throw failure('UNSAFE_URL');
  let url;
  try { url = new URL(value, base); } catch { throw failure('UNSAFE_URL'); }
  const domain = new URL(base).hostname.replace(/^www\./u, '');
  if (!SUPPLIERS.has(domain) || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || ![domain, 'www.' + domain].includes(url.hostname)) throw failure('SOURCE_DOMAIN');
  url.hash = '';
  return url;
}
function boundedMarkup(value) {
  const markup = typeof value === 'string' ? value : value?.html || value?.text || '';
  if (typeof markup !== 'string') throw failure('PAGE_FORMAT');
  if (Buffer.byteLength(markup, 'utf8') > MAX_BYTES) throw failure('BODY_LIMIT');
  return markup;
}
function productPath(url, domain) {
  if (url.search) return false;
  if (domain === 'emwoody.ru') return /^\/shop\/(?:[a-z\d-]+\/){1,6}$/iu.test(url.pathname);
  if (domain === 'shop.rvul.ru') return /^\/lajt-batts-skandik-[\d-]+\/$/iu.test(url.pathname);
  if (domain === 'gnature.ru') return /^\/catalog\/[a-z\d-]+-(?:245|280)$/iu.test(url.pathname);
  if (domain === 'kraskivtsvet.ru') return /^\/[a-z\d%./-]+gnature-(?:245|280)-[a-z\d%.-]+$/iu.test(url.pathname);
  return domain === 'gostles.ru' ? /^\/product\/[a-z\d][a-z\d-]*\/$/iu.test(url.pathname)
    : /^\/[a-z\d][a-z\d-]*\/?$/iu.test(url.pathname) && !/^\/(?:products|search|cart|checkout|order|login|account|contacts?)\/?$/iu.test(url.pathname);
}

// Only literal sitemap/YML fields are read. No XML parser, DTD, external entity,
// stylesheet, remote image, price or stock field is evaluated or followed.
function parseCatalogXml(value, base) {
  const markup = boundedMarkup(value);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(markup)) throw failure('CATALOG_XML');
  const domain = new URL(base).hostname.replace(/^www\./u, '');
  const result = { products: [], categories: [], indexes: [] };
  const append = (destination, href, title = '') => {
    try { destination.push({ url: ownUrl(literal(href), base).href, title: clean(literal(title)) }); } catch { /* Foreign and unsafe links are not discovery candidates. */ }
  };
  if (/<sitemapindex(?:\s|>)/iu.test(markup)) {
    for (const [, body] of [...markup.matchAll(/<sitemap(?:\s[^>]*)?>([\s\S]*?)<\/sitemap>/giu)].slice(0, 8)) {
      const location = body.match(/<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc>/iu)?.[1];
      if (location) append(result.indexes, location);
    }
  } else if (/<urlset(?:\s|>)/iu.test(markup)) {
    for (const [, body] of [...markup.matchAll(/<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/giu)].slice(0, MAX_ENTRIES)) {
      const location = body.match(/<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc>/iu)?.[1];
      if (!location) continue;
      try {
        const url = ownUrl(literal(location), base);
        if (domain === 'gostles.ru' && /^\/category\/[a-z\d-]+\/$/iu.test(url.pathname)) append(result.categories, url.href);
        else if (productPath(url, domain)) append(result.products, url.href);
      } catch { /* Invalid sitemap locations are ignored. */ }
    }
  } else if (/<yml_catalog(?:\s|>)/iu.test(markup)) {
    for (const [, body] of [...markup.matchAll(/<offer(?:\s[^>]*)?>([\s\S]*?)<\/offer>/giu)].slice(0, MAX_ENTRIES)) {
      const location = body.match(/<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/iu)?.[1];
      const title = body.match(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/iu)?.[1];
      if (location) append(result.products, location, title);
    }
  } else throw failure('CATALOG_XML');
  return result;
}

function catalogCards(value, base) {
  const markup = boundedMarkup(value);
  const domain = new URL(base).hostname.replace(/^www\./u, '');
  const found = new Map();
  for (const [, attrs, body] of markup.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)) {
    const href = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/iu)?.[1];
    if (!href) continue;
    if (domain === 'elka-palka.ru') {
      const classes = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/iu)?.[1].split(/\s+/u) || [];
      if (!classes.includes('cover_box') || !classes.includes('with_hover')) continue;
    }
    try {
      // Elka uses root-relative slugs without a leading slash on category pages.
      const url = ownUrl(decode(href), 'https://' + domain + '/');
      if (!productPath(url, domain)) continue;
      const title = clean(decode(attrs.match(/\btitle\s*=\s*["']([^"']*)["']/iu)?.[1] || stripPriceHtml(body)));
      if (!title) continue;
      if (!found.has(url.href) || title.length > found.get(url.href).title.length) found.set(url.href, { url: url.href, title });
      if (found.size >= MAX_ENTRIES) break;
    } catch { /* Public same-shop product links only. */ }
  }
  return [...found.values()];
}

function kind(value) {
  const name = normalized(value);
  if (/скандик|scandic|skandik/u.test(name)) return 'insulation';
  if (/опор[аы]?\s+бруса/u.test(name)) return 'hardware';
  if (/имитац|imitaci|imitatsi/u.test(name)) return 'profile';
  if (/(?:осб|осп|osb|osp)/u.test(name)) return 'panel';
  if (/(?:брусок|brusok)/u.test(name)) return 'bar';
  if (/(?:доск|doska)/u.test(name)) return 'board';
  if (/(?:брус|brus)/u.test(name)) return 'beam';
  return '';
}
function dimensions(value) {
  const name = normalized(value);
  const explicit = name.match(/\d+(?:[.,]\d+)?\s*[xх×*]\s*\d+(?:[.,]\d+)?(?:\s*[xх×*]\s*\d+(?:[.,]\d+)?)?/u)?.[0];
  if (explicit) {
    const values = explicit.split(/\s*[xх×*]\s*/u).map(part => Number(part.replace(',', '.')));
    if (kind(name) === 'panel' && values.length === 2) {
      const remainder = name.replace(explicit, ' ');
      const thickness = remainder.match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)[\s-]*мм/u)?.[1];
      if (thickness) values.push(Number(thickness.replace(',', '.')));
    }
    return values;
  }
  const slug = name.match(/(?:^|[-/])(\d+)-(\d+)(?:-(\d{3,5}))?(?=-|\/|$)/u);
  return slug ? slug.slice(1).filter(Boolean).map(Number) : [];
}
function grade(value) {
  const name = normalized(value);
  const digit = name.match(/(?:^|[^\d])([1-4])\s*(?:сорт|sort)|(?:сорт|sort)[\s-]*([1-4])(?:\D|$)/u);
  if (digit) return digit[1] || digit[2];
  return /(?:втор(?:ой|ого)|vtoroj|vtoroy)/u.test(name) ? '2' : /(?:перв(?:ый|ого)|pervyj)/u.test(name) ? '1' : '';
}
function surface(value) {
  const name = normalized(value);
  return /(?:необрез|neobrez)/u.test(name) ? 'untrimmed' : /(?:строг|stroga)/u.test(name) ? 'planed'
    : /(?:обрез|obrez)/u.test(name) ? 'trimmed' : '';
}
function izospanModel(value) {
  const model = clean(value).match(/изоспан\s+([a-zа-я]{1,3})(?=\s|\d|$)/iu)?.[1];
  return model ? model.toUpperCase().replaceAll('А', 'A').replaceAll('В', 'B').replaceAll('М', 'M').replaceAll('С', 'C').replaceAll('Д', 'D') : null;
}
function rankCatalogCandidates(products, entry, limit = 6) {
  const wanted = materialMatchTitle(entry), wantedKind = kind(wanted), wantedDimensions = dimensions(wanted);
  const wantedFilm = izospanModel(wanted);
  const wantedSeries = wanted.match(/\bGnature\s+(245|280)\b/iu)?.[1];
  const wantedGrade = grade(wanted), wantedSurface = surface(wanted);
  const words = normalized(wanted).match(/[а-яa-z]{3,}/gu) || [];
  return products.map(product => {
    const identity = product.title || new URL(product.url).pathname;
    const actualSeries = identity.match(/\bGnature\s+(245|280)\b/iu)?.[1]
      || (new URL(product.url).hostname === 'gnature.ru' ? new URL(product.url).pathname.match(/-(245|280)$/u)?.[1] : undefined);
    if (wantedSeries && actualSeries !== wantedSeries) return null;
    const actualKind = kind(identity), actualDimensions = dimensions(identity), actualGrade = grade(identity), actualSurface = surface(identity);
    // Supplier categories call the same thin stock a board/bar/beam. This is
    // discovery only: final acceptance still proves every SKU characteristic.
    const thinStock = ['bar', 'board', 'beam'].includes(wantedKind) && ['bar', 'board', 'beam'].includes(actualKind)
      && wantedDimensions.length >= 2 && actualDimensions.length >= 2
      && Math.min(...wantedDimensions.slice(0, 2)) <= 50
      && Math.min(...actualDimensions.slice(0, 2)) <= 50;
    if (wantedKind && actualKind !== wantedKind && !thinStock) return null;
    if (/изоспан/iu.test(wanted) && (wantedFilm ? izospanModel(identity) !== wantedFilm : !titleMatches(wanted, identity))) return null;
    if (wantedSurface && actualSurface && wantedSurface !== actualSurface) return null;
    if (wantedGrade && actualGrade && wantedGrade !== actualGrade) return null;
    let score = wantedSeries ? 100 : wantedFilm ? 30 : wantedKind ? 20 : 0;
    // Catalog cards omit membrane density and roll dimensions. Discovery keeps
    // the exact model; the primary-product adapter must prove every wanted fact.
    if (wantedDimensions.length && !wantedFilm && !(['insulation', 'hardware'].includes(wantedKind) && !actualDimensions.length)) {
      if (actualDimensions.length < 2) return null;
      if (wantedKind === 'panel' || wantedKind === 'insulation') {
        if (wantedDimensions.length !== actualDimensions.length
          || wantedDimensions.toSorted((a, b) => a - b).some((size, index) => size !== actualDimensions.toSorted((a, b) => a - b)[index])) return null;
      } else {
        const [a, b] = wantedDimensions, [c, d] = actualDimensions;
        if (!(a === c && b === d || a === d && b === c)) return null;
        if (wantedDimensions[2] && actualDimensions[2] && wantedDimensions[2] !== actualDimensions[2]) return null;
      }
      score += actualDimensions.length === wantedDimensions.length ? 40 : 30;
    }
    if (wantedGrade && actualGrade === wantedGrade) score += 10;
    if (wantedSurface && actualSurface === wantedSurface) score += 5;
    for (const word of words) if (normalized(identity).includes(word.slice(0, 6))) score++;
    if (!/(?:^|\s)(?:для|на|под)\s/u.test(normalized(wanted)) && /(?:^|\s)(?:для|на|под)\s/u.test(normalized(identity))) score -= 5;
    return score ? { ...product, score } : null;
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.title.length - b.title.length || a.url.localeCompare(b.url)).slice(0, limit);
}

function catalogSection(entry) {
  const name = normalized(materialMatchTitle(entry));
  if (/изоспан/iu.test(name)) return { elka: 'plenki-krovelnye' };
  let materialKind = kind(name);
  const finish = surface(name), sizes = dimensions(name);
  if (['beam', 'bar'].includes(materialKind) && isTimberProduct(name) && sizes.length === 3
    && Math.min(...sizes.slice(0, 2)) < 100 && Math.max(...sizes.slice(0, 2)) > 2 * Math.min(...sizes.slice(0, 2))) materialKind = 'board';
  if (!materialKind) return null;
  if (materialKind === 'panel') return { elka: 'osb', gostles: 'osb-plity' };
  if (materialKind === 'profile') return { elka: 'imitatsiya-brusa', gostles: 'imitaciya-brusa' };
  if (materialKind === 'insulation') return { elka: 'uteplitel' };
  if (materialKind === 'hardware') return { elka: 'krepezh' };
  if (materialKind === 'board') return finish === 'planed' ? { elka: 'stroganaya-doska', gostles: 'doska-strogannaya' }
    : finish === 'untrimmed' ? { gostles: 'neobreznaya-doska' } : { elka: 'obreznaya-doska', gostles: 'doska-obreznaya-gost' };
  if (materialKind === 'beam') return finish === 'planed' ? { elka: 'stroganyj-brus', gostles: 'strogannij-brus' }
    : { elka: 'obreznoj-brus', gostles: 'brus-obreznoj-gost' };
  return finish === 'planed' ? { elka: 'stroganyj-brusok', gostles: 'brusok-strogannij' } : { elka: 'brusok', gostles: 'obreznoj-brusok' };
}

function parseWooCatalog(value, base) {
  let list;
  try { list = JSON.parse(boundedMarkup(value)); } catch (error) { if (error.code === 'BODY_LIMIT') throw error; throw failure('CATALOG_JSON'); }
  if (!Array.isArray(list) || list.length > 30) throw failure('CATALOG_JSON');
  const found = new Map();
  for (const product of list) {
    if (!product || typeof product !== 'object' || typeof product.name !== 'string' || product.name.length > 1000) continue;
    try {
      const url = ownUrl(product.permalink, base);
      if (!productPath(url, 'emwoody.ru')) continue;
      const title = clean(decode(product.name));
      if (title) found.set(url.href, { url: url.href, title });
    } catch { /* API results are discovery data only; foreign links are refused. */ }
  }
  return [...found.values()];
}
function wooQuery(entry) {
  const title = clean(materialMatchTitle(entry));
  // Family search stays small with the public _fields projection. Match the
  // exact model/SKU afterwards rather than trust search descriptions or prices.
  if (/изоспан/iu.test(title)) return 'Изоспан';
  if (/скандик|scandic/iu.test(title)) return 'Скандик';
  if (/сенеж/iu.test(title)) return 'Сенеж';
  return clean(title.replace(/\([^()]*\)/gu, ' ')).slice(0, 180);
}

function createMaterialPriceCatalogs() {
  // Keep parsed links only; bounded size and lifetime even in a long-lived worker.
  const cache = new Map();
  async function load(url, xml, fetch, signal) {
    if (signal?.aborted) throw signal.reason || failure('ABORT_ERR');
    const previous = cache.get(url);
    if (previous && previous.expires > Date.now()) return previous.promise;
    if (previous) cache.delete(url);
    while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    const item = { expires: Date.now() + CACHE_MS };
    item.promise = Promise.resolve().then(async () => {
      try {
        const raw = await fetch(url, { allowXml: xml === true });
        const resolved = ownUrl(typeof raw === 'object' && raw?.url || url, url);
        if (!xml && new URL(url).pathname.startsWith('/category/') && resolved.pathname !== new URL(url).pathname) {
          throw Object.assign(failure('CATALOG_REDIRECT'), { redirectedUrl: resolved.href });
        }
        return xml === 'json' ? parseWooCatalog(raw, url) : xml ? parseCatalogXml(raw, url) : catalogCards(raw, url);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'CATALOG_LIMIT') cache.delete(url);
        else item.expires = Date.now() + FAILURE_CACHE_MS;
        throw error;
      }
    });
    cache.set(url, item);
    return item.promise;
  }
  return {
    supports(domain, entry) {
      if (['gnature.ru', 'kraskivtsvet.ru'].includes(domain)) return /\bGnature\s+(245|280)\b/iu.test(materialMatchTitle(entry));
      return domain === 'emwoody.ru' ? Boolean(wooQuery(entry))
        : domain === 'shop.rvul.ru' ? kind(materialMatchTitle(entry)) === 'insulation'
          : SUPPLIERS.has(domain) && Boolean(catalogSection(entry));
    },
    async findCandidates(domain, entry, { fetch, signal } = {}) {
      const section = catalogSection(entry);
      if (['gnature.ru', 'kraskivtsvet.ru'].includes(domain)) {
        const series = materialMatchTitle(entry).match(/\bGnature\s+(245|280)\b/iu)?.[1];
        if (!series) return [];
        const url = domain === 'gnature.ru' ? 'https://gnature.ru/catalog'
          : 'https://kraskivtsvet.ru/index.php?route=product/search&search=' + encodeURIComponent('Gnature ' + series);
        return rankCatalogCandidates(await load(url, false, fetch, signal), entry);
      }
      if (domain === 'emwoody.ru') {
        const query = wooQuery(entry);
        if (!query) return [];
        const url = 'https://emwoody.ru/wp-json/wc/store/v1/products?search=' + encodeURIComponent(query) + '&per_page=30&_fields=id,name,permalink';
        return rankCatalogCandidates(await load(url, 'json', fetch, signal), entry);
      }
      if (domain === 'shop.rvul.ru') {
        if (kind(materialMatchTitle(entry)) !== 'insulation') return [];
        const index = await load('https://shop.rvul.ru/sitemap-iblock-92.xml', true, fetch, signal);
        return rankCatalogCandidates(index.products, entry);
      }
      if (!SUPPLIERS.has(domain) || !section) return [];
      let products;
      if (domain === 'elka-palka.ru') {
        if (!section.elka) return [];
        products = await load('https://elka-palka.ru/' + section.elka, false, fetch, signal);
      } else {
        const plannedUrl = section.gostles && 'https://gostles.ru/category/' + section.gostles + '/';
        try {
          if (!plannedUrl) throw failure('CATALOG_UNKNOWN');
          products = await load(plannedUrl, false, fetch, signal);
        } catch (error) {
          // A sitemap is an optional recovery path, never a dependency of an
          // available category. Forbidden/challenged requests are not retried.
          if (!['CATALOG_UNKNOWN', 'CATALOG_REDIRECT'].includes(error?.code)
            && !(error?.code === 'HTTP_STATUS' && [404, 410].includes(error.httpStatus))) throw error;
          const index = await load('https://gostles.ru/sitemap-shop.xml', true, fetch, signal);
          products = [...index.products];
          const category = index.categories.find(item => item.url === error.redirectedUrl
            || item.url !== plannedUrl && new URL(item.url).pathname === '/category/' + section.gostles + '/');
          if (category) products.push(...await load(category.url, false, fetch, signal));
        }
      }
      return rankCatalogCandidates(products, entry);
    },
  };
}

module.exports = { createMaterialPriceCatalogs, parseCatalogXml, catalogCards, rankCatalogCandidates, parseWooCatalog };
