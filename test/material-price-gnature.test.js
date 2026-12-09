const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceCatalogs } = require('../src/services/materialPriceCatalogs');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

function official(series = '245') {
  const slug = series === '245' ? 'tverdoe-maslo-245' : 'maslo-dlya-fasada-280';
  const name = series + (series === '245' ? ' Твёрдое масло' : ' Защитное масло для внешних работ');
  const small = series === '245' ? '2470' : '2410', large = series === '245' ? '44370' : '47950';
  const url = 'https://gnature.ru/catalog/' + slug;
  const product = { '@type': 'Product', name, brand: { name: 'Gnature' }, url,
    offers: { '@type': 'Offer', price: small, priceCurrency: 'RUB', url, availability: 'https://schema.org/InStock' } };
  const data = { sku: series, name, slug, status: 'active', prices: [{ volume: '0,375', base_price: small }, { volume: '10', base_price: large }],
    priced_variants: [
      { variantSku: series + '-0375-base', medusaVariantId: 'variant_abc123', label: '0,375 л / Без колеровки', volume: '0,375', tintCategory: null, price: small, base_price: small, surcharge: 0, priceSource: 'live' },
      { variantSku: series + '-10-base', medusaVariantId: 'variant_def456', label: '10 л / Без колеровки', volume: '10', tintCategory: null, price: large, base_price: large, surcharge: 0, priceSource: 'live' },
    ] };
  const payload = JSON.stringify({ product: data });
  const html = `<h1>${name}</h1><div class="pd-buy-col"><div class="pd-vol-pills"><button aria-pressed="true">0,375 л</button><button aria-pressed="false">10 л</button></div><p>База ${small} ₽ за 0,375 л</p><button>В корзину</button></div><p>Доставка заказов с сайта действует по Москве и МО.</p><script>self.__next_f.push(${JSON.stringify([1, payload])})</script>`;
  return { html, title: name, products: [product], groundText: stripPriceHtml(html), url, entry: { title: 'Gnature ' + series }, unit: { value: 'м²' } };
}
function retailer() {
  const title = 'Твердое масло для дерева GNature 245 Hartol Бесцветное 0.375 л';
  const url = 'https://kraskivtsvet.ru/dlya-vnutrennikh-rabot/oil/tverdoe-maslo-gnature-245-0.375-l';
  const html = `<h1>${title}</h1><div id="product" class="sku__desc"><span class="sku__availability sku__availability--true">На складе</span><p class="sku__price"><span data-value="2470.0000" class="autocalc-product-price">2470 руб</span></p><button id="button-cart">Купить</button><input name="prod_id_quantity[13983]" value="1"></div><p>г. Москва, Нахимовский пр-т</p>
    <details class="hidden" itemscope itemtype="https://schema.org/Product"><summary itemprop="name">${title}</summary><meta itemprop="sku" content="245_03"><link itemprop="url" href="${url}"><div itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">Gnature</span><link itemprop="url" href="https://kraskivtsvet.ru/brands"></div><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="priceCurrency" content="RUB"><meta itemprop="price" content="2470"><meta itemprop="availability" content="https://schema.org/InStock"><link itemprop="url" href="${url}"></div></details>`;
  return { html, title, products: [], groundText: stripPriceHtml(html), url, entry: { title: 'Gnature 245' }, unit: { value: 'м²' } };
}

test('official Gnature selects the least price per litre from live literal variants, retaining unknown VAT', () => {
  for (const [series, price] of [['245', '44370'], ['280', '47950']]) {
    const source = official(series), offer = extractSupplierOffer(source);
    assert(offer); assert.equal(offer.price, price); assert.equal(offer.unit, 'шт');
    assert.equal(offer.evidenceAttributes.volumeLitres, '10'); assert.equal(offer.vatIncluded, null); assert.equal(offer.taxStatus, 'not-stated'); assert.equal(offer.retailPrice, true);
    assert(source.html.includes(offer.evidenceQuote));
  }
});

test('official Gnature cannot accept unrelated, unavailable, conditional or disabled prices', () => {
  for (const alter of [
    p => { p.products[0].offers.availability = 'https://schema.org/OutOfStock'; },
    p => { p.products[0].offers.minimumOrderQuantity = 10; },
    p => { p.products[0].offers.valueAddedTaxIncluded = false; },
    p => { p.products[0].brand.name = 'Other'; },
    p => { p.html = p.html.replace('<button>В корзину', '<button disabled>В корзину'); },
    p => { p.html = p.html.replace('Доставка заказов с сайта действует по Москве и МО.', 'Доставка только по Екатеринбургу.'); },
    p => { p.html = p.html.replace('self.__next_f.push(', 'executeUntrustedCode('); },
    p => { p.entry.title = 'Gnature 280'; },
  ]) { const input = official(); alter(input); assert.equal(extractSupplierOffer(input), null); }
});

test('Kraski v Tsvet binds visible retail price and stock to native primary microdata, SKU and physical volume', () => {
  const offer = extractSupplierOffer(retailer()); assert(offer);
  assert.equal(offer.price, '2470'); assert.equal(offer.unit, 'шт'); assert.equal(offer.vatIncluded, null); assert.equal(offer.taxStatus, 'not-stated');
  assert.equal(offer.retailPrice, true); assert.equal(offer.evidenceAttributes.sourceSku, '245_03'); assert.equal(offer.evidenceAttributes.volumeLitres, '0.375');
});

test('retailer metadata cannot replace contradictory visible price, stock, cart, tax, SKU or region', () => {
  for (const [before, after] of [
    ['data-value="2470.0000"', 'data-value="2350.0000"'], ['sku__availability--true', 'sku__availability--false'],
    ['id="button-cart"', 'disabled id="button-cart"'], ['prod_id_quantity[13983]" value="1"', 'prod_id_quantity[13983]" value="10"'],
    ['content="245_03"', 'content="280_03"'], ['г. Москва,', 'г. Екатеринбург,'],
  ]) { const input = retailer(); input.html = input.html.replace(before, after); assert.equal(extractSupplierOffer(input), null); }
});

test('GNature discovery uses current canonical product links rather than catalog prices', async () => {
  const cache = createMaterialPriceCatalogs();
  const found = await cache.findCandidates('gnature.ru', { title: 'Gnature 245' }, { fetch: async url => {
    assert.equal(url, 'https://gnature.ru/catalog');
    return '<a href="/catalog/tverdoe-maslo-245">Подробнее</a><a href="/catalog/maslo-dlya-fasada-280">Подробнее</a><a href="https://evil.example/catalog/tverdoe-maslo-245">Other</a>';
  } });
  assert.deepEqual(found.map(value => value.url), ['https://gnature.ru/catalog/tverdoe-maslo-245']);
});
