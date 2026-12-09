const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

const url = 'https://stalkrepej.ru/catalog/setka-metallicheskaya/setka-otsinkovannaya-rulon/setka_svarnaya_yacheyka_6kh6mm_rulon_1kh10_m_tolshchina_0_6_mm_gost_otsinkovannaya_ot_gryzunov/';
const title = 'Сетка сварная, ячейка 6х6мм (рулон 1х10 м) толщина 0,6 мм ГОСТ , оцинкованная от грызунов';
const wanted = 'Сетка сварная 6х6 мм 0.6 мм оцинкованная рулон 1х10 м';
const address = 'Южная улица, 7Б, посёлок Кардо-Лента, городской округ Мытищи, Московская область';
const entry = { type: 'material', title: wanted, priceTracking: { matchTitle: wanted, sourceUrls: [url] } };

function plain(html) {
  return stripPriceHtml(html).replace(/&#(x[\da-f]+|\d+);/giu, (original, value) => String.fromCodePoint(/^x/iu.test(value) ? parseInt(value.slice(1), 16) : Number(value)))
    .replaceAll('&nbsp;', ' ').replaceAll('&quot;', '"').replaceAll('&amp;', '&').replace(/\s+/gu, ' ').trim();
}
function prepared(html) { return { html, url, title, products: [], groundText: plain(html), entry, unit: { value: 'шт.' } }; }
function fixture() {
  const nativeItem = JSON.stringify({ IBLOCK_ID: 26, ID: 12528, NAME: title, DETAIL_PAGE_URL: new URL(url).pathname }).replaceAll('"', '&quot;');
  const viewedItem = JSON.stringify({ ID: 12528, PRODUCT_ID: 12528, IBLOCK_ID: 26, NAME: title, DETAIL_PAGE_URL: new URL(url).pathname,
    CATALOG_MEASURE_NAME: 'шт', PRICE: { PRICEOLD: 1654, PRICE: 1654, CURRENCY: 'RUB' }, IS_OFFER: 'N', WITH_OFFERS: 'N' });
  const properties = [['Ширина (мм)', '1000'], ['Диаметр проволоки', '0,6 мм'], ['Покрытие', 'Оцинкованные'], ['Кол-во в ул.', '10 м.кв.'], ['Ячейка', '6х6']]
    .map(([name, value]) => `<div class="properties__item js-prop-replace visible-by-block-presence__condition"><div class="properties__title properties__item--inline js-prop-title">${name}</div><div class="properties__hr properties__item--inline">&mdash;</div><div class="properties__value color_222 properties__item--inline js-prop-value">${value}</div></div>`).join('');
  const html = `<html><head><title>Купить ${title} — 1&nbsp;426 &#8381; | СтальКрепеж</title><link rel="canonical" href="${url}"></head><body>
    <h1 id="pagetitle" class="switcher-title">${title}</h1>
    <div class="product-container detail element_1 clearfix" itemscope itemtype="http://schema.org/Product">
      <div class="catalog-detail"><div class="catalog-detail__top-info"><meta itemprop="name" content="${title}"><link itemprop="url" href="${url}">
        <meta itemprop="description" content="Сварная сетка с ячейкой 6х6 мм, рулон 1х10 м, толщина 0,6 мм, оцинкованная от грызунов по ГОСТ."><meta itemprop="sku" content="12528"></div>
        <div class="grid-list__item char-side visible-by-block-presence"><div class="properties properties__container js-offers-prop font_14" data-visible_prop_count="5">${properties}</div></div>
        <div class="catalog-detail__buy-block catalog-detail__cell-block" itemprop="offers" itemscope itemtype="http://schema.org/AggregateOffer" data-id="12528" data-item="${nativeItem}">
          <link itemprop="availability" href="http://schema.org/InStock"><link itemprop="url" href="${url}">
          <div class="catalog-detail__price"><div class="price color_222"><div class="price__new"><span class="price__new-val font_24"> 1&nbsp;654 &#8381;/<span>шт</span><meta itemprop="price" content="1654"><meta itemprop="priceCurrency" content="RUB"></span></div></div></div>
          <div class="catalog-detail__cart"><span class="btn to_cart animate-load js-item-action" data-action="basket" data-id="12528" data-ratio="1" data-float_ratio="1" data-quantity="1" data-max="9489283" data-bakset_div="bx_basket_div_12528">В корзину</span>
          <div class="in_cart"><div class="counter"><input type="text" value="1" class="counter__count"></div></div></div>
        </div><div class="catalog-detail__forms"><span class="catalog-detail__pseudo-link status-container color_222 instock" data-state="instock"><span class="js-replace-status status-icon instock">Есть в наличии</span></span></div>
        <p>Цена действительна только для интернет-магазина и может отличаться от цен в розничных магазинах.</p>
      </div>
    </div><footer><div class="footer__info">
      <div class="footer__phone"><div class="phones__dropdown"><div class="address__text"> ${address}<br></div></div></div>
      <div class="footer__address"><div class="address"><div class="address__text"> ${address}<br></div></div></div>
    </div></footer>
    <script>if (typeof JViewed === 'function') { JViewed.get().addProduct(12528, ${viewedItem} ); }</script>
    </body></html>`;
  return prepared(html);
}
function changed(before, after, all = false) {
  const page = fixture(); assert.ok(page.html.includes(before), before);
  return prepared(all ? page.html.replaceAll(before, after) : page.html.replace(before, after));
}

test('one physical galvanized mesh roll uses the current exact1654 retail price rather than stale SEO1426, with numeric HTML-entity grounding', () => {
  const page = fixture(), found = extractSupplierOffer(page); assert.ok(found);
  assert.equal(found.price, '1654'); assert.match(found.unit, /^шт\.?$/u); assert.equal(found.conversion, undefined);
  assert.equal(found.vatIncluded, null); assert.equal(found.taxStatus, 'not-stated'); assert.equal(found.condition, 'new');
  assert.equal(found.inStock, true); assert.equal(found.currency, 'RUB'); assert.equal(found.retailPrice, true);
  assert.equal(found.region, 'Московская область'); assert.ok(page.groundText.includes(found.evidenceQuote));
  assert.ok(found.evidenceQuote.includes('1 654') || found.evidenceQuote.includes('1654'));
  assert.equal(extractSupplierOffer(changed('— 1&nbsp;426 &#8381;', '— 2&nbsp;999 &#8381;')).price, '1654');
});

test('current visible price, native price/currency/stock and the same-SKU item payload cannot disagree', () => {
  for (const [before, after] of [
    ['1&nbsp;654 &#8381;', '1&nbsp;426 &#8381;'], ['itemprop="price" content="1654"', 'itemprop="price" content="1426"'],
    ['itemprop="priceCurrency" content="RUB"', 'itemprop="priceCurrency" content="USD"'],
    ['http://schema.org/InStock', 'http://schema.org/OutOfStock'], ['Есть в наличии', 'Нет в наличии'],
    ['data-state="instock"', 'data-state="outofstock"'], ['itemprop="sku" content="12528"', 'itemprop="sku" content="12529"'],
    ['&quot;ID&quot;:12528', '&quot;ID&quot;:12529'], ['&quot;NAME&quot;:&quot;', '&quot;NAME&quot;:&quot;Другой товар '],
    ['"PRICE":1654', '"PRICE":1426'], ['"CATALOG_MEASURE_NAME":"шт"', '"CATALOG_MEASURE_NAME":"м2"'],
    ['"CURRENCY":"RUB"', '"CURRENCY":"USD"'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, before + ' -> ' + after);
});

test('one-roll retail cart has explicit physical unit, one-piece quantities, active controls and correct SKU', () => {
  for (const [before, after] of [
    ['&#8381;/<span>шт</span>', '&#8381;/<span>м²</span>'], ['&#8381;/<span>шт</span>', '&#8381;/<span>10 шт</span>'],
    ['data-ratio="1"', 'data-ratio="10"'], ['data-float_ratio="1"', 'data-float_ratio="10"'], ['data-quantity="1"', 'data-quantity="10"'],
    ['data-max="9489283"', 'data-max="0"'], ['class="counter__count"', 'class="counter__count" min="10"'],
    ['value="1" class="counter__count"', 'value="10" class="counter__count"'],
    ['data-action="basket" data-id="12528"', 'data-action="basket" data-id="12529"'],
    ['data-action="basket"', 'data-action="basket" disabled'], ['data-action="basket"', 'data-action="basket" aria-disabled="true"'],
    ['data-action="basket"', 'data-action="basket" hidden'], ['data-action="basket"', 'data-action="basket" style="display:none"'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, after);
});

test('mesh cell, wire thickness, galvanization and physical roll dimensions remain exact primary identity facts', () => {
  const page = fixture();
  for (const [before, after] of [['6х6мм', '10х10мм'], ['1х10 м', '1х15 м'], ['0,6 мм', '0,5 мм'], ['оцинкованная', 'неоцинкованная'], ['Сетка сварная', 'Сетка тканая']]) {
    assert.equal(extractSupplierOffer(changed(before, after, true)), null, after);
  }
  for (const matchTitle of [wanted.replace('6х6', '10х10'), wanted.replace('0.6', '0.5'), wanted.replace('1х10', '1х15'), wanted.replace('оцинкованная', 'неоцинкованная')]) {
    assert.equal(extractSupplierOffer({ ...page, entry: { ...entry, priceTracking: { matchTitle } } }), null, matchTitle);
  }
  for (const [before, after] of [['>1000</div>', '>1500</div>'], ['>0,6 мм</div>', '>0,5 мм</div>'],
    ['>Оцинкованные</div>', '>Неоцинкованные</div>'], ['>10 м.кв.</div>', '>15 м.кв.</div>'], ['>6х6</div>', '>10х10</div>']]) {
    assert.equal(extractSupplierOffer(changed(before, after)), null, 'Contradictory literal primary property: ' + after);
  }
});

test('canonical page, primary SKU scope and regional source proof cannot borrow facts from other products or hidden elements', () => {
  const page = fixture();
  for (const [before, after] of [
    ['<h1 id="pagetitle"', '<h1 hidden id="pagetitle"'], ['class="product-container detail', 'hidden class="product-container detail'],
    ['class="price__new-val font_24"', 'hidden class="price__new-val font_24"'],
    ['class="catalog-detail__buy-block', 'hidden class="catalog-detail__buy-block'],
    ['<link rel="canonical" href="' + url, '<link rel="canonical" href="https://stalkrepej.ru/other/'],
    ['class="footer__address"><div class="address"><div class="address__text"> ' + address,
      'class="footer__address"><div class="address"><div class="address__text"> Санкт-Петербург, Невский проспект'],
    ['class="footer__address"', 'hidden class="footer__address"'],
    ['</body>', '<h1 id="pagetitle">Другой товар</h1></body>'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, after);
  assert.equal(extractSupplierOffer({ ...page, url: url + '?variant=other' }), null);
  assert.equal(extractSupplierOffer({ ...page, url: url.replace('stalkrepej.ru', 'stalkrepej.ru.evil.example') }), null);
  const withoutPrice = changed('<meta itemprop="price" content="1654">', '');
  const unrelated = withoutPrice.html.replace('</body>', '<div><meta itemprop="price" content="1654"></div></body>');
  assert.equal(extractSupplierOffer(prepared(unrelated)), null, 'A price elsewhere cannot fill a missing primary field');
});

test('conditional prices, minimum orders, explicit VAT exclusion and used stock fail closed throughout the primary buy area', () => {
  for (const extra of ['Без НДС', 'НДС не включен', 'Минимальный заказ 10 рулонов', 'Минимальная сумма заказа 10000 руб',
    'Цена при покупке 10 шт.', 'Оптовая цена', 'Только для юридических лиц', 'Только для дилеров', 'Только для участников', 'Цена по карте', 'Цена по купону', 'Цена с промокодом',
    'Под заказ', 'Уточните цену', 'Состояние: Б/у', 'Восстановленный товар', 'Витринный образец']) {
    assert.equal(extractSupplierOffer(changed('<div class="catalog-detail__cart">', `<p>${extra}</p><div class="catalog-detail__cart">`)), null, extra);
  }
  for (const extra of ['<meta itemprop="valueAddedTaxIncluded" content="false">', '<link itemprop="itemCondition" href="http://schema.org/UsedCondition">',
    '<meta itemprop="minimumOrderQuantity" content="10">', '<meta itemprop="eligibleQuantity" content="10">', '<meta itemprop="referenceQuantity" content="10">',
    '<meta itemprop="validForMemberTier" content="gold">', '<meta itemprop="lowPrice" content="1500">']) {
    assert.equal(extractSupplierOffer(changed('<div class="catalog-detail__cart">', extra + '<div class="catalog-detail__cart">')), null, extra);
  }
});

test('parallel same-product price specifications cannot contradict native current price, currency, availability or unrestricted new retail condition', () => {
  for (const contradiction of [{ price: '1500' }, { availability: 'http://schema.org/OutOfStock' }, { priceCurrency: 'USD' }, { itemCondition: 'http://schema.org/UsedCondition' },
    { valueAddedTaxIncluded: false }, { minimumOrderQuantity: '10' }, { eligibleQuantity: '10' }, { validForMemberTier: 'gold' }]) {
    for (const place of ['product', 'offer', 'specification']) {
      const page = fixture(); const product = { '@type': 'Product', name: title, url,
        offers: { '@type': 'Offer', url, price: '1654', priceCurrency: 'RUB', availability: 'http://schema.org/InStock' } };
      if (place === 'product') Object.assign(product, contradiction);
      if (place === 'offer') Object.assign(product.offers, contradiction);
      if (place === 'specification') product.offers.priceSpecification = [contradiction];
      page.products = [product]; assert.equal(extractSupplierOffer(page), null, place + ': ' + JSON.stringify(contradiction));
    }
  }
});

test('full Sources verifies current numeric-entity one-roll price without AI, area division or stale SEO quote', async () => {
  const page = fixture();
  const sources = createMaterialPriceSources({ fetchPage: async fetched => { assert.equal(fetched, url); return { url, html: page.html }; },
    extract: async () => assert.fail('Exact primary stock/SKU/current price must not need AI') });
  const result = await sources.findOffers(entry, page.unit, { sourceDomains: [], minSources: 1 });
  assert.equal(result.offers.length, 1, JSON.stringify(result.diagnostics)); assert.equal(result.offers[0].price, '1654.00');
  assert.match(result.offers[0].unit, /^шт\.?$/u); assert.equal(result.offers[0].conversion.factor, '1');
  assert.equal(result.offers[0].conversion.quantityPerSourceUnit, '1'); assert.equal(result.offers[0].conversion.sourcePrice, '1654');
  assert.equal(result.offers[0].conversion.supplierUnit, 'шт.'); assert.equal(result.offers[0].vatIncluded, null);
  assert.equal(result.diagnostics.pages[0].extraction.method, 'supplier_adapter');
});
