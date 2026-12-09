const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');
const { selectMaterialPrice } = require('../src/utils/materialPricePolicy');

const title = 'Обрезной брус 150 х 200 мм 1 сорт ГОСТ';
const url = 'https://elka-palka.ru/obreznoj-brus-150-200-1-sort';
function fixture({ cubePrice = '22 040', piecePrice = '4 408', region = 'Москва', product = {}, aggregate = {} } = {}) {
  const rows = [
    { id: '166', label: '1 куб.м (5 шт)', unit: 'куб.м', price: cubePrice, cash: '19 000' },
    { id: '165', label: '1 шт', unit: 'шт', price: piecePrice, cash: '3 800' },
  ];
  const metadata = { '@type': 'Product', name: title, offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB',
    lowPrice: '3800.00', highPrice: '19000.00', availability: 'https://schema.org/InStock',
    itemCondition: 'https://schema.org/NewCondition', ...aggregate }, ...product };
  const html = `<html><body><p>Адрес: ${region}</p><h1>${title}</h1>
    <div id="product-variants"><form class="variants" action="/cart" data-name="${title}">
      ${rows.map((row, index) => `<label><input type="radio" name="variant" value="${row.id}" ${index ? '' : 'checked'} data-name="${row.label}"><span>${row.label}</span></label>`).join('')}
      <div class="price-block"><span class="price">19 000 руб Акция</span>
        <span class="product-price-gray payment_price">${cubePrice} руб (Цена с НДС)</span></div>
      </form><script>var variants = {${rows.map((row) => `'${row.id}': {'color':'','images_ids':[],'height':'','name':'${row.label}','price':'${row.cash}','payment_price':'${row.price}','currency':'руб'}`).join(',')}};</script>
    </div><div class="table-product"><div class="table u-full-width">
      <div class="thead"><div class="tr"><div class="td">Вариант товара</div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div></div></div>
      <div class="tbody">${rows.map((row) => `<form class="tr variants" action="/cart" data-name="${title}">
        <div class="td"><label><input type="radio" name="variant" value="${row.id}" data-name="${row.label}">${row.label}</label></div>
        <div class="td">${row.unit}</div><div class="td"><span class="product-price-gray hide-on-mobile">${row.price}</span></div><div class="td"><span class="bold">${row.cash}</span></div>
        <div class="td action"><input type="text" name="amount" value="1" readonly><a href="#">в корзину</a></div></form>`).join('')}</div>
    </div></div><script type="application/ld+json">${JSON.stringify(metadata)}</script></body></html>`;
  const plain = `Адрес: ${region} ${title} 1 куб.м (5 шт) 1 шт 19 000 руб Акция ${cubePrice} руб (Цена с НДС) Вариант товара Ед.изм. Цена Цена по акции * Кол-во `
    + rows.map((row) => `${row.label} ${row.unit} ${row.price} ${row.cash} в корзину`).join(' ');
  return { html, url, title, products: [metadata], groundText: plain + ' ' + JSON.stringify(metadata), entry: { type: 'material', title }, unit: { value: 'м³' } };
}

test('Elka selects the exact unit standard VAT price and never AggregateOffer.lowPrice or cash promotion', () => {
  const page = fixture();
  const original = structuredClone(page);
  const cube = extractSupplierOffer(page);
  assert.equal(cube?.price, '22040');
  assert.equal(cube?.unit, 'м³');
  assert.equal(cube?.currency, 'RUB');
  assert.equal(cube?.supplier, 'elka-palka.ru');
  assert.equal(cube?.region, 'Москва');
  assert.equal(cube?.verified, true);
  assert.equal(cube?.vatIncluded, true);
  assert.equal(cube?.inStock, true);
  assert.equal(cube?.condition, 'new');
  assert.equal(cube?.priceKind, 'exact');
  assert.equal(cube?.match, true);
  assert.ok(page.groundText.includes(cube.evidenceQuote));
  assert.ok(cube.evidenceQuote.includes('(Цена с НДС)'));
  assert.ok(cube.evidenceQuote.includes(title));
  const piece = extractSupplierOffer({ ...page, unit: { value: 'шт.' } });
  assert.equal(piece?.price, '4408');
  assert.ok(page.groundText.includes(piece.evidenceQuote));
  assert.deepEqual(page, original, 'extraction does not rewrite inputs or aggregate metadata');
});

test('price decimals retain their digits without floating-point rounding or quantity conversion', () => {
  const page = fixture({ cubePrice: '22 040,123456789012345678', piecePrice: '4 408,012345678901234567', aggregate: { lowPrice: '0.01', highPrice: '9999999999' } });
  assert.equal(extractSupplierOffer(page)?.price, '22040.123456789012345678');
  assert.equal(extractSupplierOffer({ ...page, unit: { value: 'шт' } })?.price, '4408.012345678901234567');
  for (const value of ['м²', 'мп']) assert.equal(extractSupplierOffer({ ...page, unit: { value } })?.unit, 'шт', 'Adapter retains actual piece unit for central conversion');
  for (const value of ['уп', '5 шт']) assert.equal(extractSupplierOffer({ ...page, unit: { value } }), null, value);
});

test('explicit VAT cue, standard column, variant ID and payment literal must corroborate each other', () => {
  const page = fixture();
  for (const [before, after] of [
    ['(Цена с НДС)', '(Цена без НДС)'],
    ['product-price-gray payment_price', 'product-price-gray'],
    ['<div class="td">Цена</div>', '<div class="td">Цена по карте</div>'],
    ['<div class="td">Ед.изм.</div>', '<div class="td">Размер</div>'],
    ["'payment_price':'22 040'", "'payment_price':'19 000'"],
    ['<span class="product-price-gray hide-on-mobile">22 040</span>', '<span class="bold">19 000</span>'],
    ['data-name="1 куб.м (5 шт)">1 куб.м (5 шт)', 'data-name="1 куб.м (5 шт)">2 куб.м (10 шт)'],
    ['<input type="text" name="amount" value="1" readonly>', '<input type="text" name="amount" value="5" readonly>'],
  ]) {
    assert.ok(page.html.includes(before), before);
    assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  }
  const duplicatedCue = page.html.replace('</div>\n      </form>', '<span class="product-price-gray payment_price">22 040 руб (Цена с НДС)</span></div>\n      </form>');
  assert.notEqual(duplicatedCue, page.html);
  assert.equal(extractSupplierOffer({ ...page, html: duplicatedCue }), null);
});

test('ambiguous units, pack quantities and dynamic or duplicate variant declarations are rejected', () => {
  const page = fixture();
  for (const html of [
    page.html.replace('<div class="td">шт</div>', '<div class="td">куб.м</div>'),
    page.html.replaceAll('1 куб.м (5 шт)', '2 куб.м (10 шт)'),
    page.html.replaceAll('1 шт', '5 шт'),
    page.html.replace("'payment_price':'22 040'", "'payment_price':calculatePrice()"),
    page.html.replace("'payment_price':'22 040'", "'payment_price':'22 040','payment_price':'19 000'"),
    page.html.replace('var variants = {', 'var variants = {}; var variants = {'),
    page.html.replace('<div class="table-product">', '<div class="table-product" hidden>'),
    page.html.replace('class="product-price-gray hide-on-mobile">22 040', 'class="product-price-gray hide-on-mobile" style="display:none">22 040'),
  ]) assert.equal(extractSupplierOffer({ ...page, html }), null);
});

test('stock and new condition belong to the matching Product, never to unrelated metadata', () => {
  for (const aggregate of [
    { availability: 'https://schema.org/OutOfStock' },
    { availability: '' },
    { itemCondition: 'https://schema.org/UsedCondition' },
    { itemCondition: '' },
    { priceCurrency: 'USD' },
  ]) assert.equal(extractSupplierOffer(fixture({ aggregate })), null, JSON.stringify(aggregate));
  const page = fixture();
  const unavailable = { ...page.products[0], offers: { ...page.products[0].offers, availability: 'https://schema.org/OutOfStock' } };
  assert.equal(extractSupplierOffer({ ...page, products: [unavailable, { ...page.products[0], name: 'Другой материал' }] }), null);
  assert.equal(extractSupplierOffer({ ...page, products: [page.products[0], page.products[0]] }), null);
  assert.equal(extractSupplierOffer(fixture({ product: { itemCondition: 'https://schema.org/RefurbishedCondition' } })), null);
});

test('grade, dimensions and explicit curated identity remain strict', () => {
  const page = fixture();
  for (const wanted of [title.replace('1 сорт', '2 сорт'), title.replace('150', '100'), title.replace('200 мм', '200 х 6000 мм'), 'Брус строганый 150 х 200 мм 1 сорт ГОСТ']) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title: wanted } }), null, wanted);
  }
  const entry = { ...page.entry, title: title + ' (для балок пола)', priceTracking: { matchTitle: title } };
  assert.equal(extractSupplierOffer({ ...page, entry })?.price, '22040');
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replaceAll(`data-name="${title}"`, 'data-name="Другой брус"') }), null);
});

test('evidence stays one exact source substring, with region and known host independently required', () => {
  const page = fixture();
  assert.equal(extractSupplierOffer({ ...page, groundText: title + ' 22 040 руб с НДС Москва' }), null);
  assert.equal(extractSupplierOffer(fixture({ region: 'Санкт-Петербург' })), null);
  for (const target of ['https://unknown.example/product', 'https://elka-palka.ru.evil.example/product', 'https://evil.elka-palka.ru/product', 'http://elka-palka.ru/product', 'https://user@elka-palka.ru/product', url + '?keyword=wood']) {
    assert.equal(extractSupplierOffer({ ...page, url: target }), null, target);
  }
  assert.equal(extractSupplierOffer({ ...page, html: `<h1>${title}</h1><p>Москва. Цена 3 800 руб, с НДС.</p>` }), null);
  assert.equal(extractSupplierOffer(), null);
});

test('source pipeline accepts the deterministic adapter before invoking model extraction', async () => {
  const page = fixture();
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('Proven supplier markup does not need model extraction') });
  const result = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [url] } }, page.unit, { sourceDomains: [] });
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].price, '22040');
  assert.equal(result.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('Elka rejects disabled purchase controls and explicit contradictory stock', () => {
  const page = fixture();
  for (const html of [
    page.html.replace('value="166" checked', 'value="166" disabled checked'),
    page.html.replace('class="tr variants"', 'class="tr variants" disabled'),
    page.html.replace('name="amount" value="1"', 'name="amount" disabled value="1"'),
    page.html.replace('<form class="variants"', '<fieldset disabled><form class="variants"'),
    page.html.replace('</h1>', '</h1><p>Нет в наличии</p>'),
  ]) assert.equal(extractSupplierOffer({ ...page, html }), null);
});

test('Elka length enrichment needs consistent primary descriptions and this product canonical URL', () => {
  const page = fixture();
  const wanted = { ...page.entry, title: title.replace('200 мм', '200х6000 мм') };
  const description = 'Обрезной брус 150х200х6000 в Москве';
  const head = `<head><meta name="description" content="${description}"><meta property="og:description" content="${description}"><link rel="canonical" href="${url}"><meta property="og:url" content="${url}"></head>`;
  const html = page.html.replace('<html>', '<html>' + head);
  const result = extractSupplierOffer({ ...page, html, entry: wanted });
  assert.equal(result?.price, '22040');
  assert.equal(result?.title, title.replace('150 х 200', '150х200х6000'));
  assert.equal(result?.evidenceAttributes.description, description);
  assert.ok(page.groundText.includes(result.evidenceQuote));
  for (const invalid of [
    html.replace('property="og:description" content="' + description, 'property="og:description" content="Обрезной брус 150х200х3000'),
    html.replace('rel="canonical" href="' + url, 'rel="canonical" href="https://elka-palka.ru/another-product'),
    html.replaceAll('150х200х6000', '100х200х6000'),
    page.html.replace('</h1>', '</h1><p>Отзыв: брус 150х200х6000</p>'),
  ]) assert.equal(extractSupplierOffer({ ...page, html: invalid, entry: wanted }), null);
});

function elkaLengthPieceFixture() {
  const name = 'Доска строганая 20 х 150 мм', label = '6 метров (камерной сушки)';
  const target = 'https://elka-palka.ru/doska-stroganaya-20-h-150-mm';
  const product = { '@type': 'Product', name, offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB', lowPrice: '750', highPrice: '750',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const html = `<html><body><p>Москва</p><h1>${name}</h1><div id="product-variants"><form class="variants" action="/cart" data-name="${name}">
    <label><input type="radio" name="variant" value="4496" checked data-name="${label}">${label}</label>
    <span class="price">750 руб Акция</span><span class="product-price-gray payment_price">870 руб (Цена с НДС)</span><input name="amount" value="1" readonly></form>
    <script>var variants = {'4496': {'color':'','images_ids':[],'height':'','name':'${label}','price':'750,00','payment_price':'870,00','currency':'руб'}};</script></div>
    <div class="table-product"><div class="table u-full-width"><div class="thead"><div class="tr"><div class="td">Вариант товара</div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div></div></div>
    <div class="tbody"><form class="tr variants" action="/cart" data-name="${name}"><div class="td"><label><input type="radio" name="variant" value="4496" data-name="${label}">${label}</label></div>
    <div class="td">шт</div><div class="td"><span class="product-price-gray">870</span></div><div class="td"><span>750</span></div><div class="td"><input name="amount" value="1" readonly><a href="#">в корзину</a></div></form></div></div></div>
    <div id="tab2"><table class="basic-table"><tr><th>Толщина, мм</th><td>20</td></tr><tr><th>Ширина, мм</th><td>150</td></tr><tr><th>Длина, м</th><td>6</td></tr></table></div>
    <script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  return { html, title: name, url: target, products: [product], unit: { value: 'м³' },
    entry: { type: 'material', title: 'Доска строганая сухая 20х150х6000 мм' }, groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() };
}

test('Elka length-named piece SKU binds source geometry and source price before deterministic volume conversion', async () => {
  const page = elkaLengthPieceFixture();
  const raw = extractSupplierOffer(page);
  assert.equal(raw?.price, '870');
  assert.equal(raw?.unit, 'шт');
  assert.equal(raw?.title, 'Доска строганая 20х150х6000 мм сух. камерной сушки');
  assert.equal(raw?.conversion, undefined, 'Supplier parsing returns the original source quote');
  assert.ok(page.groundText.includes(raw.evidenceQuote));
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('Proven source geometry and prices require no AI') });
  const result = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [] });
  assert.equal(result.offers[0]?.price, '48333.33');
  assert.equal(result.offers[0]?.unit, 'м³');
  assert.deepEqual(result.offers[0]?.conversion.dimensionsMm, ['20', '150', '6000']);
  assert.equal(result.offers[0]?.conversion.sourcePrice, '870');
  assert.equal(result.offers[0]?.conversion.sourceUnit, 'шт');
  assert.equal(result.offers[0]?.conversion.quantityPerSourceUnit, '0.018');
});

test('Elka piece conversion cannot borrow wanted length, pack quantity or dimensions from unrelated or contradictory features', () => {
  const page = elkaLengthPieceFixture();
  for (const [before, after] of [
    ['<td>6</td>', '<td>3</td>'], ['<td>20</td>', '<td>25</td>'], ['<td>150</td>', '<td>100</td>'],
    ['id="tab2"', 'id="customer-comment"'], ['<th>Длина, м</th>', '<th>Количество в кубе</th>'],
    ['<th>Толщина, мм</th>', '<th>Толщина, см</th>'], ['name="amount" value="1"', 'name="amount" value="5"'],
    ['<div class="td">шт</div>', '<div class="td">упаковка</div>'],
    ['name="variant" value="4496" checked', 'name="variant" value="4496" checked disabled'],
  ]) assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replaceAll('6 метров (камерной сушки)', '3 метра (камерной сушки)') }), null);
  assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title: page.entry.title.replace('6000', '3000') } }), null);
});

function elkaOsbFixture({ price = '707,60' } = {}) {
  const name = 'ОСП-3 9 мм 1250х2500 мм';
  const target = 'https://elka-palka.ru/osp-3-9-mm-1250h2500-mm';
  const product = { '@type': 'Product', name, url: target, offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB',
    lowPrice: '610', highPrice: '610', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const html = `<html><body><p>Москва</p><h1>${name}</h1>
    <div id="product-variants"><form class="variants" action="/cart" data-name="${name}">
      <label><input type="radio" name="variant" value="5460" checked data-name="OSB-3"><span>OSB-3</span></label>
      <div class="price-block"><span class="price">610 руб Акция</span><span class="product-price-gray payment_price">${price} руб (Цена с НДС)</span></div>
      <input type="text" name="amount" value="1" readonly></form>
      <script>var variants = {'5460': {'color':'9 мм','images_ids':[],'height':'1250 х 2500','name':'OSB-3','price':'610,00','payment_price':'${price}','currency':'руб'}};</script>
    </div><div class="table-product"><div class="table u-full-width"><div class="thead"><div class="tr">
      <div class="td">Вариант товара</div><div class="td"></div><div class="td"></div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div>
    </div></div><div class="tbody"><form class="tr variants" action="/cart" data-name="${name}">
      <div class="td">9 мм</div><div class="td">1250 х 2500</div><div class="td"><label><input type="radio" name="variant" value="5460" checked data-name="OSB-3">OSB-3</label></div>
      <div class="td">шт</div><div class="td"><span class="product-price-gray hide-on-mobile">${price}</span></div><div class="td"><span class="bold">610</span></div>
      <div class="td action"><input type="text" name="amount" value="1" min="1" step="1" readonly><a href="#">в корзину</a></div>
    </form></div></div></div><script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  return { html, title: name, url: target, products: [product], unit: { value: 'шт' }, entry: { type: 'material', title: 'ОСБ 2500х1250х9', price: '740' },
    groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product) };
}

test('Elka seven-cell OSB row binds one sheet to selected SKU, dimensions, standard VAT price and live stock metadata', async () => {
  const page = elkaOsbFixture();
  const result = extractSupplierOffer(page);
  assert.equal(result?.price, '707.60');
  assert.equal(result?.unit, 'шт');
  assert.equal(result?.title, page.title);
  assert.equal(result?.inStock, true);
  assert.equal(result?.vatIncluded, true);
  assert.equal(result?.condition, 'new');
  assert.equal(result?.verified, true);
  assert.ok(page.groundText.includes(result.evidenceQuote));
  assert.ok(result.evidenceQuote.includes('9 мм 1250 х 2500 OSB-3 шт 707,60 610'));
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('Exact OSB markup needs no model') });
  const verified = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [] });
  assert.equal(verified.offers[0]?.price, '707.60');
  assert.equal(verified.diagnostics.pages[0].extraction.method, 'supplier_adapter');
  const selection = selectMaterialPrice({ entry: page.entry, unit: page.unit, offers: [result, { ...result, url: 'https://gostles.ru/product/osb-3-2500-1250-9-mm-kronospan/', price: '841.80' }] });
  assert.equal(selection.status, 'candidate');
  assert.equal(selection.price, '707.6');
});

test('Elka OSB decimal lexemes retain precision and adapters return actual piece units for subsequent conversion', () => {
  const page = elkaOsbFixture({ price: '707,601234567890123456' });
  assert.equal(extractSupplierOffer(page)?.price, '707.601234567890123456');
  for (const value of ['м²', 'м³']) assert.equal(extractSupplierOffer({ ...page, unit: { value } })?.unit, 'шт', value);
  for (const value of ['уп', '2 шт']) assert.equal(extractSupplierOffer({ ...page, unit: { value } }), null, value);
});

test('Elka OSB requires agreement between SKU color/height/name, row dimensions, H1 class and requested physical dimensions', () => {
  const page = elkaOsbFixture();
  const changes = [
    ["'color':'9 мм'", "'color':'12 мм'"],
    ["'height':'1250 х 2500'", "'height':'1220 х 2440'"],
    ["'name':'OSB-3'", "'name':'OSB-2'"],
    ['<div class="td">9 мм</div>', '<div class="td">12 мм</div>'],
    ['<div class="td">1250 х 2500</div>', '<div class="td">1250 х 2440</div>'],
    ['data-name="OSB-3">OSB-3', 'data-name="OSB-2">OSB-2'],
    ['<div class="td">9 мм</div>', '<div class="td"><span>9 мм</span></div>'],
    ['<div class="td">1250 х 2500</div>', '<div class="td"><span hidden>1220х2440</span>1250 х 2500</div>'],
  ];
  for (const [before, after] of changes) {
    assert.ok(page.html.includes(before), before);
    assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  }
  for (const html of [
    page.html.replaceAll('1250 х 2500', '1250 х 2440'),
    page.html.replaceAll('OSB-3', 'OSB-2'),
    page.html.replaceAll('OSB-3', 'OSB-3 2 шт'),
    page.html.replaceAll('9 мм', '9 см'),
    page.html.replaceAll('1250 х 2500', '1250 х 2500 см'),
  ]) assert.equal(extractSupplierOffer({ ...page, html }), null);
  for (const title of ['ОСБ 2500х1250х12', 'ОСБ 2440х1220х9', 'ОСБ-2 2500х1250х9', 'ОСБ 2500х1250х9 2 шт']) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title } }), null, title);
  }
});

test('Elka OSB rejects wrong columns, ambiguous variants, conditional VAT cues and disabled purchase controls', () => {
  const page = elkaOsbFixture();
  for (const [before, after] of [
    ['<div class="td">Цена</div>', '<div class="td">Цена по карте</div>'],
    ['<div class="td">шт</div>', '<div class="td">м²</div>'],
    ['<div class="td">шт</div>', '<div class="td">2 шт</div>'],
    ['<div class="td">шт</div>', '<div class="td"><span>шт</span></div>'],
    ['(Цена с НДС)', '(Цена с НДС по карте)'],
    ['(Цена с НДС)', '(Цена без НДС)'],
    ["'payment_price':'707,60'", "'payment_price':'610,00'"],
    ['name="amount" value="1" min="1"', 'name="amount" value="5" min="5"'],
    ['name="amount" value="1" readonly', 'name="amount" value="5" min="5" readonly'],
    ['name="amount" value="1" min="1"', 'name="amount" value="1" min="1" disabled'],
    ['step="1"', 'step="2"'],
    ['name="variant" value="5460" checked', 'name="variant" value="5460" disabled checked'],
    ['<div class="table-product">', '<div class="table-product" hidden>'],
    ['</h1>', '</h1><p>Нет в наличии</p>'],
  ]) {
    assert.ok(page.html.includes(before), before);
    assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(before, after) }), null, before);
  }
  const row = page.html.match(/<form class="tr variants"[\s\S]*?<\/form>/u)?.[0];
  assert.ok(row);
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replace(row, row + row) }), null, 'More than one row is ambiguous');
  const duplicateCue = page.html.replace('<span class="product-price-gray payment_price">', '<span class="product-price-gray payment_price">707,60 руб (Цена с НДС)</span><span class="product-price-gray payment_price">');
  assert.equal(extractSupplierOffer({ ...page, html: duplicateCue }), null, 'VAT cue must be unique');
});

function gostlesFixture({ vatPrice = '21 350', grade = 'первый', titlePrefix = '', skuPatch = {}, productPatch = {}, offerPatch = {} } = {}) {
  const name = titlePrefix + 'Доска обрезная из сосны 50х200х6000 мм ГОСТ';
  const target = 'https://gostles.ru/product/doska-obreznaya-iz-sosny-50-200-6000-mm-gost/';
  const product = { '@type': 'Product', name, ...productPatch, offers: { '@type': 'Offer', url: target, price: '17500', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition', ...offerPatch } };
  const sku = { id: '664', product_id: '658', available: '1', status: '1', currency: 'RUB', count: null,
    order_count_min: '1.000', order_count_step: '1.000', features: { f_sort: grade, vysota: '50 мм', shirina: '200 мм', length: '6000 мм' }, ...skuPatch };
  const html = `<html><body><p>Москва</p><div id="js-product-page"><h1>${name}</h1>
    <div class="product__top-features"><table class="features"><tr><td>Сорт</td><td>${grade}</td></tr><tr><td>Высота</td><td>50 мм</td></tr><tr><td>Ширина</td><td>200 мм</td></tr><tr><td>Длина</td><td>6000 мм</td></tr></table></div>
    <div class="product__grid-action"><form id="cart-form" data-name="${name}">
      <div class="sku-664-stock"><span>В наличии</span></div><div class="product__price"><span>17 500 ₽ /<span class="unit">м3</span></span></div>
      <input type="hidden" name="sku_id" value="664"><input type="hidden" name="product_id" value="658"><input type="number" name="quantity" value="1" min="1" step="1" onkeypress="return event.charCode >= 48;">
    </form><p>Оплата: с НДС и без НДС</p><div id="complex-plugin-table"><div class="product-price-title">Цена с НДС ${vatPrice} <span>₽</span></div>
      <script>var complexPrices = {"664":{"1":{"value":${vatPrice.replaceAll(' ', '').replace(',', '.')},"value_format":"${vatPrice} руб."}}};var currencyInfo = {"code":"RUB"};</script>
    </div></div></div><script>new Product('#cart-form', {skus: ${JSON.stringify({ 664: sku })}, unit: "м3"})</script><script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  const groundText = `Москва ${name} Сорт ${grade} Высота 50 мм Ширина 200 мм Длина 6000 мм В наличии 17 500 ₽ / м3 Оплата: с НДС и без НДС Цена с НДС ${vatPrice} ₽`;
  return { html, title: name, url: target, unit: { value: 'м³' }, entry: { type: 'material', title: 'Доска обрезная 50х200х6000 1 сорт' }, products: [product], groundText };
}

test('Gostles binds the published VAT price to one selected SKU and proves grade and full dimensions', async () => {
  const page = gostlesFixture({ vatPrice: '21 350,123456789012345678' });
  const result = extractSupplierOffer(page);
  assert.equal(result?.price, '21350.123456789012345678');
  assert.equal(result?.title, page.title + ' 1 сорт');
  assert.equal(result?.unit, 'м³');
  assert.equal(result?.supplier, 'gostles.ru');
  assert.ok(page.groundText.includes(result.evidenceQuote));
  assert.ok(result.evidenceQuote.includes('Сорт первый'));
  assert.ok(!result.evidenceQuote.includes('event.charCode'));
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('Exact VAT data is deterministic') });
  const discovered = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [] });
  assert.equal(discovered.offers[0]?.price, result.price);
  assert.equal(discovered.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('Gostles rejects grade, stock, condition, quantity, unit, SKU and VAT contradictions', () => {
  const page = gostlesFixture();
  for (const invalid of [
    gostlesFixture({ grade: 'второй' }), gostlesFixture({ grade: '1.5' }), gostlesFixture({ titlePrefix: 'Б/У ' }),
    gostlesFixture({ titlePrefix: '0 сорт ' }), gostlesFixture({ titlePrefix: '1.5 сорт ' }), gostlesFixture({ titlePrefix: 'Второй сорт ' }),
    gostlesFixture({ skuPatch: { available: '0' } }), gostlesFixture({ skuPatch: { count: '0' } }),
    gostlesFixture({ skuPatch: { order_count_min: '5' } }), gostlesFixture({ skuPatch: { order_count_step: '2' } }),
    gostlesFixture({ productPatch: { itemCondition: 'https://schema.org/UsedCondition' } }),
    gostlesFixture({ offerPatch: { availability: 'https://schema.org/OutOfStock' } }),
    gostlesFixture({ offerPatch: { itemCondition: 'https://schema.org/RefurbishedCondition' } }),
    { ...page, entry: { ...page.entry, title: 'Доска обрезная 50х200х6000 2 сорт' } },
  ]) assert.equal(extractSupplierOffer(invalid), null);
  assert.equal(extractSupplierOffer({ ...page, unit: { value: 'шт' } })?.unit, 'м3', 'The source cubic-metre quote is never relabelled');
  for (const [before, after] of [
    ['Цена с НДС 21 350', 'Цена без НДС 21 350'], ['"value":21350', '"value":17500'],
    ['name="sku_id" value="664"', 'name="sku_id" value="999"'],
    ['name="quantity" value="1"', 'name="quantity" disabled value="1"'],
    ['<form id="cart-form"', '<fieldset disabled><form id="cart-form"'],
    ['<span>В наличии</span>', '<span>Нет в наличии</span>'],
    ['unit: "м3"', 'unit: "шт"'], ['"value":21350', '"value":21350,"value":17500'],
    ['50 мм', '100 мм'],
  ]) assert.equal(extractSupplierOffer({ ...page, html: page.html.replaceAll(before, after) }), null, before);
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replaceAll('50 мм', '100 мм').replaceAll('200 мм', '100 мм').replaceAll('6000 мм', '3000 мм') }), null, 'SKU and visible features cannot override contradicting H1 dimensions');
});

function gostlesSheetFixture() {
  const name='OSB-3 2500x1250x9 мм (Kronospan)', target='https://gostles.ru/product/osb-3-2500-1250-9-mm-kronospan/';
  const product={'@type':'Product',name,offers:{'@type':'Offer',url:target,price:'690',priceCurrency:'RUB',availability:'https://schema.org/InStock',itemCondition:'https://schema.org/NewCondition'}};
  const sku={id:'695',product_id:'688',available:'1',status:'1',currency:'RUB',count:null,order_count_min:'1.000',order_count_step:'1.000',features:{vysota:'9 мм',shirina:'1250 мм',length:'2500 мм'}};
  const html=`<html><body><p>Москва</p><div id="js-product-page"><h1>${name}</h1><div class="product__top-features"><table class="features"><tr><td>Высота</td><td>9 мм</td></tr><tr><td>Ширина</td><td>1250 мм</td></tr><tr><td>Длина</td><td>2500 мм</td></tr></table></div><div class="product__grid-action"><form id="cart-form" data-name="${name}"><div class="sku-695-stock"><span>В наличии</span></div><div class="product__price"><span>690 ₽ /<span class="unit">лист</span></span></div><input name="sku_id" value="695"><input name="product_id" value="688"><input name="quantity" value="1" min="1" step="1"></form><div id="complex-plugin-table"><div class="product-price-title">Цена с НДС 841,80 <span>₽</span></div><script>var complexPrices={"695":{"1":{"value":841.8,"value_format":"841,80 руб."}}};var currencyInfo={"code":"RUB"};</script></div></div></div><script>new Product('#cart-form', {skus: ${JSON.stringify({695:sku})}, unit: "лист"})</script><script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  const groundText=`Москва ${name} Высота 9 мм Ширина 1250 мм Длина 2500 мм В наличии 690 ₽ / лист Цена с НДС 841,80 ₽`;
  return{html,title:name,url:target,unit:{value:'шт.'},entry:{type:'material',title:'ОСБ плита 2500х1250х9мм'},products:[product],groundText};
}
test('one OSB sheet is one countable item with all published dimensions and VAT price retained',async()=>{
  const page=gostlesSheetFixture(),offer=extractSupplierOffer(page);
  assert.equal(offer?.price,'841.80');
  assert.equal(offer?.unit,'шт.');
  assert.equal(offer?.title,page.title);
  assert(!offer.title.includes('1 сорт'));
  assert(page.groundText.includes(offer.evidenceQuote));
  for(const invalid of[
    {...page,entry:{...page.entry,title:'ОСБ плита 2500х1250х12мм'}},
    {...page,html:page.html.replaceAll('"лист"','"упаковка"')},
    {...page,html:page.html.replaceAll('9 мм','12 мм')},
    {...page,html:page.html.replace('"value":841.8','"value":690')},
  ])assert.equal(extractSupplierOffer(invalid),null);
  assert.equal(extractSupplierOffer({...page,unit:{value:'м²'}})?.unit,'лист');
  const sources=createMaterialPriceSources({fetchPage:async()=>({html:page.html})});
  const result=await sources.findOffers({...page.entry,priceTracking:{sourceUrls:[page.url]}},page.unit,{sourceDomains:[]});
  assert.equal(result.offers[0]?.price,'841.80');
});
