const { titleMatches, materialMatchTitle, normalizeUnit, decimal } = require('../utils/materialPricePolicy');

const PRODUCT_PATH = '/product/senezh-antiseptik-10-kg/';
const FAMILY_PATH = '/strojtelnye-materialy/senezh-zaschita-drevesiny/senezh-antiseptik-konservirujuschij-trudnovymyvaemyj-v-tjazhelyh-uslovijah-ekspluatatsii/';

// This shop's primary microdata has a malformed price ("1396.00.00"). Never
// repair or use it as a quote: independently bind the visible current price to
// the shop's literal one-item cart arguments. No JavaScript is evaluated.
function extractSenezhOffer(page, helpers) {
  const { markupNodes, nodeText, visible, inside, closest, normalize, key, money } = helpers;
  let url;
  try { url = new URL(page.url); } catch { return null; }
  if (!['www.tovar-stroy.ru', 'tovar-stroy.ru'].includes(url.hostname) || url.pathname !== PRODUCT_PATH || url.search
    || !page.unit || !['шт', 'уп'].includes(normalizeUnit(page.unit.value))) return null;
  const nodes = markupNodes(page.html);
  if (!nodes) return null;
  const classes = (node, ...names) => names.every(name => (node.attrs.class || '').split(/\s+/u).includes(name));
  const roots = nodes.filter(node => /^https?:\/\/schema\.org\/Product$/u.test(node.attrs.itemtype || '')
    && classes(node, 'product-item', 'product-full') && node.end && visible(node));
  const headings = nodes.filter(node => node.tag === 'h1' && visible(node));
  if (roots.length !== 1 || headings.length !== 1) return null;
  const root = roots[0], title = nodeText(headings[0], page.html);
  if (!/^Сенеж\s+Антисептик\s+10\s+кг$/iu.test(title) || key(page.title) !== key(title)
    || !titleMatches(materialMatchTitle(page.entry), title)) return null;
  const within = predicate => nodes.filter(node => inside(node, root) && predicate(node));
  const forbidden = new Set(['lowPrice', 'highPrice', 'minPrice', 'maxPrice', 'eligibleQuantity', 'minimumOrderQuantity', 'referenceQuantity',
    'eligibleTransactionVolume', 'validForMemberTier', 'eligibleCustomerType', 'coupon', 'couponCode', 'discountCode', 'promoCode', 'priceComponent']);
  if (within(node => forbidden.has(node.attrs.itemprop)).length) return null;
  const rootText = nodeText(root, page.html);
  if (rootText.length > 30000 || /без\s+НДС|НДС\s+не\s+(?:включ|уч)|минимальн[\p{L}]*\s+(?:сумм|заказ|парт)|заказ\s+от\s+\d|только\s+для\s+|по\s+(?:карте|купону)|с\s+(?:картой|промокодом)/iu.test(rootText)) return null;
  if (/уцен[её]н|б\s*\/\s*у|витринн[\p{L}]*\s+образец|восстановлен|бывш[\p{L}]*\s+в\s+употреблении|уточн(?:ите|ить|яйте)\s+цен|цен[ауы]\s+по\s+запросу/iu.test(rootText)) return null;
  // A parallel structured representation cannot override an explicit tax,
  // condition or quantity restriction attached to this same primary SKU.
  const structuredFacts = [];
  for (const product of (page.products || []).filter(candidate => key(candidate.name) === key(title))) {
    const offers = Array.isArray(product.offers) ? product.offers : [product.offers].filter(Boolean);
    const facts = [product, ...offers];
    const specifications = facts.flatMap(value => Array.isArray(value.priceSpecification) ? value.priceSpecification : [value.priceSpecification].filter(Boolean));
    structuredFacts.push(...facts, ...specifications);
    if ([...facts, ...specifications].some(value => value.valueAddedTaxIncluded === false
      || value.itemCondition && !/^https?:\/\/schema\.org\/NewCondition$/u.test(value.itemCondition)
      || value.availability && !/^https?:\/\/schema\.org\/InStock$/u.test(value.availability)
      || value.priceCurrency && value.priceCurrency !== 'RUB'
      || [...forbidden].some(prop => value[prop] !== undefined))) return null;
  }
  const names = within(node => node.attrs.itemprop === 'name');
  if (names.length !== 1 || key(names[0].attrs.content || nodeText(names[0], page.html)) !== key(title)) return null;
  const offers = within(node => node.attrs.itemprop === 'offers' && /^https?:\/\/schema\.org\/Offer$/u.test(node.attrs.itemtype || '')
    && classes(node, 'bying_blok') && node.end && visible(node));
  if (offers.length !== 1) return null;
  const offer = offers[0], facts = prop => nodes.filter(node => inside(node, offer) && node.attrs.itemprop === prop);
  const one = (prop, attr) => { const matches = facts(prop); return matches.length === 1 ? matches[0].attrs[attr] : null; };
  if (one('priceCurrency', 'content') !== 'RUB' || !/^https?:\/\/schema\.org\/InStock$/u.test(one('availability', 'href') || '')
    || one('url', 'href') !== page.url) return null;
  const flags = within(node => node.attrs.itemprop === 'valueAddedTaxIncluded');
  if (flags.some(node => /^(?:false|0)$/iu.test(node.attrs.content || nodeText(node, page.html)))) return null;
  if (within(node => node.attrs.itemprop === 'itemCondition').some(node => !/^https?:\/\/schema\.org\/NewCondition$/u.test(node.attrs.href || node.attrs.content || ''))) return null;
  const withinOffer = predicate => nodes.filter(node => inside(node, offer) && predicate(node));
  const prices = withinOffer(node => node.tag === 'span' && /^tovar_form_price\d+$/u.test(node.attrs.id || '') && visible(node));
  const buttons = withinOffer(node => node.tag === 'button' && classes(node, 'button-buy') && visible(node));
  const units = withinOffer(node => classes(node, 'amount__count') && visible(node));
  const stock = withinOffer(node => classes(node, 'nalichie_status', 'nalichie-yes') && visible(node));
  if (prices.length !== 1 || buttons.length !== 1 || units.length !== 1 || stock.length !== 1
    || !/^В наличии$/iu.test(nodeText(stock[0], page.html)) || !/^шт\.$/iu.test(nodeText(units[0], page.html))) return null;
  const price = money(nodeText(prices[0], page.html));
  const cart = (buttons[0].attrs.onclick || '').match(/^add_item_to_basket\('(\d+)',\s*'([^'\\]*)',\s*'(\d+(?:\.\d{1,2})?)',\s*'tovar_form',\s*'шт\.'\);$/u);
  if (!price || !cart || key(cart[2]) !== key(title) || money(cart[3]) !== price || prices[0].attrs.id !== 'tovar_form_price' + cart[1]
    || buttons[0].attrs.disabled !== undefined || buttons[0].attrs['aria-disabled'] === 'true') return null;
  if (structuredFacts.some(value => money(value.price) && decimal(money(value.price)) !== decimal(price))) return null;
  const quantities = withinOffer(node => node.tag === 'input' && node.attrs.name === 'colvo' + cart[1] && visible(node));
  if (quantities.length !== 1 || quantities[0].attrs.value !== '1' || quantities[0].attrs.disabled !== undefined
    || quantities[0].attrs.min && quantities[0].attrs.min !== '1' || quantities[0].attrs.step && quantities[0].attrs.step !== '1') return null;
  const schemaPrice = one('price', 'content');
  if (!schemaPrice || money(schemaPrice) !== price && schemaPrice !== cart[3] + '.00') return null;
  const families = nodes.filter(node => node.tag === 'a' && node.attrs.href === url.origin + FAMILY_PATH
    && closest(node, parent => classes(parent, 'bread-crumbs')) && visible(node));
  if (families.length !== 1 || !/^Сенеж Антисептик \(консервирующий трудновымываемый в тяжелых условиях эксплуатации\)$/iu.test(nodeText(families[0], page.html))) return null;
  const documentTitles = nodes.filter(node => node.tag === 'title' && closest(node, parent => parent.tag === 'head'));
  if (documentTitles.length !== 1 || !nodeText(documentTitles[0], page.html).startsWith(title + ' купить в Москве,')) return null;
  const quote = nodeText(offer, page.html);
  if (quote.length < 8 || quote.length > 2000 || !normalize(page.groundText).includes(quote)
    || /(?:без\s+НДС|НДС\s+не\s+(?:включ|уч)|нет\s+в\s+наличии|от\s+\d|опт(?:ом|овый)?|при\s+покупке|по\s+карте|уцен|б\s*\/\s*у|восстановлен)/iu.test(quote)) return null;
  const nativeVat = flags.some(node => /^(?:true|1)$/iu.test(node.attrs.content || nodeText(node, page.html)));
  return { title, price, unit: 'шт.', url: page.url, supplier: 'tovar-stroy.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: nativeVat ? true : null, taxStatus: nativeVat ? 'included' : 'not-stated', retailPrice: true,
    condition: 'new', priceKind: 'exact', verified: true, region: 'Москва', evidenceQuote: quote,
    evidenceAttributes: { sourceTitle: title, sourceSku: cart[1], packageMassKg: '10', physicalItemCount: '1',
      familyUrl: families[0].attrs.href, familyName: nodeText(families[0], page.html), priceSource: 'primary-visible-price-and-literal-cart',
      publishedSchemaPrice: schemaPrice, conditionBasis: 'primary-new-building-materials-catalog' } };
}

module.exports = { extractSenezhOffer };
