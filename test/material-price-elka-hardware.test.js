const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { normalizeUnit } = require('../src/utils/materialPricePolicy');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

// Reduced from the public 2026-12-07 page: the catalog needs row 1372 (50×180),
// while the initially selected 1369 row and its headline price are for 50×105.
const url = 'https://elka-palka.ru/opora-brusa';
const title = 'Опора бруса раскрытая OBR R';
function fixture({ material = 'Сталь', coating = 'Оцинкованная', region = 'Москва', aggregate = {}, htmlChange = html => html } = {}) {
  const rows = [
    { id: '1369', width: '50 мм', label: '105 мм', price: '261', cash: '225' },
    { id: '1372', width: '50 мм', label: '180 мм', price: '336,40', cash: '290' },
  ];
  const product = { '@type': 'Product', name: title, url,
    offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB', lowPrice: '225.00', highPrice: '290.00',
      availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition', ...aggregate } };
  const html = htmlChange(`<html><body><p>Адрес: ${region}</p><h1>${title}</h1>
    <div id="product-variants"><form class="variants" action="/cart" data-name="${title}">
      ${rows.map((row, index) => `<label><input type="radio" name="variant" value="${row.id}" ${index ? '' : 'checked'} data-name="${row.label}"><span>${row.label}</span></label>`).join('')}
      <div class="price-block"><span class="product-price price">225 руб Акция</span>
        <span class="product-price-gray payment_price">261 руб (Цена с НДС)</span></div>
      <input type="text" name="amount" value="1" readonly>
      </form><script>var variants = {${rows.map(row => `'${row.id}': {'color':'','images_ids':[],'height':'${row.width}','name':'${row.label}','pos':'${row.id}','price':'${row.cash}','compare_price':'0,00','payment_price':'${row.price}','currency':'руб'}`).join(',')}};</script>
    </div><div class="table-product"><div class="table u-full-width">
      <div class="thead"><div class="tr"><div class="td">Вариант товара</div><div class="td"></div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div></div></div>
      <div class="tbody">${rows.map(row => `<form class="tr variants" action="/cart" data-name="${title}">
        <div class="td">${row.width}</div><div class="td"><label><input type="radio" name="variant" value="${row.id}" checked data-name="${row.label}">${row.label}</label></div>
        <div class="td">шт</div><div class="td"><span class="product-price-gray hide-on-mobile">${row.price}</span></div><div class="td"><span class="bold">${row.cash}</span></div>
        <div class="td action"><input type="text" name="amount" value="1" readonly><a href="#">в корзину</a></div></form>`).join('')}</div>
    </div></div><div id="tab2"><table class="basic-table"><tr><th>Материал</th><td>${material}</td></tr><tr><th>Покрытие</th><td>${coating}</td></tr></table></div>
    <script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`);
  const groundText = stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product);
  return { html, groundText, url, title, products: [product],
    entry: { type: 'material', title: 'Опора бруса открытая (опора раскрытая) 50х180, стальная оцинкованная' }, unit: { value: 'шт.' } };
}

test('Elka support binds both variant dimensions and selects 50×180 at its ordinary VAT price', () => {
  const page = fixture();
  const offer = extractSupplierOffer(page);
  assert(offer, 'the support row matching 50×180 must be extracted');
  assert.equal(offer.price, '336.40');
  assert.equal(normalizeUnit(offer.unit), 'шт');
  assert.equal(offer.inStock, true); assert.equal(offer.vatIncluded, true);
  assert.equal(offer.condition, 'new'); assert.equal(offer.verified, true);
  assert(offer.title.includes('50х180'));
  assert(page.groundText.includes(offer.evidenceQuote));
});

test('Elka hardware requires its own material/coating features and exact requested type and axes', () => {
  for (const options of [{ material: 'Алюминий' }, { coating: 'Окрашенная' }, { region: 'Санкт-Петербург' },
    { aggregate: { availability: 'https://schema.org/OutOfStock' } },
    { htmlChange: html => html.replace('(Цена с НДС)', '(Цена без НДС)') },
    { htmlChange: html => html.replace('id="tab2"', 'id="unrelated-product"') }]) {
    assert.equal(extractSupplierOffer(fixture(options)), null, JSON.stringify(options));
  }
  const page = fixture();
  for (const title of [page.entry.title.replace('50х180', '180х50'), page.entry.title.replace('50х180', '50х160'),
    page.entry.title.replace('открытая (опора раскрытая)', 'закрытая')]) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title } }), null, title);
  }
});

test('Elka hardware refuses a mismatched dimension cell, price literal or non-piece unit', () => {
  const page = fixture();
  for (const [before, after] of [
    ['<div class="td">50 мм</div><div class="td"><label>', '<div class="td">100 мм</div><div class="td"><label>'],
    ["'payment_price':'336,40'", "'payment_price':'290'"],
    ['<span class="product-price-gray hide-on-mobile">336,40</span>', '<span class="product-price-gray hide-on-mobile">290</span>'],
    ['<div class="td">шт</div>', '<div class="td">упаковка</div>'],
  ]) {
    assert(page.html.includes(before), before);
    assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  }
  assert.equal(extractSupplierOffer({ ...page, groundText: 'Опора бруса 336,40 руб с НДС Москва' }), null);
});
