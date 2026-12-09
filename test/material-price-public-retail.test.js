const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');
const { normalizeUnit } = require('../src/utils/materialPricePolicy');

const property = (name, value) => `<div itemprop="additionalProperty" itemscope itemtype="http://schema.org/PropertyValue"><span itemprop="name">${name}</span><span itemprop="value">${value}</span></div>`;
function fixture(host = 'timberia.ru', { minimumOrder = host === 'mosfanera.ru' } = {}) {
  const plywood = host === 'mosfanera.ru';
  const url = plywood ? 'https://mosfanera.ru/catalog/fanera-fk/fanera-fk-3-4/fanera-fk-21-mm-1525-1525-3-4/'
    : 'https://timberia.ru/catalog/tssp/tssp-10-mm-3200kh1250-mm-/';
  const title = plywood ? 'Фанера ФК 21 мм 1525х1525 мм 3/4 шлифованная' : 'ЦСП 10 мм 3200х1250 мм';
  const wanted = plywood ? 'Фанера ФК 21 мм 1525х1525 мм сорт 3/4 шлифованная' : 'ЦСП 10х1250х3200 мм, 4 м²';
  const sku = plywood ? '2173' : '4134', price = plywood ? '2240' : '2637', amount = plywood ? '2 240' : '2 637';
  const unit = plywood ? 'шт' : 'лист';
  const specs = plywood ? [['Толщина', '21 мм'], ['Длина, мм', '1525 мм'], ['Ширина, мм', '1525 мм'], ['Марка', 'ФК'], ['Сорт', '3/4'], ['Поверхность', 'шлифованная'], ['Листов в пачке', '21']]
    : [['Тип', 'ЦСП'], ['Толщина, мм', '10'], ['Длина, мм', '3200'], ['Ширина, мм', '1250'], ['Размеры, мм', '3200х1250'], ['Квадратура листа, м2', '4']];
  const html = `<html><head><link rel="canonical" href="${url}"></head><body><h1 id="pagetitle">${title}</h1>
    <div class="product-container catalog_detail" itemscope itemtype="http://schema.org/Product">
      <div class="product-info noffer product-info--type2" id="bx_117848907_${sku}">
        <meta itemprop="name" content="${title}"><link itemprop="url" href="${new URL(url).pathname}"><meta itemprop="sku" content="${sku}">
        <div class="prices_block"><div class="price" data-currency="RUB" data-value="${price}"><span class="price_value">${amount}</span><span class="price_currency">₽</span><span class="price_measure">/${unit}</span></div>
        ${plywood ? '<div class="price-with-nds">Цена указана с учетом НДС 22%</div>' : ''}
        <div class="item-stock" data-id="bx_117848907_${sku}">Есть в наличии</div></div>
        <span itemprop="offers" itemscope itemtype="http://schema.org/Offer"><meta itemprop="price" content="${price}"><meta itemprop="priceCurrency" content="RUB">
          <link itemprop="availability" href="http://schema.org/InStock"><link itemprop="url" href="${new URL(url).pathname}"></span>
        <input id="bx_117848907_${sku}_quantity" name="quantity" value="1">
        <span class="to-cart btn" data-item="${sku}" data-value="${price}" data-currency="RUB" data-ratio="1" data-float_ratio="1" data-quantity="1">В корзину</span>
        <p>Доставка по Москве. Самовывоз со склада.</p>${minimumOrder ? '<div class="price_txt">Минимальная сумма заказа 10000 руб</div>' : ''}
      </div>${specs.map(([name, value]) => property(name, value)).join('')}
    </div></body></html>`;
  return { url, html, title, products: [], groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim(), entry: { type: 'material', title: wanted }, unit: { value: 'шт.' } };
}
function change(page, before, after) {
  assert.ok(page.html.includes(before), before);
  const html = page.html.replace(before, after);
  return { ...page, html, groundText: stripPriceHtml(html).replace(/\s+/gu, ' ').trim() };
}

test('Timberia binds its exact primary microdata price, stock, sheet unit and physical SKU without inventing a source NewCondition/VAT flag', async () => {
  const page = fixture();
  const found = extractSupplierOffer(page);
  assert.ok(found);
  assert.equal(found.price, '2637'); assert.equal(found.unit, 'лист'); assert.equal(normalizeUnit(found.unit), 'шт');
  assert.equal(found.vatIncluded, null); assert.equal(found.taxStatus, 'not-stated'); assert.equal(found.retailPrice, true);
  assert.equal(found.evidenceAttributes.sourceItemCondition, null);
  assert.equal(found.evidenceAttributes.conditionBasis, 'primary-new-retail-sheet-catalog');
  assert.equal(found.evidenceAttributes.nativeSku, '4134');
  assert.equal(found.evidenceAttributes.widthMm, '1250'); assert.equal(found.evidenceAttributes.lengthMm, '3200');
  assert.equal(found.evidenceAttributes.thicknessMm, '10'); assert.equal(found.evidenceAttributes.areaPerPieceM2, '4');
  assert.ok(page.groundText.includes(found.evidenceQuote));
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ url: page.url, html: page.html }),
    extract: async () => assert.fail('Exact native retail microdata must not require model claims') });
  const pipeline = await sources.findOffers({ ...page.entry, priceTracking: { sourceUrls: [page.url] } }, page.unit, { sourceDomains: [], minSources: 1 });
  assert.equal(pipeline.offers.length, 1); assert.equal(pipeline.offers[0].price, '2637');
  assert.equal(normalizeUnit(pipeline.offers[0].unit), 'шт');
  assert.equal(pipeline.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});

test('the observed Mosfanera basket minimum prevents claiming its otherwise real VAT-inclusive sheet price is unconditional', () => {
  const actualShape = fixture('mosfanera.ru');
  assert.equal(extractSupplierOffer(actualShape), null, 'The live page explicitly requires a 10000 RUB order');
  // Validate the same inspected layout if the seller actually removes the restriction.
  const unrestrictedFixture = fixture('mosfanera.ru', { minimumOrder: false });
  const found = extractSupplierOffer(unrestrictedFixture);
  assert.ok(found); assert.equal(found.price, '2240'); assert.equal(found.vatIncluded, true);
  assert.equal(found.taxStatus, 'included'); assert.equal(found.evidenceAttributes.grade, '3/4');
  assert.equal(found.evidenceAttributes.surface, 'шлифованная');
  assert.equal(found.evidenceAttributes.thicknessMm, '21');
  assert.equal(found.unit, 'шт', 'Descriptive inventory pack size21 must not turn a one-sheet price into a pack price');
});

test('current price/unit, native offer, SKU and active one-sheet cart must corroborate each other', () => {
  const page = fixture();
  for (const [before, after] of [
    ['itemprop="price" content="2637"', 'itemprop="price" content="1200"'],
    ['itemprop="priceCurrency" content="RUB"', 'itemprop="priceCurrency" content="USD"'],
    ['data-value="2637"', 'data-value="1200"'],
    ['class="price_value">2 637', 'class="price_value">1 200'],
    ['class="price_currency">₽', 'class="price_currency">USD'],
    ['class="price_measure">/лист', 'class="price_measure">/100 листов'],
    ['class="price_measure">/лист', 'class="price_measure">/м²'],
    ['data-ratio="1"', 'data-ratio="5"'], ['data-float_ratio="1"', 'data-float_ratio="5"'], ['data-quantity="1"', 'data-quantity="5"'],
    ['name="quantity" value="1"', 'name="quantity" value="5"'], ['name="quantity" value="1"', 'name="quantity" value="1" disabled'],
    ['class="to-cart btn"', 'class="to-cart btn disabled"'], ['class="to-cart btn"', 'class="to-cart btn" style="display:none"'],
    ['class="to-cart btn" data-item="4134"', 'class="to-cart btn" data-item="999"'],
    ['itemprop="sku" content="4134"', 'itemprop="sku" content="999"'],
    ['http://schema.org/InStock', 'http://schema.org/OutOfStock'], ['Есть в наличии', 'Нет в наличии'],
    ['data-id="bx_117848907_4134"', 'data-id="bx_117848907_999"'],
    ['Доставка по Москве.', 'Доставка по Казани.'],
  ]) assert.equal(extractSupplierOffer(change(page, before, after)), null, before + ' -> ' + after);
});

test('primary product metadata cannot borrow identity, stock or price from another product or contradict geometry and grade', () => {
  const page = fixture();
  for (const [before, after] of [
    ['rel="canonical" href="' + page.url, 'rel="canonical" href="https://timberia.ru/catalog/other/'],
    ['<meta itemprop="name"', '<meta hidden itemprop="name"'],
    ['<span itemprop="offers"', '<span hidden itemprop="offers"'],
    ['itemprop="url" href="/catalog/tssp/tssp-10-mm-3200kh1250-mm-/"', 'itemprop="url" href="/catalog/tssp/other/"'],
    [property('Ширина, мм', '1250'), property('Ширина, мм', '1200')],
    [property('Толщина, мм', '10'), property('Толщина, мм', '12')],
    [property('Квадратура листа, м2', '4'), property('Квадратура листа, м2', '3.84')],
    ['</body>', '<h1>Другой товар</h1></body>'],
    ['</head>', `<link rel="canonical" href="${page.url}"></head>`],
    ['</body>', `<div class="product-container catalog_detail" itemscope itemtype="http://schema.org/Product"></div></body>`],
  ]) assert.equal(extractSupplierOffer(change(page, before, after)), null, before);
  assert.equal(extractSupplierOffer({ ...page, url: 'https://timberia.ru.evil.example' + new URL(page.url).pathname }), null);
  assert.equal(extractSupplierOffer({ ...page, url: page.url + '?variant=other' }), null);
  for (const title of [page.entry.title.replace('1250', '1200'), page.entry.title.replace('10х', '12х'), page.entry.title + ' другой бренд']) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...page.entry, title } }), null, title);
  }
  const plywood = fixture('mosfanera.ru', { minimumOrder: false });
  assert.equal(extractSupplierOffer(change(plywood, property('Сорт', '3/4'), property('Сорт', '4/4'))), null);
  assert.equal(extractSupplierOffer(change(plywood, property('Поверхность', 'шлифованная'), property('Поверхность', 'нешлифованная'))), null);
});

test('explicit tax exclusions, used stock and price restrictions cannot be overwritten by retail catalog inference', () => {
  const page = fixture();
  for (const extra of ['Без НДС', 'НДС не включен', 'Цена по карте', 'Цена по купону', 'Цена с промокодом',
    'Минимальная сумма заказа 10000 руб', 'Минимальная партия 10 листов', 'Заказ от 5 листов', 'Уточните цену', 'Цена по запросу',
    'Только для юридических лиц', 'Витринный образец', 'Б/у', 'Восстановленная плита']) {
    assert.equal(extractSupplierOffer(change(page, '<p>Доставка по Москве.', `<p>${extra}</p><p>Доставка по Москве.`)), null, extra);
  }
  for (const extra of [
    '<meta itemprop="valueAddedTaxIncluded" content="false">',
    '<link itemprop="itemCondition" href="http://schema.org/UsedCondition">',
    '<link itemprop="itemCondition" href="http://schema.org/RefurbishedCondition">',
    '<meta itemprop="eligibleQuantity" content="5">', '<meta itemprop="validForMemberTier" content="Club">',
    '<meta itemprop="couponCode" content="SALE">', '<meta itemprop="referenceQuantity" content="100">',
  ]) assert.equal(extractSupplierOffer(change(page, '<meta itemprop="price"', extra + '<meta itemprop="price"')), null, extra);
});

test('parallel structured facts for the same primary SKU cannot contradict otherwise complete retail DOM proof', () => {
  const page = fixture();
  const product = { '@type': 'Product', name: page.title, offers: { '@type': 'Offer', price: '2637', priceCurrency: 'RUB',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } };
  assert.ok(extractSupplierOffer({ ...page, products: [product] }));
  for (const patch of [
    { valueAddedTaxIncluded: false }, { itemCondition: 'https://schema.org/UsedCondition' },
    { itemCondition: 'https://schema.org/RefurbishedCondition' }, { availability: 'https://schema.org/OutOfStock' },
    { availability: 'https://schema.org/PreOrder' }, { priceCurrency: 'USD' },
    { price: '2400' }, { validForMemberTier: 'Club' }, { eligibleTransactionVolume: '10000' },
    { priceSpecification: [{ valueAddedTaxIncluded: false }] }, { priceSpecification: [{ couponCode: 'SALE' }] },
  ]) {
    assert.equal(extractSupplierOffer({ ...page, products: [{ ...product, ...patch }] }), null, 'Product ' + JSON.stringify(patch));
    assert.equal(extractSupplierOffer({ ...page, products: [{ ...product, offers: { ...product.offers, ...patch } }] }), null, 'Offer ' + JSON.stringify(patch));
  }
  assert.ok(extractSupplierOffer({ ...page, products: [{ ...product, name: 'Unrelated recommendation', valueAddedTaxIncluded: false }] }),
    'An unrelated recommendation cannot provide or invalidate primary-product evidence');
});
