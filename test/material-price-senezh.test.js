const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSupplierOffer } = require('../src/services/materialPriceSupplierAdapters');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { stripPriceHtml } = require('../src/utils/materialPriceHtml');

const url = 'https://www.tovar-stroy.ru/product/senezh-antiseptik-10-kg/';
const family = 'https://www.tovar-stroy.ru/strojtelnye-materialy/senezh-zaschita-drevesiny/senezh-antiseptik-konservirujuschij-trudnovymyvaemyj-v-tjazhelyh-uslovijah-ekspluatatsii/';
const familyName = 'Сенеж Антисептик (консервирующий трудновымываемый в тяжелых условиях эксплуатации)';
const title = 'Сенеж Антисептик 10 кг';
const entry = { type: 'material', title: 'Сенеж антисептик трудновымываемый для древесины в тяжелых условиях эксплуатации',
  priceTracking: { matchTitle: 'Сенеж антисептик', packageSizeValue: '10', packageSizeUnits: ['кг', 'л'], sourceUrls: [url] } };

function fixture() {
  const html = `<html><head><title>${title} купить в Москве, цена в интернет-магазине Tovar-Stroy.ru</title></head><body>
    <div class="bread-crumbs"><a href="${family}">${familyName}</a></div><h1>${title}</h1>
    <div class="product-item product-full" itemscope itemtype="http://schema.org/Product"><meta itemprop="name" content="${title}">
    <div class="bying_blok" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
      <div class="price">Цена: <span id="tovar_form_price36219">1&nbsp;396.00</span> руб.</div>
      <meta itemprop="price" content="1396.00.00"><meta itemprop="priceCurrency" content="RUB">
      <link itemprop="availability" href="http://schema.org/InStock"><link itemprop="url" href="${url}">
      <div class="nalichie_status nalichie-yes">В наличии</div>
      <input type="text" name="colvo36219" value="1"><div class="amount__count">шт.</div>
      <button class="button button-buy" onclick="add_item_to_basket('36219', '${title}', '1396.00', 'tovar_form', 'шт.');">В корзину</button>
    </div></div></body></html>`;
  return { html, title, url, products: [], groundText: stripPriceHtml(html).replaceAll('&nbsp;', ' ').replace(/\s+/gu, ' ').trim(), entry, unit: { value: 'шт.' } };
}
function changed(before, after) {
  const page = fixture(); page.html = page.html.replace(before, after);
  page.groundText = stripPriceHtml(page.html).replaceAll('&nbsp;', ' ').replace(/\s+/gu, ' ').trim();
  return page;
}

test('Senezh exact 10 kg primary retail price binds visible amount to one-item cart without repairing malformed SEO price', () => {
  const offer = extractSupplierOffer(fixture()); assert(offer);
  assert.equal(offer.price, '1396.00'); assert.equal(offer.unit, 'шт.'); assert.equal(offer.vatIncluded, null);
  assert.equal(offer.taxStatus, 'not-stated'); assert.equal(offer.retailPrice, true); assert.equal(offer.region, 'Москва');
  assert.equal(offer.evidenceAttributes.sourceSku, '36219'); assert.equal(offer.evidenceAttributes.packageMassKg, '10');
  assert.equal(offer.evidenceAttributes.publishedSchemaPrice, '1396.00.00'); assert.equal(offer.evidenceAttributes.familyUrl, family);
});

test('Senezh never borrows a category card, another family, package, SKU or cart price', () => {
  for (const [before, after] of [
    [familyName, familyName.replace('Сенеж Антисептик', 'Сенеж Био')],
    ['itemtype="http://schema.org/Product"', 'itemtype="http://schema.org/ItemList"'],
    ['1&nbsp;396.00', '696.00'], ["'1396.00', 'tovar_form'", "'1397.00', 'tovar_form'"],
    ["('36219',", "('36220',"], ['name="colvo36219" value="1"', 'name="colvo36219" value="10"'],
    ['content="1396.00.00"', 'content="1999.00"'], ['В наличии', 'Нет в наличии'],
    ['class="button button-buy"', 'class="button button-buy" disabled'],
  ]) assert.equal(extractSupplierOffer(changed(before, after)), null, before);
  const page = fixture(); page.url = family; assert.equal(extractSupplierOffer(page), null);
  const wrongMass = fixture(); wrongMass.html = wrongMass.html.replaceAll('10 кг', '5 кг'); wrongMass.title = title.replace('10 кг', '5 кг');
  assert.equal(extractSupplierOffer(wrongMass), null);
});

test('Senezh explicit VAT exclusion, conditional or used offers stay rejected', () => {
  for (const extra of ['Без НДС', 'Цена при покупке 10 шт.', 'Оптовая цена', 'Товар б/у',
    '<meta itemprop="valueAddedTaxIncluded" content="false">', '<link itemprop="itemCondition" href="https://schema.org/UsedCondition">',
    '<meta itemprop="eligibleQuantity" content="10">', '<meta itemprop="minimumOrderQuantity" content="2">',
    '<meta itemprop="referenceQuantity" content="10">', '<meta itemprop="validForMemberTier" content="gold">']) {
    assert.equal(extractSupplierOffer(changed('Цена: ', extra + ' Цена: ')), null, extra);
  }
  assert.equal(extractSupplierOffer(changed('<div class="bying_blok"', '<p>Минимальный заказ 2 канистры</p><div class="bying_blok"')), null);
  for (const outsideOffer of ['Состояние: Б/у', 'Восстановленный товар', 'Витринный образец', 'Уточните цену у менеджера', 'Цена по запросу']) {
    assert.equal(extractSupplierOffer(changed('<div class="bying_blok"', `<p>${outsideOffer}</p><div class="bying_blok"`)), null, outsideOffer);
  }
  for (const contradiction of [{ valueAddedTaxIncluded: false }, { offers: { priceSpecification: [{ valueAddedTaxIncluded: false }] } },
    { offers: { minimumOrderQuantity: 2 } }, { itemCondition: 'https://schema.org/UsedCondition' },
    { offers: { availability: 'https://schema.org/OutOfStock' } }, { offers: { availability: 'https://schema.org/PreOrder' } },
    { offers: { price: '1250' } }, { offers: { priceSpecification: [{ price: '1250' }] } }, { offers: { priceCurrency: 'USD' } }]) {
    const page = fixture(); page.products = [{ name: title, ...contradiction }]; assert.equal(extractSupplierOffer(page), null);
  }
  const samePrice = fixture(); samePrice.products = [{ name: title, offers: { price: '1396.0', priceCurrency: 'RUB', availability: 'https://schema.org/InStock' } }];
  assert(extractSupplierOffer(samePrice));
});

test('both imported Senezh rows use one confirmed 10 kg container at retail through the complete source pipeline', async () => {
  const p = fixture(), sources = createMaterialPriceSources({ fetchPage: async fetched => { assert.equal(fetched, url); return { url, html: p.html }; } });
  for (const id of ['b46adb9a-045e-4b5a-b5dd-6cc47f7dd256', '3774fd09-588b-484e-b6b3-f1483f6db49e']) {
    const result = await sources.findOffers({ ...entry, id }, p.unit, { sourceDomains: [], minSources: 1 });
    assert.equal(result.offers.length, 1); assert.equal(result.offers[0].price, '1396.00');
    assert.equal(result.offers[0].unit, 'шт.'); assert.equal(result.offers[0].conversion, undefined);
    assert.equal(result.offers[0].evidenceAttributes.physicalItemCount, '1');
  }
});
