const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer, createSupplierPolicyCache } = require('../src/services/materialPriceSupplierAdapters');
const { convertMaterialPriceOffer } = require('../src/utils/materialPriceConversion');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

const emwoodyUrl = 'https://emwoody.ru/shop/izolyaczionnye-materialy/paro-gidroizolyacziya/izospan-b-35-m2/';
const rvulUrl = 'https://shop.rvul.ru/lajt-batts-skandik-800-600-100/';
const policies = {
  emwoody: { url: 'https://emwoody.ru/public-oferta/', quote: 'Цена товара указывается в рублях и включает в себя налог на добавленную стоимость.', vatIncluded: true },
  rvul: { url: 'https://shop.rvul.ru/business/', quote: 'Да, на сайте все цены указаны с учетом НДС.', vatIncluded: true },
};
function page(html, product, values) {
  const groundText = stripPriceHtml(html).replace(/&#8381;/gu, '₽').replace(/&nbsp;/gu, ' ').replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product);
  return { html, title: product.name, products: [product], groundText, ...values };
}
function emwoody() {
  const title = 'Изоспан B 35 м2 — пароизоляционная пленка';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', url: emwoodyUrl, price: '980', priceCurrency: 'RUB',
    itemCondition: 'https://schema.org/NewCondition', availability: 'https://schema.org/InStock' } };
  const html = `<h1>${title}</h1><p class="price"><del>1274 ₽</del><ins aria-hidden="true">980 ₽</ins></p><p class="stock in-stock">В наличии</p><form class="cart" action="${emwoodyUrl}"><input name="quantity" value="1" min="1" step="1"><button class="single_add_to_cart_button" name="add-to-cart" value="10430">Купить</button></form>
    <table class="woocommerce-product-attributes"><tr><th>Площадь рулона, м2</th><td>35</td></tr></table><p>Доставка по Москве и МО.</p>`;
  return page(html, product, { url: emwoodyUrl, entry: { title: 'Пароизоляция Изоспан B' }, unit: { value: 'м²' }, supplierPolicy: policies.emwoody });
}
function rvul() {
  const title = 'Утеплитель ЛАЙТ БАТТС СКАНДИК 800x600x100 Р-ВУЛ';
  const product = { '@type': 'Product', name: title, brand: { name: 'РОКВУЛ' }, offers: { '@type': 'Offer', url: rvulUrl,
    price: '1380', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
    shippingDetails: { shippingDestination: { addressRegion: ['Московская область'] } } } };
  const html = `<h1>${title}</h1><div class="product-order"><div class="product-order__price">1&nbsp;380 &#8381;</div>
    <div class="product-order__availability" data-amount-color="green">много</div>
    <div data-code="RW_NUMBER_COUNT_S_IN_B" data-one-piece-val="2.88"></div>
    <button class="js-add-to-cart" data-product-name="${title}" data-product-price="1380">Купить</button><p>Московская область</p></div>
    <section id="description">В упаковке 6 плит общей площадью 2,88 м&sup2;.</section>`;
  return page(html, product, { url: rvulUrl, entry: { title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м' }, unit: { value: 'шт.' }, supplierPolicy: policies.rvul });
}

test('Emwoody binds published current roll price to primary SKU, roll area, cart, stock and fetched VAT policy', () => {
  const source = emwoody(), offer = extractSupplierOffer(source);
  assert.equal(offer.price, '980'); assert.equal(offer.unit, 'рулон'); assert.equal(offer.evidenceAttributes.areaPerRollM2, '35');
  const converted = convertMaterialPriceOffer(offer, source.entry, source.unit);
  assert.equal(converted.price, '28.00'); assert.equal(converted.conversion.quantityPerSourceUnit, '35');
  assert.equal(converted.conversion.formula, '980 / 35 = 28.00');
});

test('foreign VAT policy, explicitly excluded VAT and contradictory unit/cart/price/stock reject Emwoody offers', () => {
  for (const change of [
    p => { p.supplierPolicy = { ...p.supplierPolicy, url: 'https://evil.example/public-oferta/' }; },
    p => { p.products[0].offers.valueAddedTaxIncluded = false; }, p => { p.products[0].offers.priceSpecification = { valueAddedTaxIncluded: false }; },
    p => { p.products[0].priceSpecification = { valueAddedTaxIncluded: false }; },
    p => { p.products[0].priceSpecification = [{ valueAddedTaxIncluded: false }]; },
    p => { p.products[0].offers.priceSpecification = [{ minPrice: '980' }]; },
    p => { p.products[0].priceSpecification = [{ eligibleQuantity: { minValue: '10' } }]; },
    p => { p.html = p.html.replace('<td>35</td>', '<td>70</td>'); }, p => { p.html = p.html.replace('min="1"', 'min="10"'); },
    p => { p.html = p.html.replace('980 ₽</ins>', '900 ₽</ins>'); }, p => { p.html = p.html.replace('stock in-stock', 'stock out-of-stock'); },
    p => { p.html = p.html.replace('name="add-to-cart"', 'disabled name="add-to-cart"'); },
    p => { p.products[0].offers.itemCondition = 'https://schema.org/UsedCondition'; },
  ]) { const input = emwoody(); change(input); assert.equal(extractSupplierOffer(input), null); }
});

test('a proven exact retail SKU can retain unknown VAT without inventing an inclusive tax flag', () => {
  for (const fixture of [emwoody, rvul]) {
    const input = fixture(); delete input.supplierPolicy;
    const offer = extractSupplierOffer(input);
    assert(offer); assert.equal(offer.vatIncluded, null); assert.equal(offer.taxStatus, 'not-stated'); assert.equal(offer.retailPrice, true);
    assert.equal(offer.verified, true); assert.equal(offer.inStock, true);
    const converted = convertMaterialPriceOffer(offer, input.entry, input.unit);
    assert(converted); assert.equal(converted.vatIncluded, null);
    input.products[0].offers.priceSpecification = [{ valueAddedTaxIncluded: false }];
    assert.equal(extractSupplierOffer(input), null, 'an explicitly excluded tax rate cannot become unknown');
  }
});

test('official RVUL primary brand, cart price, regional stock and literal six-plate package support one physical plate', () => {
  const input = rvul(), offer = extractSupplierOffer(input);
  assert.equal(offer.price, '1380'); assert.equal(offer.unit, 'упак');
  assert.equal(offer.evidenceAttributes.sourceBrand, 'РОКВУЛ'); assert.equal(offer.evidenceAttributes.piecesPerPackage, '6');
  assert.equal(convertMaterialPriceOffer(offer, input.entry, input.unit).price, '230.00');
});

test('RVUL cannot borrow package facts or brand from other products and cannot accept a conflicting price or excluded VAT', () => {
  for (const change of [
    p => { p.products[0].brand.name = 'Other'; }, p => { p.html = p.html.replace('id="description"', 'id="related"'); },
    p => { p.html = p.html.replace('data-product-price="1380"', 'data-product-price="1200"'); },
    p => { p.html = p.html.replace('data-one-piece-val="2.88"', 'data-one-piece-val="5.76"'); },
    p => { p.products[0].offers.priceSpecification = { valueAddedTaxIncluded: false }; },
    p => { p.products[0].offers.availability = 'https://schema.org/OutOfStock'; },
  ]) { const input = rvul(); change(input); assert.equal(extractSupplierOffer(input), null); }
});

test('official VAT policy GET is same-host, bounded and cached independently of product prices', async () => {
  const cache = createSupplierPolicyCache(), calls = [];
  const fetch = async url => { calls.push(url); return { url, html: `<p>4.4. ${policies.emwoody.quote}</p>` }; };
  assert.equal(cache.supports('https://unknown.example/product'), false);
  assert.equal(await cache.get('https://unknown.example/product', { fetch }), undefined);
  assert.equal(await cache.get('https://user@emwoody.ru/product', { fetch }), undefined);
  const first = await cache.get(emwoodyUrl, { fetch });
  assert.deepEqual(first, policies.emwoody); assert.equal(Object.isFrozen(first), true);
  assert.equal(await cache.get('https://emwoody.ru/shop/other/item/', { fetch }), first);
  assert.deepEqual(calls, ['https://emwoody.ru/public-oferta/']);
});

test('VAT policy changes, negative/missing statements and oversized/foreign responses are rejected', async () => {
  for (const response of [
    { html: '<p>Цены указаны без НДС.</p>' }, { html: '<script>Да, на сайте все цены указаны с учетом НДС.</script>' },
    { url: 'https://other.example/business/', html: policies.rvul.quote }, { html: 'x'.repeat(1024 * 1024 + 1) },
  ]) await assert.rejects(createSupplierPolicyCache().get(rvulUrl, { fetch: async () => response }));
});
