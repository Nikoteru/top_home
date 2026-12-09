const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

// Current public Gostles 20×90 card publishes a regular price plus a crossed-out
// comparison price, both with м3 labels. Its separately bound VAT price is 30500.
function fixture({ oldPriceTag = 's', oldUnit = 'м3' } = {}) {
  const title = 'Сухая строганная доска из сосны 20х90х6000 мм';
  const url = 'https://gostles.ru/product/suxaya-strogannaya-doska-iz-sosny-20-90-6000-mm/';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', url, price: '25000', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const sku = { id: '773', product_id: '765', available: '1', status: '1', currency: 'RUB', count: null,
    order_count_min: '1.000', order_count_step: '1.000', features: { f_sort: 'первый', vysota: '20 мм', shirina: '90 мм', length: '6000 мм' } };
  const html = `<html><body><p>Москва</p><div id="js-product-page"><h1>${title}</h1>
    <div class="product__top-features"><table class="features"><tr><td>Сорт</td><td>первый</td></tr><tr><td>Высота</td><td>20 мм</td></tr><tr><td>Ширина</td><td>90 мм</td></tr><tr><td>Длина</td><td>6000 мм</td></tr></table></div>
    <div class="product__grid-action"><form id="cart-form" data-name="${title}">
      <div class="sku-773-stock"><span>В наличии</span></div>
      <div class="product__price"><span data-price="25000" class="price nowrap"><span>25 000</span> ₽/<span class="unit">м3</span></span>
        <${oldPriceTag} class="compare-at-price nowrap"><span>26 000</span> ₽/<span class="unit">${oldUnit}</span></${oldPriceTag}>
      </div><input type="hidden" name="sku_id" value="773"><input type="hidden" name="product_id" value="765"><input type="number" name="quantity" value="1" min="1" step="1">
    </form><p>Оплата: с НДС и без НДС</p><div id="complex-plugin-table"><div class="product-price-title">Цена с НДС 30 500 <span>₽</span></div>
      <script>var complexPrices = {"773":{"1":{"value":30500,"value_format":"30 500 руб."}}};var currencyInfo = {"code":"RUB"};</script>
    </div></div></div><script>new Product('#cart-form', {skus: ${JSON.stringify({ 773: sku })}, unit: "м3"})</script>
    <script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  const groundText = stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product);
  return { html, url, title, products: [product], groundText, entry: { type: 'material', title: 'Доска 90х20х6000мм(доска для каркасных стен)' }, unit: { value: 'м³' } };
}

function pieceFixture() {
  const title = 'Брусок обрезной из сосны 50х50х3000 мм';
  const url = 'https://gostles.ru/product/brusok-obreznoy-iz-sosny-50-50-3000-mm/';
  const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', url, price: '150', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  const sku = { id: '759', product_id: '751', available: '1', status: '1', currency: 'RUB', count: null,
    order_count_min: '1.000', order_count_step: '1.000', features: { f_sort: 'первый', vysota: '50 мм', shirina: '50 мм', length: '3000 мм' } };
  const html = `<html><body><p>Москва</p><div id="js-product-page"><h1>${title}</h1>
    <div class="product__top-features"><table class="features"><tr><td>Сорт</td><td>первый</td></tr><tr><td>Высота</td><td>50 мм</td></tr><tr><td>Ширина</td><td>50 мм</td></tr><tr><td>Длина</td><td>3000 мм</td></tr></table></div>
    <div class="product__grid-action"><form id="cart-form" data-name="${title}">
      <div class="sku-759-stock"><span>В наличии</span></div><div class="product__price"><span data-price="150" class="price nowrap">150 ₽/<span class="unit">шт.</span></span></div>
      <input type="hidden" name="sku_id" value="759"><input type="hidden" name="product_id" value="751"><input type="number" name="quantity" value="1" min="1" step="1">
    </form><p>Оплата: с НДС и без НДС</p><div id="complex-plugin-table"><div class="product-price-title">Цена с НДС 183 <span>₽</span></div>
      <script>var complexPrices = {"759":{"1":{"value":183,"value_format":"183 руб."}}};var currencyInfo = {"code":"RUB"};</script>
    </div></div></div><script>new Product('#cart-form', {skus: ${JSON.stringify({ 759: sku })}, unit: "шт."})</script>
    <script type="application/ld+json">${JSON.stringify(product)}</script></body></html>`;
  return { html, title, url, products: [product], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() + ' ' + JSON.stringify(product),
    entry: { type: 'material', title: 'Брусок 50х50мм(контр обрешётка)' }, unit: { value: 'м³' } };
}

test('the comparison-price unit does not invalidate a unique current Gostles cubic-metre price', async () => {
  for (const oldPriceTag of ['s', 'del', 'span']) {
    const page = fixture({ oldPriceTag });
    const offer = extractSupplierOffer(page);
    assert(offer, oldPriceTag);
    assert.equal(offer.price, '30500');
    assert.equal(offer.unit, 'м³');
    assert.equal(offer.vatIncluded, true, 'use the explicitly published VAT total, not the base or crossed-out price');
    assert.equal(offer.verified, true);
  }
  const page = fixture();
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('native selected-SKU price must not require the model') });
  const found = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [] });
  assert.equal(found.offers[0]?.price, '30500');
  assert.equal(found.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('an old price cannot supply or override the current price unit', () => {
  assert.equal(extractSupplierOffer(fixture({ oldUnit: 'шт' }))?.price, '30500');
  const page = fixture();
  for (const html of [
    page.html.replace('<span class="unit">м3</span></span>', '<span class="unit">шт</span></span>'),
    page.html.replace('<span class="unit">м3</span></span>', '</span>'),
    page.html.replace('<span class="unit">м3</span></span>', '<span class="unit">м3</span><span class="unit">м3</span></span>'),
    page.html.replace('Цена с НДС 30 500', 'Цена без НДС 30 500'),
    page.html.replace('"value":30500', '"value":25000'),
    page.html.replace('name="sku_id" value="773"', 'name="sku_id" value="999"'),
  ]) assert.equal(extractSupplierOffer({ ...page, html }), null);
});

test('a native piece-priced timber SKU keeps its source unit and converts only after all dimensions are proven', async () => {
  const page = pieceFixture();
  const offer = extractSupplierOffer(page);
  assert(offer);
  assert.equal(offer.price, '183');
  assert.equal(offer.unit, 'шт.');
  assert.equal(offer.vatIncluded, true);
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: page.html }), extract: async () => assert.fail('native piece price must not need the model') });
  const found = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [] });
  assert.equal(found.offers[0]?.price, '24400.00');
  assert.equal(found.offers[0]?.unit, 'м³');
  assert.equal(found.offers[0]?.conversion?.sourcePrice, '183');
  assert.equal(found.offers[0]?.conversion?.sourceUnit, 'шт.');
  assert.equal(found.diagnostics.pages[0].extraction.method, 'supplier_adapter');
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replace('unit: "шт."', 'unit: "упаковка"') }), null);
  assert.equal(extractSupplierOffer({ ...page, html: page.html.replace('50х50х3000 мм', '50х50 мм') }), null);
});
