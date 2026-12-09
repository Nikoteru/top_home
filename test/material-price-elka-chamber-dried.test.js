const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

const url = 'https://elka-palka.ru/doska-stroganaya-50-200';
const name = 'Доска строганая 50 х 200 мм';
const wanted = 'Доска обрезная 50х200 6000мм строг. камерной сушки';
// Literal current-primary-description excerpt observed on this canonical SKU.
const description = 'Производится строганная доска 50х200 из отборного кругляка путём его распиловки на ленточной или дисковой пилораме. '
  + 'Обрезная заготовка без коры сортируется и калибруется, после чего принудительно сушится до 10-12 процентов влажности. '
  + 'Затем каждая плоскость детали строгается на станке, где удаляется слой до 5 мм, пока доска не приобретёт заданные размеры сечения и ровную гладкую поверхность.';

function fixture() {
  const label = '6 метров (камерной сушки)';
  const product = { '@type': 'Product', name, url, offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB',
    lowPrice: '2450.00', highPrice: '2450.00', offerCount: '1', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const html = `<html><head><link rel="canonical" href="${url}"></head><body><main><p>Москва.</p><h1 data-product="115">${name}</h1>
    <div id="product-variants"><form class="variants" data-name="${name}">
      <label><input type="radio" name="variant" value="219" checked data-name="${label}">${label}</label>
      <span class="product-price-gray payment_price">2 842 руб (Цена с НДС)</span><input name="amount" value="1" min="1" step="1">
    </form><script>var variants = {'219': {'color':'','images_ids':[],'height':'','name':'${label}','price':'2450.00','payment_price':'2842.00','currency':'руб'}};</script></div>
    <div class="table-product"><div class="table u-full-width"><div class="thead"><div class="tr">
      <div class="td">Вариант товара</div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div>
    </div></div><div class="tbody"><form class="tr variants" data-name="${name}">
      <div class="td"><label><input type="radio" name="variant" value="219" data-name="${label}">${label}</label></div>
      <div class="td">шт</div><div class="td"><span class="product-price-gray">2 842</span></div><div class="td"><span>2 450</span></div>
      <div class="td"><input name="amount" value="1" min="1" step="1"><a>в корзину</a></div>
    </form></div></div></div>
    <div id="tab1"><p>${description}</p></div><div id="tab2"><table class="basic-table">
      <tr><th>Толщина, мм</th><td>50</td></tr><tr><th>Ширина, мм</th><td>200</td></tr><tr><th>Длина, м</th><td>6</td></tr>
      <tr><th>Порода древесины</th><td>хвоя (ель, сосна)</td></tr><tr><th>Влажность</th><td>15-17%</td></tr>
    </table></div><script type="application/ld+json">${JSON.stringify(product)}</script></main></body></html>`;
  const page = { html, title: name, url, products: [product], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim(),
    entry: { type: 'material', title: wanted }, unit: { value: 'м³' } };
  return page;
}

test('literal primary chamber-drying and trimmed-stock proof retain the exact six-metre SKU and standard VAT price', async () => {
  const page = fixture();
  const offer = extractSupplierOffer(page);
  assert.ok(offer);
  assert.equal(offer.price, '2842');
  assert.equal(offer.unit, 'шт');
  assert.equal(offer.vatIncluded, true);
  assert.match(offer.title, /камерной сушки/iu);
  assert.match(offer.title, /обрезная/iu);
  assert.equal(offer.evidenceAttributes.variantLabel, '6 метров (камерной сушки)');
  assert.ok(description.includes(offer.evidenceAttributes.primaryDescription));
  assert.equal(offer.evidenceAttributes.canonicalUrl, url);
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ url, html: page.html }),
    extract: async () => assert.fail('This exact current SKU has native supplier proof and needs no model') });
  const found = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [url] } }, page.unit, { sourceDomains: [] });
  assert.equal(found.offers.length, 1);
  assert.equal(found.offers[0].price, '47366.67');
  assert.equal(found.offers[0].conversion.sourcePrice, '2842');
  assert.equal(found.offers[0].conversion.sourceUnit, 'шт');
  assert.equal(found.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('trimmed stock cannot be inferred from absent, hidden, duplicated, negated or nonprimary description text', () => {
  const page = fixture();
  for (const html of [
    page.html.replace(`<div id="tab1"><p>${description}</p></div>`, ''),
    page.html.replace('<div id="tab1">', '<div id="tab1" hidden>'),
    page.html.replace('<div id="tab1">', '<div id="recommendations">'),
    page.html.replace('</main>', `<div id="tab1"><p>${description}</p></div></main>`),
    page.html.replace('Обрезная заготовка без коры', 'Не обрезная заготовка без коры'),
    page.html.replace('Затем каждая плоскость детали строгается', 'Затем каждая плоскость детали не строгается'),
    page.html.replace('rel="canonical" href="' + url, 'rel="canonical" href="https://elka-palka.ru/other-product'),
    page.html.replace('</head>', `<link rel="canonical" href="${url}"></head>`),
  ]) assert.equal(extractSupplierOffer({ ...page, html, groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() }), null);
  assert.equal(extractSupplierOffer({ ...page, products: [{ ...page.products[0], url: 'https://elka-palka.ru/other-product' }] }), null);
});

test('chamber drying is taken from the actual selected variant without inventing drying, length, grade or species', () => {
  const page = fixture();
  const noChamber = page.html.replaceAll('6 метров (камерной сушки)', '6 метров');
  assert.equal(extractSupplierOffer({ ...page, html: noChamber, groundText: stripPriceHtml(noChamber).replace(/\s+/gu, ' ').trim() }), null);
  const wrongLength = page.html.replace('<th>Длина, м</th><td>6</td>', '<th>Длина, м</th><td>3</td>');
  assert.equal(extractSupplierOffer({ ...page, html: wrongLength }), null);
  for (const title of [wanted.replace('6000', '3000'), wanted.replace('200', '190'), wanted + ' 2 сорт', wanted + ' лиственница']) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title } }), null, title);
  }
  const dry = { ...page.entry, title: wanted.replace('камерной сушки', 'сухая') };
  assert.ok(extractSupplierOffer({ ...page, entry: dry }), 'The literal chamber-drying proof also establishes the existing generic dry identity');
});
