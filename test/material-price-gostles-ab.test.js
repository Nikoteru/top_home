const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

function fixture({ visibleGrade = 'AB', skuGrade = 'AB' } = {}) {
  const title = 'Имитация бруса из сосны 18х190х6000 мм сорт АB';
  const url = 'https://gostles.ru/product/imitatsiya-brusa-iz-sosny-18-190-6000-mm-sort-ab/';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', url, price: '730', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const sku = { id: '726', product_id: '719', available: '1', status: '1', currency: 'RUB', count: null,
    order_count_min: '1', order_count_step: '1', features: { f_sort: skuGrade, vysota: '18 мм', shirina: '190 мм', length: '6000 мм' } };
  const html = `<p>Москва</p><div id="js-product-page"><h1>${title}</h1><div class="product__top-features"><table><tr><td>Сорт</td><td>${visibleGrade}</td></tr><tr><td>Высота</td><td>18 мм</td></tr><tr><td>Ширина</td><td>190 мм</td></tr><tr><td>Длина</td><td>6000 мм</td></tr></table></div>
    <div class="product__grid-action"><form id="cart-form" data-name="${title}"><div class="sku-726-stock">В наличии</div><div class="product__price"><span class="price">730 ₽/<span class="unit">м2</span></span><s class="compare-at-price">800 ₽/<span class="unit">м2</span></s></div><input name="sku_id" value="726"><input name="product_id" value="719"><input name="quantity" value="1" min="1" step="1"></form>
    <div id="complex-plugin-table"><div class="product-price-title">Цена с НДС 890,60 ₽</div><script>var complexPrices = {"726":{"1":{"value":890.6,"value_format":"890,60 руб."}}};var currencyInfo = {"code":"RUB"};</script></div></div></div><script>new Product('#cart-form', {skus: ${JSON.stringify({ 726: sku })}, unit: "м2"})</script><script type="application/ld+json">${JSON.stringify(product)}</script>`;
  return { html, title, url, products: [product], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product),
    entry: { title: 'Имитация бруса АБ', priceTracking: { enabled: true, allowAnyDimensions: true, sourceUrls: [url] } }, unit: { value: 'м²' } };
}

test('a proven AB profile uses its published square-metre price without inventing first grade', async () => {
  const input = fixture(), offer = extractSupplierOffer(input);
  assert(offer); assert.equal(offer.price, '890.60'); assert.equal(offer.unit, 'м²');
  assert.equal(offer.title, input.title); assert(!offer.title.includes('1 сорт'));
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: input.html }), extract: async () => assert.fail('native profile facts must not require AI') });
  const found = await sources.findOffers(input.entry, input.unit, { sourceDomains: [] });
  assert.equal(found.offers[0].price, '890.60'); assert.equal(found.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('contradictory AB/A grade, unit, geometry, stock and VAT cannot be accepted as an AB profile', () => {
  assert.equal(extractSupplierOffer(fixture({ visibleGrade: 'A' })), null);
  assert.equal(extractSupplierOffer(fixture({ skuGrade: 'A' })), null);
  const input = fixture();
  for (const [before, after] of [
    ['"f_sort":"AB"', '"f_sort":"C"'], ['unit: "м2"', 'unit: "упаковка"'],
    ['<td>190 мм</td>', '<td>140 мм</td>'], ['Цена с НДС', 'Цена без НДС'],
  ]) assert.equal(extractSupplierOffer({ ...input, html: input.html.replace(before, after) }), null);
  input.products[0].offers.availability = 'https://schema.org/OutOfStock';
  assert.equal(extractSupplierOffer(input), null);
});
