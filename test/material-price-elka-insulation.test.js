const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

// Reduced from the ordinary public page fetched on 2026-12-07. The initially
// selected 50 mm pack is NOT the catalog's 100 mm / six-slab product.
const url = 'https://elka-palka.ru/rockwool-lajt-batts-skandik';
const title = 'ROCKWOOL лайт баттс скандик';
function fixture({ region = 'Москва', aggregate = {}, rows: changes = {}, htmlChange = value => value } = {}) {
  const rows = [
    { id: '2612', label: '50х800х600 * 12 шт (5,76 м2) (0,288 м3)', unit: 'упаковка', price: '1 554,40', cash: '1 340', ...changes['2612'] },
    { id: '2613', label: '100х800х600 * 6 шт (2,88 м2) (0,288 м3)', unit: 'упаковка', price: '1 554,40', cash: '1 340', ...changes['2613'] },
  ];
  const product = { '@type': 'Product', name: title, url,
    offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB', lowPrice: '1340.00', highPrice: '1340.00', offerCount: '2',
      availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition', ...aggregate } };
  const html = htmlChange(`<html><body><p>Адрес: ${region}</p><h1>${title}</h1>
    <div id="product-variants"><form class="variants" action="/cart" data-name="${title}">
      ${rows.map((row, index) => `<label><input type="radio" name="variant" value="${row.id}" ${index ? '' : 'checked'} data-name="${row.label}"><span>${row.label}</span></label>`).join('')}
      <div class="price-block"><span class="product-price price">1 340 руб Акция</span>
        <span class="product-price-gray payment_price">${rows[0].price} руб (Цена с НДС)</span></div>
      <input type="text" name="amount" value="1" readonly>
      </form><script>var variants = {${rows.map(row => `'${row.id}': {'color':'','images_ids':[],'height':'','name':'${row.label}','pos':'${row.id}','price':'${row.cash}','compare_price':'0,00','payment_price':'${row.price}','currency':'руб'}`).join(',')}};</script>
    </div><div class="table-product"><div class="table u-full-width">
      <div class="thead"><div class="tr"><div class="td">Вариант товара</div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div></div></div>
      <div class="tbody">${rows.map(row => `<form class="tr variants" action="/cart" data-name="${title}">
        <div class="td"><label><input type="radio" name="variant" value="${row.id}" checked data-name="${row.label}">${row.label}</label></div>
        <div class="td">${row.unit}</div><div class="td"><span class="product-price-gray hide-on-mobile">${row.price}</span></div><div class="td"><span class="bold">${row.cash}</span></div>
        <div class="td action"><input type="text" name="amount" value="1" readonly><a href="#">в корзину</a></div></form>`).join('')}</div>
    </div></div><script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`);
  const groundText = stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product);
  return { html, groundText, url, title, products: [product],
    entry: { type: 'material', title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м' }, unit: { value: 'шт.' } };
}

test('Elka insulation selects the six-slab SKU and its ordinary VAT price rather than the selected twelve-slab variant', () => {
  const page = fixture(), before = structuredClone(page);
  const offer = extractSupplierOffer(page);
  assert(offer, 'the exact nonselected 100 mm pack must be extracted');
  assert.equal(offer.price, '1554.40');
  assert.equal(offer.unit, 'упаковка', 'return the published pack unit and price for the central piece conversion');
  assert.equal(offer.inStock, true); assert.equal(offer.vatIncluded, true);
  assert.equal(offer.condition, 'new'); assert.equal(offer.verified, true);
  assert(offer.title.includes('100х800х600'));
  assert(offer.title.includes('6 шт')); assert(offer.title.includes('2,88'));
  assert(page.groundText.includes(offer.evidenceQuote));
  assert.deepEqual(page, before, 'extraction does not relabel the catalog or mutate supplier facts');
});

test('Elka insulation refuses mismatched thickness, packing, region, stock and tax evidence', () => {
  for (const rows of [
    { '2613': { label: '100х800х600 * 6 шт (5,76 м2) (0,288 м3)' } },
    { '2613': { label: '150х800х600 * 6 шт (2,88 м2) (0,288 м3)' } },
    { '2613': { unit: 'м³' } },
  ]) assert.equal(extractSupplierOffer(fixture({ rows })), null, JSON.stringify(rows));
  assert.equal(extractSupplierOffer(fixture({ aggregate: { availability: 'https://schema.org/OutOfStock' } })), null);
  assert.equal(extractSupplierOffer(fixture({ region: 'Санкт-Петербург' })), null);
  assert.equal(extractSupplierOffer(fixture({ htmlChange: html => html.replace('(Цена с НДС)', '(Цена без НДС)') })), null);
  const page = fixture();
  assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title: page.entry.title.replace('Скандик', 'Оптима') } }), null);
  assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title: page.entry.title.replace('2,88', '5,76') } }), null);
});

test('literal, displayed and source-variant values must agree before extracting an insulation pack', () => {
  const page = fixture();
  for (const [before, after] of [
    ["'payment_price':'1 554,40'", "'payment_price':'1 340'"],
    ['<span class="product-price-gray hide-on-mobile">1 554,40</span>', '<span class="product-price-gray hide-on-mobile">1 340</span>'],
    ['name="amount" value="1" readonly', 'name="amount" value="6" readonly'],
    ["'2613': {'color':'','images_ids':[],'height':'','name':'100х800х600 * 6 шт", "'2613': {'color':'','images_ids':[],'height':'','name':'100х800х600 * 12 шт"],
  ]) {
    assert(page.html.includes(before), before);
    assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  }
  assert.equal(extractSupplierOffer({ ...page, groundText: 'Роквул 1 554,40 руб за упаковку' }), null);
});
