const { titleMatches, materialMatchTitle, normalizeUnit, decimal } = require('../utils/materialPricePolicy');

const PRODUCT_PATH = '/pilomaterialy/nagel-berezovyj/nagel-berezovyj-25-mm-sort-1-cena-za-sht';

/**
 * One inspected Vashsnabstroy retail SKU. Its current price-box repeats the
 * class attribute, so the shared strict parser correctly refuses its visibility.
 * Permit only that exact harmless opening here; all other nodes and ancestors
 * retain the shared visibility rules. JSON-LD, the same primary visible price,
 * one-item cart, stock and literal first description fact must corroborate it.
 */
function extractNagelOffer(page, helpers) {
  const { markupNodes, nodeText, visible, inside, closest, normalize, key, money } = helpers;
  let url;
  try { url = new URL(page.url); } catch { return null; }
  if (url.protocol !== 'https:' || !['vashsnabstroy.ru', 'www.vashsnabstroy.ru'].includes(url.hostname)
    || url.username || url.password || url.port || url.search || url.hash || url.pathname !== PRODUCT_PATH
    || normalizeUnit(page.unit?.value) !== 'шт' || typeof page.html !== 'string'
    || typeof page.groundText !== 'string' || !Array.isArray(page.products)) return null;
  const html = page.html, nodes = markupNodes(html);
  if (!nodes) return null;
  const schema = (value, wanted) => typeof value === 'string' && new RegExp('^(?:https?://schema\\.org/)?' + wanted + '$', 'u').test(value);
  const classes = (node, ...wanted) => wanted.every(value => (node.attrs.class || '').split(/\s+/u).includes(value));
  const headings = nodes.filter(node => node.tag === 'h1' && visible(node));
  if (headings.length !== 1) return null;
  const productNodes = nodes.filter(node => Object.hasOwn(node.attrs, 'itemscope') && schema(node.attrs.itemtype, 'Product') && node.end && visible(node));
  const roots = productNodes.filter(node => inside(headings[0], node));
  const canonicals = nodes.filter(node => node.tag === 'link' && key(node.attrs.rel) === 'canonical' && closest(node, parent => parent.tag === 'head'));
  if (roots.length !== 1 || headings.length !== 1 || !inside(headings[0], roots[0]) || headings[0].attrs.itemprop !== 'name'
    || canonicals.length !== 1 || canonicals[0].attrs.href !== url.href) return null;
  const root = roots[0], title = nodeText(headings[0], html);
  if (!/^Нагель бер[её]зовый\s*-\s*25 мм, сорт 1 \(цена за шт\)$/iu.test(title) || key(page.title) !== key(title)) return null;
  const products = page.products.filter(product => product && schema(product['@type'], 'Product'));
  if (products.length !== 1 || key(products[0].name) !== key(title) || products[0].url !== url.href) return null;
  const product = products[0], offer = product.offers;
  if (!offer || Array.isArray(offer) || !schema(offer['@type'], 'Offer') || offer.url && offer.url !== url.href
    || !money(offer.price) || offer.priceCurrency !== 'RUB' || !schema(offer.availability, 'InStock')) return null;
  const forbidden = ['lowPrice', 'highPrice', 'minPrice', 'maxPrice', 'eligibleQuantity', 'minimumOrderQuantity', 'referenceQuantity',
    'eligibleTransactionVolume', 'validForMemberTier', 'eligibleCustomerType', 'coupon', 'couponCode', 'discountCode', 'promoCode', 'priceComponent'];
  const specifications = [product, offer, ...[product.priceSpecification || [], offer.priceSpecification || []].flat()];
  if (specifications.some(item => !item || typeof item !== 'object' || forbidden.some(field => item[field] !== undefined)
    || item.valueAddedTaxIncluded === false || item.itemCondition && !schema(item.itemCondition, 'NewCondition')
    || item.availability !== undefined && !schema(item.availability, 'InStock')
    || item.priceCurrency !== undefined && item.priceCurrency !== 'RUB')) return null;
  // The actual page repeats this same SKU as a metadata-only sibling Product.
  // It is corroboration, never an alternative source for a missing primary fact.
  const sidecars = productNodes.filter(node => node !== root);
  if (sidecars.length > 1) return null;
  for (const sidecar of sidecars) {
    if (sidecar.tag !== 'span' || sidecar.parent !== root.parent) return null;
    const sideNodes = nodes.filter(node => inside(node, sidecar));
    if (sideNodes.some(node => !visible(node) || !['span', 'meta', 'link'].includes(node.tag) || forbidden.includes(node.attrs.itemprop)
      || node.attrs.itemprop === 'itemCondition' && !schema(node.attrs.content || node.attrs.href || nodeText(node, html), 'NewCondition')
      || node.attrs.itemprop === 'valueAddedTaxIncluded' && /^(?:false|0)$/iu.test(node.attrs.content || nodeText(node, html)))) return null;
    const properties = (parent, name) => sideNodes.filter(node => inside(node, parent) && node.attrs.itemprop === name
      && closest(node, ancestor => Object.hasOwn(ancestor.attrs, 'itemscope')) === parent);
    const field = (parent, name) => { const matches = properties(parent, name); return matches.length === 1 ? normalize(matches[0].attrs.content || matches[0].attrs.href || nodeText(matches[0], html)) : null; };
    const offers = properties(sidecar, 'offers');
    if (key(field(sidecar, 'name')) !== key(title) || field(sidecar, 'url') !== url.href
      || normalize(field(sidecar, 'description')) !== normalize(product.description) || offers.length !== 1
      || !schema(offers[0].attrs.itemtype, 'Offer') || field(offers[0], 'priceCurrency') !== 'RUB'
      || !money(field(offers[0], 'price')) || decimal(money(field(offers[0], 'price'))) !== decimal(money(offer.price))
      || !schema(field(offers[0], 'availability'), 'InStock')) return null;
  }
  const within = predicate => nodes.filter(node => inside(node, root) && predicate(node));
  const primary = within(node => classes(node, 'product-info') && node.end && visible(node));
  const descriptions = within(node => node.attrs.id === 'tab-description' && node.attrs.itemprop === 'description' && node.end && visible(node));
  if (primary.length !== 1 || descriptions.length !== 1) return null;
  const facts = within(node => inside(node, descriptions[0]) && node.tag === 'strong' && visible(node));
  const proof = facts.length && nodeText(facts[0], html);
  if (!/^Бер[её]зовый нагель\s*-\s*диаметр 25 мм, первый сорт, длина 1[,.]20 м$/iu.test(proof || '')
    || !normalize(product.description).startsWith(proof)) return null;
  const identity = 'Нагель березовый 25х1200 мм, сорт 1';
  if (!titleMatches(materialMatchTitle(page.entry), identity)) return null;
  const info = primary[0], infoNodes = within(node => inside(node, info));
  const opening = node => html.slice(node.start, html.indexOf('>', node.start) + 1);
  const priceBoxes = infoNodes.filter(node => node.tag === 'ul' && node.end
    && (classes(node, 'price-box') && visible(node)
      || node.invalidAttributes && /^<ul\s+class="price-box"\s+class="list-unstyled"\s*>$/u.test(opening(node))));
  if (priceBoxes.length !== 1) return null;
  const box = priceBoxes[0];
  function priceVisible(node) {
    for (let parent = node; parent?.tag; parent = parent.parent) {
      if (parent === box && parent.invalidAttributes) continue;
      if (parent.invalidAttributes || Object.hasOwn(parent.attrs, 'hidden') || Object.hasOwn(parent.attrs, 'disabled')
        || /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(parent.attrs.style || '') || parent.attrs['aria-hidden'] === 'true') return false;
    }
    return true;
  }
  const prices = infoNodes.filter(node => inside(node, box) && node.tag === 'span' && node.attrs.itemprop === 'price' && classes(node, 'real') && priceVisible(node));
  const inlineOffers = infoNodes.filter(node => inside(node, box) && node.attrs.itemprop === 'offers'
    && Object.hasOwn(node.attrs, 'itemscope') && schema(node.attrs.itemtype, 'Offer') && priceVisible(node));
  if (prices.length !== 1 || inlineOffers.length !== 1 || !inside(prices[0], inlineOffers[0])) return null;
  const publishedPrice = nodeText(prices[0], html).match(/^(\d+(?:[.,]\d{1,2})?)\s+р\.$/u)?.[1];
  if (!money(publishedPrice) || decimal(money(publishedPrice)) !== decimal(money(offer.price))) return null;
  const stocks = infoNodes.filter(node => node.tag === 'span' && visible(node) && /^На складе$/iu.test(nodeText(node, html)));
  const nativeStock = infoNodes.filter(node => inside(node, inlineOffers[0]) && node.attrs.itemprop === 'availability' && priceVisible(node));
  const carts = infoNodes.filter(node => node.tag === 'button' && node.attrs.id === 'button-cart' && visible(node));
  const quantities = infoNodes.filter(node => node.tag === 'input' && node.attrs.name === 'quantity' && visible(node));
  const ids = infoNodes.filter(node => node.tag === 'input' && node.attrs.name === 'product_id');
  if (stocks.length !== 1 || nativeStock.length !== 1 || nativeStock[0].attrs.content !== 'На складе'
    || carts.length !== 1 || !/^В корзину$/iu.test(nodeText(carts[0], html)) || carts[0].attrs['aria-disabled'] === 'true'
    || quantities.length !== 1 || quantities[0].attrs.id !== 'input-quantity' || quantities[0].attrs.value !== '1'
    || quantities[0].attrs.min && quantities[0].attrs.min !== '1' || quantities[0].attrs.step && quantities[0].attrs.step !== '1'
    || ids.length !== 1 || ids[0].attrs.type !== 'hidden' || ids[0].attrs.value !== '1213') return null;
  const primaryText = nodeText(root, html), quote = nodeText(prices[0], html);
  if (primaryText.length > 24000 || /нет\s+в\s+наличии|под\s+заказ|уточн(?:ите|ить|яйте)\s+(?:цен|налич)|цен[ауы]\s+по\s+запросу|минимальн[\p{L}]*\s+(?:сумм|заказ|парт)|по\s+(?:карте|купону)|с\s+(?:картой|промокодом)|промокод|для\s+(?:участников|юридических)|только\s+для\s+|оптов[\p{L}]*\s+цен|заказ\s+от\s+\d|при\s+(?:покупке|заказе)|без\s+НДС|НДС\s+не\s+(?:включ|уч)/iu.test(primaryText)
    || /уцен[её]н|б\s*\/\s*у|витринн[\p{L}]*\s+образец|восстановлен|бывш[\p{L}]*\s+в\s+употреблении/iu.test(primaryText)
    || within(node => forbidden.includes(node.attrs.itemprop)).length
    || within(node => node.attrs.itemprop === 'valueAddedTaxIncluded').some(node => /^(?:false|0)$/iu.test(node.attrs.content || nodeText(node, html)))
    || within(node => node.attrs.itemprop === 'itemCondition').some(node => !schema(node.attrs.content || node.attrs.href || nodeText(node, html), 'NewCondition'))
    || !normalize(page.groundText).includes(quote) || !normalize(page.groundText).includes(proof)) return null;
  const documents = nodes.filter(node => node.tag === 'title' && closest(node, parent => parent.tag === 'head'));
  if (documents.length !== 1 || !nodeText(documents[0], html).startsWith(title + ' - купить не дорого оптом и в розницу, с доставкой по Москве и Московской области')) return null;
  return { title: identity, price: money(offer.price), unit: 'шт.', url: url.href, supplier: 'vashsnabstroy.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: null, taxStatus: 'not-stated', retailPrice: true, condition: 'new', priceKind: 'exact', verified: true,
    region: 'Московская область', evidenceQuote: quote, evidenceAttributes: { sourceTitle: title, nativeSku: '1213', canonicalUrl: url.href,
      primaryDescription: proof, species: 'береза', diameterMm: '25', lengthMm: '1200', physicalItemCount: '1',
      priceSource: 'primary-jsonld-and-visible-one-piece-price', sourceItemCondition: offer.itemCondition || product.itemCondition || null,
      conditionBasis: 'primary-new-retail-timber-catalog' } };
}

module.exports = { extractNagelOffer };
