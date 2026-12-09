const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

const url = 'https://vashsnabstroy.ru/pilomaterialy/nagel-berezovyj/nagel-berezovyj-25-mm-sort-1-cena-za-sht';
const title = 'Нагель березовый - 25 мм, сорт 1 (цена за шт)';
const description = 'Берёзовый нагель - диаметр 25 мм, первый сорт, длина 1,20 м';
const entry = { id: '63f9a82b-f928-4841-9543-a4f77225fc81', type: 'material', title: 'Нагеля березовые д25длина 1200мм',
  priceTracking: { matchTitle: 'Нагель березовый 25х1200 мм', sourceUrls: [url] } };

function prepared(html) {
  const products = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gu)].map(match => JSON.parse(match[1]));
  return { html, url, title, products, groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim(), entry, unit: { value: 'шт.' } };
}
function fixture() {
  const product = { '@context': 'http://schema.org', '@type': 'Product', url, name: title, model: 'Нагель березовый - 25 мм, сорт 1',
    description: description + ' В 1 уп = 50 шт. По длине все нагели поступают в упаковках по 30 или 50 штук длиной от 1 до 1.2 метра.',
    offers: { '@type': 'Offer', availability: 'http://schema.org/InStock', price: '35.00', priceCurrency: 'RUB' }, isRelatedTo: [] };
  const html = `<html><head><title>${title} - купить не дорого оптом и в розницу, с доставкой по Москве и Московской области | фото</title>
    <link href="${url}" rel="canonical"><script type="application/ld+json">${JSON.stringify(product)}</script></head>
    <body class="product-product-1213"><div itemscope itemtype="http://schema.org/Product"><h1 itemprop="name">${title}</h1>
      <div class="row product-info"><ul class="list-unstyled description"><li><b>Код товара:</b> <span itemprop="mpn">Нагель березовый - 25 мм, сорт 1</span></li>
        <li><b>Доступность:</b><span>На складе</span></li></ul>
      <ul class="price-box" class="list-unstyled"><li class="price" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
        <span class="real" itemprop="price">35.00 р.</span><span itemprop="availability" content="На складе"></span></li><li></li></ul>
      <div id="product"><input type="text" name="quantity" value="1" id="input-quantity"><input type="hidden" name="product_id" value="1213">
        <button type="button" id="button-cart">В корзину</button></div></div>
      <div class="tab-pane active" id="tab-description" itemprop="description"><p><strong>${description}</strong></p>
        <p><strong>В 1 уп = 50 шт.</strong></p><p>По длине все нагели поступают в упаковках по 30 или 50 штук длиной от 1 до 1.2 метра.</p></div>
    </div></body></html>`;
  return prepared(html);
}
function changed(before, after, all = false) {
  const page = fixture(); assert.ok(page.html.includes(before), before);
  return prepared(all ? page.html.replaceAll(before, after) : page.html.replace(before, after));
}

test('one exact birch nagel binds its primary JSON-LD, physical dimensions and published per-piece price, without dividing by inventory pack50', () => {
  const page = fixture(), found = extractSupplierOffer(page); assert.ok(found);
  assert.equal(found.price, '35.00'); assert.equal(found.unit, 'шт.'); assert.equal(found.conversion, undefined);
  assert.equal(found.title, 'Нагель березовый 25х1200 мм, сорт 1'); assert.equal(found.evidenceAttributes.nativeSku, '1213');
  assert.equal(found.evidenceAttributes.diameterMm, '25'); assert.equal(found.evidenceAttributes.lengthMm, '1200');
  assert.equal(found.evidenceAttributes.physicalItemCount, '1'); assert.equal(found.evidenceAttributes.primaryDescription, description);
  assert.equal(found.vatIncluded, null); assert.equal(found.taxStatus, 'not-stated'); assert.equal(found.evidenceAttributes.sourceItemCondition, null);
  assert.equal(found.evidenceAttributes.conditionBasis, 'primary-new-retail-timber-catalog');
  assert.ok(page.groundText.includes(found.evidenceQuote));
  assert.equal(extractSupplierOffer({ ...page, entry: { ...entry, priceTracking: {} } }), null, 'Ambiguous imported plural/concatenated name needs explicit curated matching');
});

test('only the single inspected duplicate-class price-box opening is tolerated, with other visibility checks intact', () => {
  for (const [before, after] of [
    ['<ul class="price-box" class="list-unstyled">', '<ul class="price-box" class="list-unstyled" hidden>'],
    ['<ul class="price-box" class="list-unstyled">', '<ul class="price-box" class="list-unstyled" style="display:none">'],
    ['<ul class="price-box" class="list-unstyled">', '<ul class="price-box" class="other">'],
    ['<ul class="price-box" class="list-unstyled">', '<ul class="price-box" class="list-unstyled" class="hidden">'],
    ['<div class="row product-info">', '<div class="row product-info" hidden>'],
    ['<span class="real"', '<span style="display:none" class="real"'],
    ['<span class="real"', '<span class="other" class="real"'],
    ['<li class="price"', '<li aria-hidden="true" class="price"'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, after);
  assert.ok(extractSupplierOffer(changed('<ul class="price-box" class="list-unstyled">', '<ul class="price-box list-unstyled">')));
});

test('price, stock, physical unit and same-SKU one-piece cart must independently corroborate the native offer', () => {
  for (const [before, after] of [
    ['35.00 р.', '0.70 р.'], ['"price":"35.00"', '"price":"0.70"'], ['"priceCurrency":"RUB"', '"priceCurrency":"USD"'],
    ['http://schema.org/InStock', 'http://schema.org/OutOfStock'], ['<span>На складе</span>', '<span>Нет в наличии</span>'],
    ['content="На складе"', 'content="Нет в наличии"'], ['name="quantity" value="1"', 'name="quantity" value="50"'],
    ['name="quantity" value="1"', 'name="quantity" value="1" min="50"'],
    ['name="quantity" value="1"', 'name="quantity" value="1" step="50"'],
    ['id="button-cart"', 'disabled id="button-cart"'], ['id="button-cart"', 'aria-disabled="true" id="button-cart"'],
    ['name="product_id" value="1213"', 'name="product_id" value="1214"'],
    ['цена за шт', 'цена за уп'], ['цена за шт', 'цена за 50 шт'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, after);
});

test('another product, diameter, length, species, grade or ungrounded related description cannot supply physical SKU identity', () => {
  for (const [before, after] of [
    [description, description.replace('25 мм', '30 мм')], [description, description.replace('1,20 м', '1,00 м')],
    [description, description.replace('Берёзовый', 'Сосновый')], [description, description.replace('первый сорт', 'второй сорт')],
    ['<p><strong>' + description, '<p><strong>В упаковке 50 штук</strong></p><p><strong>' + description],
    ['<h1 itemprop="name">', '<h1 hidden itemprop="name">'], ['<div itemscope itemtype=', '<div hidden itemscope itemtype='],
    ['</body>', '<h1>Другой товар</h1></body>'],
    ['href="' + url + '" rel="canonical"', 'href="https://vashsnabstroy.ru/other" rel="canonical"'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, after);
  const page = fixture();
  for (const badTitle of ['Нагель березовый 30х1200 мм', 'Нагель березовый 25х1000 мм', 'Нагель сосновый 25х1200 мм', 'Нагель березовый 25х1200 мм сорт 2']) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...entry, priceTracking: { matchTitle: badTitle } } }), null, badTitle);
  }
  assert.equal(extractSupplierOffer({ ...page, url: url + '?variant=another' }), null);
  assert.equal(extractSupplierOffer({ ...page, url: url.replace('vashsnabstroy.ru', 'vashsnabstroy.ru.evil.example') }), null);
  assert.equal(extractSupplierOffer({ ...page, products: [] }), null);
});

test('conditional offers, tax exclusions and used condition remain rejected rather than inferred as new unrestricted retail', () => {
  for (const extra of ['Без НДС', 'НДС не включен', 'Минимальный заказ 50 штук', 'Оптовая цена', 'Цена по карте', 'Цена с промокодом', 'Уточните цену', 'Под заказ',
    'Цена при покупке 50 шт.', 'Только для юридических лиц', 'Состояние: Б/у', 'Восстановленный товар', 'Витринный образец']) {
    assert.equal(extractSupplierOffer(changed('<div id="product">', `<p>${extra}</p><div id="product">`)), null, extra);
  }
  for (const extra of ['<meta itemprop="valueAddedTaxIncluded" content="false">', '<link itemprop="itemCondition" href="http://schema.org/UsedCondition">',
    '<meta itemprop="minimumOrderQuantity" content="50">', '<meta itemprop="referenceQuantity" content="50">']) {
    assert.equal(extractSupplierOffer(changed('<div id="product">', extra + '<div id="product">')), null, extra);
  }
  for (const field of [{ minimumOrderQuantity: '50' }, { eligibleQuantity: '50' }, { referenceQuantity: '50' },
    { validForMemberTier: 'gold' }, { valueAddedTaxIncluded: false }, { itemCondition: 'http://schema.org/UsedCondition' }]) {
    const page = fixture(); Object.assign(page.products[0].offers, field); assert.equal(extractSupplierOffer(page), null, JSON.stringify(field));
  }
  const unrelated = fixture(); unrelated.products.push({ '@type': 'Product', name: title, offers: { price: '1' } });
  assert.equal(extractSupplierOffer(unrelated), null);
  for (const field of [{ availability: 'http://schema.org/OutOfStock' }, { priceCurrency: 'USD' }]) {
    const page = fixture(); Object.assign(page.products[0], field); assert.equal(extractSupplierOffer(page), null, JSON.stringify(field));
    const specification = fixture(); specification.products[0].offers.priceSpecification = [field];
    assert.equal(extractSupplierOffer(specification), null, 'Contradictory offer specification: ' + JSON.stringify(field));
  }
});

test('the actual metadata-only sibling Product must independently agree with the primary SKU price and stock', () => {
  const page = fixture(), product = page.products[0];
  const sidecar = `<span itemscope itemtype="http://schema.org/Product"><meta itemprop="name" content="${title}"><link itemprop="url" href="${url}">
    <span itemprop="offers" itemscope itemtype="http://schema.org/Offer"><meta itemprop="priceCurrency" content="RUB"><meta itemprop="price" content="35.00">
    <link itemprop="availability" href="http://schema.org/InStock"></span><meta itemprop="description" content="${product.description}"></span>`;
  const withSidecar = prepared(page.html.replace('</body>', sidecar + '</body>'));
  assert.ok(extractSupplierOffer(withSidecar));
  for (const [before, after] of [
    ['content="35.00"', 'content="0.70"'], ['href="http://schema.org/InStock"', 'href="http://schema.org/OutOfStock"'],
    ['content="RUB"', 'content="USD"'], ['content="' + title, 'content="Other nagel'],
    ['href="' + url, 'href="https://vashsnabstroy.ru/other'], ['<meta itemprop="description"', '<meta hidden itemprop="description"'],
    ['<meta itemprop="description"', '<meta itemprop="minimumOrderQuantity" content="50"><meta itemprop="description"'],
  ]) {
    const badSidecar = sidecar.replace(before, after);
    assert.notEqual(badSidecar, sidecar);
    assert.equal(extractSupplierOffer(prepared(page.html.replace('</body>', badSidecar + '</body>'))), null, after);
  }
});

test('full source pipeline verifies one physical nagel without AI or any pack-size price conversion', async () => {
  const page = fixture();
  const sources = createMaterialPriceSources({ fetchPage: async fetched => { assert.equal(fetched, url); return { url, html: page.html }; },
    extract: async () => assert.fail('Inspected native product proof must not require model extraction') });
  const result = await sources.findOffers(entry, page.unit, { sourceDomains: [], minSources: 1 });
  assert.equal(result.offers.length, 1, JSON.stringify(result.diagnostics));
  assert.equal(result.offers[0].price, '35.00'); assert.equal(result.offers[0].unit, 'шт.');
  assert.equal(result.offers[0].conversion, undefined); assert.equal(result.offers[0].vatIncluded, null);
  assert.equal(result.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});
