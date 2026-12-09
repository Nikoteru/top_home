const { titleMatches, materialMatchTitle, normalizeUnit, decimal } = require('../utils/materialPricePolicy');

const PRODUCTS = Object.freeze({
  'mosfanera.ru': { path: '/catalog/fanera-fk/fanera-fk-3-4/fanera-fk-21-mm-1525-1525-3-4/', sku: '2173', family: 'plywood' },
  'timberia.ru': { path: '/catalog/tssp/tssp-10-mm-3200kh1250-mm-/', sku: '4134', family: 'csp' },
});

/**
 * Read the two inspected primary retail sheet layouts. The native source does
 * not state NewCondition: new stock is established narrowly by its ordinary
 * primary catalog SKU, one-sheet retail price and active same-SKU cart controls.
 * No structured condition or VAT assertion is fabricated for the source.
 */
function extractPublicRetailOffer(page, helpers) {
  const { markupNodes, nodeText, visible, inside, closest, normalize, key, money } = helpers;
  let url;
  try { url = new URL(page.url); } catch { return null; }
  const config = PRODUCTS[url.hostname];
  if (!config || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== config.path) return null;
  const { html } = page;
  const nodes = markupNodes(html);
  if (!nodes) return null;
  const classes = (node, ...wanted) => wanted.every(value => (node.attrs.class || '').split(/\s+/u).includes(value));
  const schema = (value, wanted) => new RegExp('^https?://schema\\.org/' + wanted + '$', 'u').test(value || '');
  const scope = node => closest(node, parent => Object.hasOwn(parent.attrs, 'itemscope'));
  const properties = (parent, name) => nodes.filter(node => inside(node, parent) && visible(node) && node.attrs.itemprop === name && scope(node) === parent);
  const field = (parent, name) => {
    const found = properties(parent, name);
    return found.length === 1 ? normalize(found[0].attrs.content ?? found[0].attrs.href ?? nodeText(found[0], html)) : null;
  };
  const canonical = nodes.filter(node => node.tag === 'link' && key(node.attrs.rel) === 'canonical' && closest(node, parent => parent.tag === 'head'));
  const headings = nodes.filter(node => node.tag === 'h1' && visible(node));
  const roots = nodes.filter(node => Object.hasOwn(node.attrs, 'itemscope') && schema(node.attrs.itemtype, 'Product')
    && classes(node, 'product-container', 'catalog_detail') && visible(node) && node.end);
  if (canonical.length !== 1 || canonical[0].attrs.href !== url.href || headings.length !== 1 || roots.length !== 1) return null;
  const root = roots[0], title = field(root, 'name'), sku = field(root, 'sku');
  if (!title || key(title) !== key(page.title) || key(nodeText(headings[0], html)) !== key(title)
    || headings[0].start >= root.start || sku !== config.sku) return null;
  const sameUrl = value => { try { return new URL(value, url).href === url.href; } catch { return false; } };
  if (!sameUrl(field(root, 'url'))) return null;
  const offers = properties(root, 'offers').filter(node => Object.hasOwn(node.attrs, 'itemscope') && schema(node.attrs.itemtype, 'Offer'));
  if (offers.length !== 1) return null;
  const offer = offers[0], price = money(field(offer, 'price'));
  if (!price || field(offer, 'priceCurrency') !== 'RUB' || !schema(field(offer, 'availability'), 'InStock') || !sameUrl(field(offer, 'url'))) return null;
  const forbidden = new Set(['lowPrice', 'highPrice', 'minPrice', 'maxPrice', 'eligibleQuantity', 'minimumOrderQuantity', 'referenceQuantity',
    'eligibleTransactionVolume', 'validForMemberTier', 'eligibleCustomerType', 'coupon', 'couponCode', 'discountCode', 'promoCode', 'priceComponent']);
  // Parallel native JSON-LD for this same primary SKU may contradict the DOM.
  // Retail-layout proof cannot erase explicit tax, condition, stock or price
  // restrictions published elsewhere in its structured representation.
  for (const product of (page.products || []).filter(candidate => key(candidate?.name) === key(title))) {
    const pending = [product];
    let inspected = 0;
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== 'object' || Array.isArray(value) || ++inspected > 100) return null;
      if (value.valueAddedTaxIncluded === false || /^(?:false|0)$/iu.test(String(value.valueAddedTaxIncluded ?? ''))
        || value.itemCondition && !schema(value.itemCondition, 'NewCondition')
        || value.availability && !schema(value.availability, 'InStock')
        || value.priceCurrency !== undefined && value.priceCurrency !== 'RUB'
        || value.price !== undefined && decimal(money(value.price)) !== decimal(price)
        || [...forbidden].some(name => value[name] !== undefined)) return null;
      for (const nested of [value.offers, value.priceSpecification]) {
        if (nested !== undefined) pending.push(...(Array.isArray(nested) ? nested : [nested]));
      }
    }
  }
  const primaryNodes = nodes.filter(node => inside(node, root));
  if (primaryNodes.some(node => forbidden.has(node.attrs.itemprop)
    || node.attrs.itemprop === 'itemCondition' && !schema(node.attrs.content ?? node.attrs.href ?? nodeText(node, html), 'NewCondition')
    || node.attrs.itemprop === 'valueAddedTaxIncluded' && /^(?:false|0)$/iu.test(normalize(node.attrs.content ?? nodeText(node, html))))) return null;
  const infos = primaryNodes.filter(node => classes(node, 'product-info') && visible(node));
  if (infos.length !== 1 || infos[0].attrs.id !== `bx_117848907_${sku}`) return null;
  const info = infos[0], infoText = nodeText(info, html);
  if (infoText.length > 20000 || /нет\s+в\s+наличии|не\s+в\s+наличии|под\s+заказ|уточн(?:ите|ить|яйте)\s+(?:цен|налич)|цен[ауы]\s+по\s+запросу|минимальн[\p{L}]*\s+(?:сумм|заказ|парт)|по\s+(?:карте|купону)|с\s+(?:картой|промокодом)|промокод|для\s+(?:участников|юридических)|только\s+для\s+|оптов[\p{L}]*\s+цен|заказ\s+от\s+\d/iu.test(infoText)
    || /уцен[её]н|б\s*\/\s*у|витринн[\p{L}]*\s+образец|восстановлен|бывш[\p{L}]*\s+в\s+употреблении/iu.test(title + ' ' + infoText)) return null;
  const stock = primaryNodes.filter(node => inside(node, info) && classes(node, 'item-stock') && visible(node));
  if (stock.length !== 1 || stock[0].attrs['data-id'] !== info.attrs.id
    || !/^(?:много|есть\s+в\s+наличии|в\s+наличии)$/iu.test(nodeText(stock[0], html))) return null;
  const carts = primaryNodes.filter(node => inside(node, info) && classes(node, 'to-cart') && visible(node));
  if (carts.length !== 1 || carts[0].attrs['data-item'] !== sku || carts[0].attrs['data-currency'] !== 'RUB'
    || decimal(money(carts[0].attrs['data-value'])) !== decimal(price)
    || carts[0].attrs['data-ratio'] !== '1' || carts[0].attrs['data-float_ratio'] !== '1' || carts[0].attrs['data-quantity'] !== '1'
    || !/^в\s+корзину$/iu.test(nodeText(carts[0], html)) || /disabled|inactive/u.test(carts[0].attrs.class || '')) return null;
  const quantities = primaryNodes.filter(node => inside(node, info) && node.tag === 'input' && node.attrs.name === 'quantity' && visible(node));
  if (quantities.length !== 1 || quantities[0].attrs.id !== `${info.attrs.id}_quantity` || quantities[0].attrs.value !== '1'
    || quantities[0].attrs.min && quantities[0].attrs.min !== '1' || quantities[0].attrs.step && quantities[0].attrs.step !== '1') return null;
  const prices = primaryNodes.filter(node => inside(node, info) && classes(node, 'price') && visible(node)
    && !closest(node, parent => ['s', 'del'].includes(parent.tag) || /(?:^|\s)(?:old-price|price-old|compare-at-price)(?:\s|$)/u.test(parent.attrs.class || '')));
  if (!prices.length || prices.length > 2) return null;
  let sourceUnit;
  for (const priceNode of prices) {
    const values = primaryNodes.filter(node => inside(node, priceNode) && classes(node, 'price_value') && visible(node));
    const currencies = primaryNodes.filter(node => inside(node, priceNode) && classes(node, 'price_currency') && visible(node));
    const measures = primaryNodes.filter(node => inside(node, priceNode) && classes(node, 'price_measure') && visible(node));
    const measure = measures.length === 1 && nodeText(measures[0], html).match(/^\/\s*(шт\.?|лист)$/iu)?.[1];
    if (priceNode.attrs['data-currency'] !== 'RUB' || decimal(money(priceNode.attrs['data-value'])) !== decimal(price)
      || values.length !== 1 || decimal(money(nodeText(values[0], html))) !== decimal(price)
      || currencies.length !== 1 || nodeText(currencies[0], html) !== '₽' || !measure
      || sourceUnit && normalizeUnit(sourceUnit) !== normalizeUnit(measure)) return null;
    sourceUnit = measure;
  }
  const specs = new Map();
  for (const row of properties(root, 'additionalProperty')) {
    if (!schema(row.attrs.itemtype, 'PropertyValue')) return null;
    const name = field(row, 'name'), value = field(row, 'value');
    if (!name || !value || specs.has(key(name))) return null;
    specs.set(key(name), value);
  }
  let identity, dimensions;
  if (config.family === 'csp') {
    const parts = title.match(/^ЦСП\s+(\d+)\s+мм\s+(\d+)\s*[xх×]\s*(\d+)\s+мм$/iu);
    if (!parts || specs.get('тип') !== 'ЦСП' || specs.get('толщина, мм') !== parts[1] || specs.get('длина, мм') !== parts[2]
      || specs.get('ширина, мм') !== parts[3] || specs.get('размеры, мм')?.replace(/[xх×]/gu, 'х') !== `${parts[2]}х${parts[3]}`
      || specs.get('квадратура листа, м2') !== '4' || BigInt(parts[2]) * BigInt(parts[3]) !== 4000000n) return null;
    dimensions = { thicknessMm: parts[1], lengthMm: parts[2], widthMm: parts[3], areaPerPieceM2: '4' };
    identity = `ЦСП ${parts[1]}х${parts[3]}х${parts[2]} мм, 4 м²`;
  } else {
    const parts = title.match(/^Фанера\s+ФК\s+(\d+)\s+мм\s+(\d+)\s*[xх×]\s*(\d+)\s+мм\s+(3\/4)\s+(шлифованная)$/iu);
    if (!parts || specs.get('толщина') !== `${parts[1]} мм` || specs.get('длина, мм') !== `${parts[2]} мм`
      || specs.get('ширина, мм') !== `${parts[3]} мм` || specs.get('марка') !== 'ФК' || specs.get('сорт') !== parts[4]
      || specs.get('поверхность') !== parts[5]) return null;
    dimensions = { thicknessMm: parts[1], lengthMm: parts[2], widthMm: parts[3], grade: parts[4], surface: parts[5] };
    identity = `Фанера ФК ${parts[1]} мм ${parts[2]}х${parts[3]} мм сорт ${parts[4]} ${parts[5]}`;
  }
  if (!titleMatches(materialMatchTitle(page.entry), identity)) return null;
  const region = /московск[\p{L}]*\s+област/iu.test(infoText) ? 'Московская область' : /москв[ауыое]/iu.test(infoText) ? 'Москва' : null;
  if (!region || /без\s+ндс|ндс\s+не\s+(?:включ|уч)/iu.test(infoText)) return null;
  const taxIncluded = primaryNodes.some(node => inside(node, info) && classes(node, 'price-with-nds') && visible(node)
    && /^Цена указана с учетом НДС(?:\s+\d+(?:[.,]\d+)?%)?$/iu.test(nodeText(node, html)));
  const firstPrice = prices[0], quoteStart = firstPrice.start, quoteEnd = stock[0].end;
  if (quoteEnd <= quoteStart) return null;
  const quote = helpers.stripHtml(html.slice(quoteStart, quoteEnd));
  if (quote.length < 8 || quote.length > 2000 || !normalize(page.groundText).includes(quote)) return null;
  return { title: identity, url: url.href, supplier: url.hostname, price, unit: sourceUnit, currency: 'RUB', inStock: true,
    vatIncluded: taxIncluded ? true : null, taxStatus: taxIncluded ? 'included' : 'not-stated', retailPrice: true,
    condition: 'new', priceKind: 'exact', match: true, verified: true, region, evidenceQuote: quote,
    evidenceAttributes: { sourceTitle: title, nativeSku: sku, canonicalUrl: url.href, sourceUnit,
      conditionBasis: 'primary-new-retail-sheet-catalog', sourceItemCondition: field(offer, 'itemCondition') || field(root, 'itemCondition') || null, ...dimensions } };
}

module.exports = { extractPublicRetailOffer };
