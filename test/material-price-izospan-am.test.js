const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { rankCatalogCandidates } = require('../src/services/materialPriceCatalogs');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');

const wanted = 'Изоспан АМ 90 г/м² 43.75х1.6 м';
function emwoody() {
  const title = 'Изоспан AM 70 м2 — гидро-ветрозащитная мембрана';
  const url = 'https://emwoody.ru/shop/izolyaczionnye-materialy/membrany/izospan-am-70/';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', url, price: '4050', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const html = `<h1>${title}</h1><p class="price">4050 ₽</p><p class="stock in-stock">В наличии</p><form class="cart" action="${url}"><input name="quantity" value="1" min="1" step="1"><button class="single_add_to_cart_button" name="add-to-cart" value="10428">Купить</button></form>
    <table class="woocommerce-product-attributes"><tr><th>Площадь рулона, м2</th><td>70</td></tr><tr><th>Поверхностная плот, г/м2</th><td>90</td></tr><tr><th>Ширина полотна, мм</th><td>1600</td></tr><tr><th>Длина, м</th><td>43.75</td></tr></table><p>Доставка по Москве и МО.</p>`;
  return { html, title, url, products: [product], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim(),
    entry: { title: wanted, priceTracking: { matchTitle: wanted, packageSizeValue: '70', packageSizeUnits: ['м²'] } }, unit: { value: 'шт.' } };
}
function elka() {
  const title = 'Изоспан AM', url = 'https://elka-palka.ru/izospan-am';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'AggregateOffer', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const rows = [{ id: '6799', label: '35 кв.м', price: '3364', cash: '2900' }, { id: '2724', label: '70 кв.м', price: '5742', cash: '4950' }];
  const html = `<p>Москва</p><h1>${title}</h1><div id="product-variants"><form class="variants" data-name="${title}">
    <input type="radio" name="variant" value="6799" checked data-name="35 кв.м"><span class="product-price-gray payment_price">3364 руб (Цена с НДС)</span><input name="amount" value="1"></form>
    <script>var variants = {${rows.map(r => `'${r.id}': {'name':'${r.label}','price':'${r.cash}','payment_price':'${r.price}','currency':'руб'}`).join(',')}};</script></div>
    <div class="table-product"><div class="table u-full-width"><div class="thead"><div class="tr"><div class="td">Вариант товара</div><div class="td">Ед.изм.</div><div class="td">Цена</div><div class="td">Цена по акции *</div><div class="td">Кол-во</div></div></div><div class="tbody">${rows.map(r => `<form class="tr variants" data-name="${title}"><div class="td"><label><input type="radio" name="variant" value="${r.id}" data-name="${r.label}">${r.label}</label></div><div class="td">рулон</div><div class="td"><span class="product-price-gray">${r.price}</span></div><div class="td">${r.cash}</div><div class="td"><input name="amount" value="1"></div></form>`).join('')}</div></div></div>`;
  return { html, title, url, products: [product], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim(),
    entry: { title: 'Изоспан AM рулон 70 м²' }, unit: { value: 'шт.' } };
}

test('AM source identity carries primary density, exact converted width, length and one physical 70 m² roll', () => {
  const p = emwoody(), offer = extractSupplierOffer(p);
  assert(offer); assert.equal(offer.price, '4050'); assert.equal(offer.unit, 'рулон');
  assert(offer.title.includes('90 г/м² 43.75х1.6 м'));
  assert.equal(offer.evidenceAttributes.rollWidthMm, '1600'); assert.equal(offer.evidenceAttributes.rollWidthMetres, '1.6');
  assert.equal(offer.evidenceAttributes.physicalItemType, 'roll'); assert.equal(offer.evidenceAttributes.physicalItemCount, '1');
  assert.equal(offer.evidenceAttributes.areaPerRollM2, '70');
});

test('AM must not borrow density or roll geometry, accept 35 m² or confuse series A with AM', () => {
  for (const [before, after] of [
    ['<td>90</td>', '<td>85</td>'], ['<td>1600</td>', '<td>1500</td>'], ['<td>43.75</td>', '<td>40</td>'],
    ['<td>70</td>', '<td>35</td>'], ['<th>Поверхностная плот, г/м2</th>', '<th>Unknown property</th>'],
  ]) { const p = emwoody(); p.html = p.html.replace(before, after); assert.equal(extractSupplierOffer(p), null); }
  const p = emwoody(); p.title = p.title.replace(' AM ', ' A '); p.products[0].name = p.title; p.html = p.html.replace('Изоспан AM', 'Изоспан A');
  assert.equal(extractSupplierOffer(p), null);
});

test('Elka validates both rolls then selects requested 70 m² despite default 35 m² without relabelling a pack', () => {
  const offer = extractSupplierOffer(elka()); assert(offer);
  assert.equal(offer.price, '5742'); assert.equal(offer.unit, 'рулон'); assert(offer.title.includes('70 м²'));
  assert.equal(offer.evidenceAttributes.physicalItemCount, '1');
});

test('AM catalog discovery keeps exact model while primary pages prove characteristics omitted from cards', () => {
  const found = rankCatalogCandidates([
    { title: 'Изоспан AM 70 м2 — мембрана', url: 'https://emwoody.ru/shop/films/am70/' },
    { title: 'Изоспан A 70 м2 — мембрана', url: 'https://emwoody.ru/shop/films/a70/' },
  ], { title: wanted });
  assert.deepEqual(found.map(p => p.url), ['https://emwoody.ru/shop/films/am70/']);
});

test('AM source pipeline retains the full 70 m² roll price when the estimate counts physical pieces', async () => {
  const p = emwoody(), fetched = [];
  const sources = createMaterialPriceSources({ fetchPage: async url => {
    fetched.push(url);
    if (url === p.url) return { url, html: p.html + `<script type="application/ld+json">${JSON.stringify(p.products[0])}</script>` };
    assert.equal(url, 'https://emwoody.ru/public-oferta/');
    return { url, html: '<main>Цена товара указывается в рублях и включает в себя налог на добавленную стоимость.</main>' };
  } });
  const result = await sources.findOffers({ ...p.entry, type: 'material', priceTracking: { ...p.entry.priceTracking, sourceUrls: [p.url] } },
    p.unit, { sourceDomains: [], minSources: 1 });
  assert.equal(result.offers.length, 1);
  const offer = result.offers[0];
  assert.equal(offer.price, '4050.00'); assert.equal(offer.unit, 'шт.'); assert.equal(offer.vatIncluded, true);
  assert.equal(offer.conversion.sourcePrice, '4050'); assert.equal(offer.conversion.sourceUnit, 'рулон');
  assert.equal(offer.conversion.factor, '1'); assert.equal(offer.evidenceAttributes.areaPerRollM2, '70');
  assert.deepEqual(fetched, [p.url, 'https://emwoody.ru/public-oferta/']);
});
