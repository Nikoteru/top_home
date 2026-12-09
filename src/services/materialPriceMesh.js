const { titleMatches, materialMatchTitle, normalizeUnit, decimal } = require('../utils/materialPricePolicy');
const { scriptBlocks } = require('../utils/materialPriceHtml');

const PRODUCT_PATH = '/catalog/setka-metallicheskaya/setka-otsinkovannaya-rulon/setka_svarnaya_yacheyka_6kh6mm_rulon_1kh10_m_tolshchina_0_6_mm_gost_otsinkovannaya_ot_gryzunov/';
const SKU = '12528';

// One inspected retail roll. Its document title contains an obsolete price;
// only the same primary SKU's current native price, visible price/unit and
// literal product data may establish the offer. Scripts are never executed.
function extractMeshOffer(page, helpers) {
  const { markupNodes, nodeText, visible, inside, closest, normalize, key, money, stripHtml, jsonLiteral } = helpers;
  let url;
  try { url = new URL(page.url); } catch { return null; }
  if (url.hostname !== 'stalkrepej.ru' || url.pathname !== PRODUCT_PATH || url.search
    || normalizeUnit(page.unit?.value) !== 'шт') return null;
  const html = page.html, nodes = markupNodes(html);
  if (!nodes) return null;
  const classes = (node, ...names) => names.every(name => (node.attrs.class || '').split(/\s+/u).includes(name));
  const schema = (value, wanted) => new RegExp('^https?://schema\\.org/' + wanted + '$', 'u').test(value || '');
  const canonicals = nodes.filter(node => node.tag === 'link' && key(node.attrs.rel) === 'canonical' && closest(node, parent => parent.tag === 'head'));
  const headings = nodes.filter(node => node.tag === 'h1' && node.attrs.id === 'pagetitle' && visible(node));
  const roots = nodes.filter(node => schema(node.attrs.itemtype, 'Product') && Object.hasOwn(node.attrs, 'itemscope')
    && classes(node, 'product-container', 'detail', 'element_1') && node.end && visible(node));
  if (canonicals.length !== 1 || canonicals[0].attrs.href !== page.url || headings.length !== 1 || roots.length !== 1) return null;
  const root = roots[0], title = nodeText(headings[0], html);
  if (key(title) !== key(page.title) || headings[0].end >= root.start
    || !/^Сетка сварная, ячейка 6х6мм \(рулон 1х10 м\) толщина 0,6 мм ГОСТ , оцинкованная от грызунов$/iu.test(title)
    || !titleMatches(materialMatchTitle(page.entry), title)) return null;
  const scope = node => closest(node, parent => Object.hasOwn(parent.attrs, 'itemscope'));
  const properties = (parent, name) => nodes.filter(node => inside(node, parent) && node.attrs.itemprop === name && scope(node) === parent);
  const field = (parent, name) => {
    const matches = properties(parent, name);
    return matches.length === 1 ? normalize(matches[0].attrs.content ?? matches[0].attrs.href ?? nodeText(matches[0], html)) : null;
  };
  if (key(field(root, 'name')) !== key(title) || field(root, 'url') !== page.url || field(root, 'sku') !== SKU) return null;
  const offers = properties(root, 'offers').filter(node => schema(node.attrs.itemtype, 'AggregateOffer') && classes(node, 'catalog-detail__buy-block')
    && node.attrs['data-id'] === SKU && visible(node) && node.end);
  if (offers.length !== 1) return null;
  const offer = offers[0], price = money(field(offer, 'price'));
  if (!price || field(offer, 'priceCurrency') !== 'RUB' || !schema(field(offer, 'availability'), 'InStock') || field(offer, 'url') !== page.url) return null;
  const item = jsonLiteral(offer.attrs['data-item'] || '', 0);
  if (!item || item.end !== offer.attrs['data-item'].length || String(item.value.ID) !== SKU || key(item.value.NAME) !== key(title)
    || item.value.DETAIL_PAGE_URL !== PRODUCT_PATH) return null;
  const primaryNodes = nodes.filter(node => inside(node, root));
  const forbidden = new Set(['lowPrice', 'highPrice', 'minPrice', 'maxPrice', 'eligibleQuantity', 'minimumOrderQuantity', 'referenceQuantity',
    'eligibleTransactionVolume', 'validForMemberTier', 'eligibleCustomerType', 'coupon', 'couponCode', 'discountCode', 'promoCode', 'priceComponent']);
  if (primaryNodes.some(node => forbidden.has(node.attrs.itemprop)
    || node.attrs.itemprop === 'valueAddedTaxIncluded' && /^(?:false|0)$/iu.test(node.attrs.content || nodeText(node, html))
    || node.attrs.itemprop === 'itemCondition' && !schema(node.attrs.content ?? node.attrs.href ?? nodeText(node, html), 'NewCondition'))) return null;
  const primaryText = nodeText(root, html);
  if (primaryText.length > 50000 || /без\s+НДС|НДС\s+не\s+(?:включ|уч)|нет\s+в\s+наличии|не\s+в\s+наличии|под\s+заказ|уточн(?:ите|ить|яйте)\s+цен|цен[ауы]\s+по\s+запросу|минимальн[\p{L}]*\s+(?:сумм|заказ|парт)|заказ\s+от\s+\d|при\s+покупке|оптов[\p{L}]*\s+цен|только\s+для\s+(?:юридических|оптовых|дилеров|участников|держателей|клуб)|по\s+(?:карте|купону)|с\s+(?:картой|промокодом)|уцен[её]н|б\s*\/\s*у|витринн[\p{L}]*\s+образец|восстановлен|бывш[\p{L}]*\s+в\s+употреблении/iu.test(primaryText)) return null;
  for (const product of (page.products || []).filter(candidate => key(candidate.name) === key(title) || String(candidate.sku) === SKU)) {
    const listed = Array.isArray(product.offers) ? product.offers : [product.offers].filter(Boolean);
    const facts = [product, ...listed];
    const allFacts = [...facts, ...facts.flatMap(value => Array.isArray(value.priceSpecification) ? value.priceSpecification : [value.priceSpecification].filter(Boolean))];
    if (allFacts.some(value => value.valueAddedTaxIncluded === false || value.itemCondition && !schema(value.itemCondition, 'NewCondition')
      || value.availability && !schema(value.availability, 'InStock') || value.priceCurrency && value.priceCurrency !== 'RUB'
      || money(value.price) && decimal(money(value.price)) !== decimal(price) || [...forbidden].some(prop => value[prop] !== undefined))) return null;
  }
  const prices = primaryNodes.filter(node => inside(node, offer) && classes(node, 'price__new-val') && visible(node));
  const carts = primaryNodes.filter(node => inside(node, offer) && classes(node, 'to_cart') && node.attrs['data-action'] === 'basket' && visible(node));
  if (prices.length !== 1 || carts.length !== 1) return null;
  const visiblePrice = nodeText(prices[0], html).match(/^([\d\s]+(?:[.,]\d+)?)\s*₽\s*\/\s*(шт)$/iu);
  if (!visiblePrice || decimal(money(visiblePrice[1])) !== decimal(price)) return null;
  const cart = carts[0];
  if (cart.attrs['data-id'] !== SKU || cart.attrs['data-ratio'] !== '1' || cart.attrs['data-float_ratio'] !== '1'
    || cart.attrs['data-quantity'] !== '1' || !/^\d+$/u.test(cart.attrs['data-max'] || '') || BigInt(cart.attrs['data-max']) < 1n
    || !/^В корзину$/iu.test(nodeText(cart, html)) || cart.attrs['aria-disabled'] === 'true' || /disabled|inactive/u.test(cart.attrs.class || '')) return null;
  const counters = primaryNodes.filter(node => inside(node, offer) && node.tag === 'input' && classes(node, 'counter__count') && visible(node));
  if (counters.length !== 1 || counters[0].attrs.value !== '1' || counters[0].attrs.min && counters[0].attrs.min !== '1'
    || counters[0].attrs.step && counters[0].attrs.step !== '1') return null;
  const stock = primaryNodes.filter(node => classes(node, 'status-container', 'instock') && node.attrs['data-state'] === 'instock' && visible(node));
  if (stock.length !== 1 || !/^Есть в наличии$/iu.test(nodeText(stock[0], html))) return null;
  const blocks = primaryNodes.filter(node => classes(node, 'properties', 'properties__container', 'js-offers-prop')
    && closest(node, parent => classes(parent, 'char-side')) && visible(node));
  if (blocks.length !== 1) return null;
  const specs = new Map();
  for (const row of primaryNodes.filter(node => inside(node, blocks[0]) && classes(node, 'properties__item') && visible(node))) {
    const names = primaryNodes.filter(node => inside(node, row) && classes(node, 'properties__title') && visible(node));
    const values = primaryNodes.filter(node => inside(node, row) && classes(node, 'properties__value') && visible(node));
    if (names.length !== 1 || values.length !== 1 || specs.has(key(nodeText(names[0], html)))) return null;
    specs.set(key(nodeText(names[0], html)), nodeText(values[0], html));
  }
  if (specs.get('ширина (мм)') !== '1000' || specs.get('диаметр проволоки') !== '0,6 мм' || specs.get('покрытие') !== 'Оцинкованные'
    || specs.get('кол-во в ул.') !== '10 м.кв.' || specs.get('ячейка') !== '6х6') return null;
  const scripts = [...scriptBlocks(html)].map(([, body]) => body).join('\n');
  const calls = [...scripts.matchAll(/\bJViewed\.get\(\)\.addProduct\(\s*12528\s*,\s*/gu)];
  if (calls.length !== 1) return null;
  const parsed = jsonLiteral(scripts, calls[0].index + calls[0][0].length);
  const data = parsed?.value;
  if (!data || !/^\);/u.test(scripts.slice(parsed.end).trimStart()) || String(data.ID) !== SKU || String(data.PRODUCT_ID) !== SKU
    || key(data.NAME) !== key(title) || data.DETAIL_PAGE_URL !== PRODUCT_PATH || normalizeUnit(data.CATALOG_MEASURE_NAME) !== 'шт'
    || decimal(money(data.PRICE?.PRICE)) !== decimal(price) || data.PRICE?.CURRENCY !== 'RUB' || data.WITH_OFFERS !== 'N') return null;
  const addresses = nodes.filter(node => classes(node, 'address__text') && closest(node, parent => classes(parent, 'footer__info'))
    && closest(node, parent => classes(parent, 'footer__address')) && visible(node)
    && /городской округ Мытищи, Московская область/iu.test(nodeText(node, html)));
  if (addresses.length !== 1) return null;
  const quote = stripHtml(html.slice(prices[0].start, stock[0].end));
  if (quote.length < 8 || quote.length > 2000 || !normalize(page.groundText).includes(quote)) return null;
  const vat = primaryNodes.some(node => node.attrs.itemprop === 'valueAddedTaxIncluded' && /^(?:true|1)$/iu.test(node.attrs.content || nodeText(node, html)));
  return { title, price, unit: 'шт.', url: page.url, supplier: 'stalkrepej.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: vat ? true : null, taxStatus: vat ? 'included' : 'not-stated', retailPrice: true,
    condition: 'new', priceKind: 'exact', verified: true, region: 'Московская область', evidenceQuote: quote,
    evidenceAttributes: { sourceTitle: title, nativeSku: SKU, cellWidthMm: '6', cellHeightMm: '6', wireDiameterMm: '0.6',
      material: 'оцинкованная', production: 'сварная', rollWidthMetres: '1', rollLengthMetres: '10', areaPerRollM2: '10',
      physicalItemType: 'roll', physicalItemCount: '1', regionalSellerAddress: nodeText(addresses[0], html),
      priceSource: 'primary-visible-native-and-literal-product-data', conditionBasis: 'primary-new-retail-mesh-catalog' } };
}

module.exports = { extractMeshOffer };
