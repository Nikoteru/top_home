const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const dns = require('node:dns').promises;
const https = require('node:https');
const zlib = require('node:zlib');
const test = require('node:test');
const { createMaterialPriceSources, fetchPublicPage } = require('../src/services/materialPriceSources');
const { materialMatchTitle } = require('../src/utils/materialPricePolicy');

const title = 'ОСБ плита 2500х1250х9мм';
const sourceUrl = 'https://shop.example/product';
const entry = { type: 'material', title, priceTracking: { sourceUrls: [sourceUrl] } };
const unit = { value: 'шт.' };
const settings = { sourceDomains: [] };
const quote = `${title}. Цена 1 234,5678 ₽ за шт.`;
const facts = 'Регион: Московская область. В наличии. Цена с НДС.';
function html(body = quote + ' ' + facts, heading = title, structured = '') {
  return `<html><head><title>${heading}</title>${structured}</head><body><main><h1>${heading}</h1><p>${body}</p></main></body></html>`;
}
function nativeHtml(name, price, priceUnit = 'шт.') {
  const product = { '@type': 'Product', name, unitText: priceUnit, itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price, priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
  } };
  return html('Московская область.', name, `<script type="application/ld+json">${JSON.stringify(product)}</script>`);
}
function offer(changes = {}) {
  return { title, url: 'https://invented.example/never-fetch', supplier: 'Вымышленный поставщик', price: '1234.5678', unit: 'шт.',
    inStock: true, region: 'Придуманное место', vatIncluded: true, condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, ...changes };
}
function mockedHttp(t, responses, answers = () => [{ address: '93.184.216.34', family: 4 }]) {
  const calls = [];
  const lookups = [];
  t.mock.method(dns, 'lookup', async (hostname, options) => { lookups.push(hostname); assert.equal(options.all, true); return answers(hostname); });
  t.mock.method(https, 'request', (url, options, callback) => {
    const request = new EventEmitter();
    const index = calls.length;
    const configured = responses[index] || {};
    const record = { url: String(url), options, destroyed: false };
    calls.push(record);
    request.destroy = () => { record.destroyed = true; };
    request.end = () => queueMicrotask(() => {
      const response = configured.neverEnd ? new Readable({ read() {} }) : Readable.from(configured.chunks || [configured.body || '<p>public page</p>']);
      response.statusCode = configured.status || 200;
      response.headers = { 'content-type': 'text/html; charset=utf-8', ...(configured.headers || {}) };
      callback(response);
    });
    return request;
  });
  return { calls, lookups };
}

test('verified offers retain decimal precision and use the actual fetched URL, supplier and grounded region', async () => {
  const fetched = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { signal }) => { assert.equal(signal.aborted, false); fetched.push(url); return { url, html: html() }; },
    extract: async (page, { signal }) => {
      assert.equal(page.title, title); assert.ok(page.text.includes(quote)); assert.equal(signal.aborted, false);
      return offer();
    },
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].price, '1234.5678');
  assert.equal(result.offers[0].url, sourceUrl);
  assert.equal(result.offers[0].supplier, 'shop.example');
  assert.equal(result.offers[0].region, 'Московская область');
  assert.equal(result.offers[0].verified, true);
  assert.equal(result.offers[0].currency, 'RUB');
  assert.deepEqual(fetched, [sourceUrl], 'A model-supplied URL must never be fetched');
});

test('unstated VAT is accepted only for an exact primary retail offer and cannot be invented by the model', async () => {
  const product = { '@type': 'Product', name: title, url: sourceUrl, itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', url: sourceUrl, price: '1234.5678', priceCurrency: 'RUB', unitText: 'шт.',
    availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition',
  } };
  const body = quote + ' Регион: Московская область. В наличии.';
  const markup = value => html(body, title, `<script type="application/ld+json">${JSON.stringify(value)}</script>`);
  const native = createMaterialPriceSources({ fetchPage: async () => ({ url: sourceUrl, html: markup(product) }) });
  const found = (await native.findOffers(entry, unit, settings)).offers;
  assert.equal(found.length, 1);
  assert.equal(found[0].vatIncluded, null);
  assert.equal(found[0].taxStatus, 'not-stated');
  assert.equal(found[0].retailPrice, true);
  const excluded = structuredClone(product);
  excluded.offers.priceSpecification = [{ valueAddedTaxIncluded: false }];
  const negative = createMaterialPriceSources({ fetchPage: async () => ({ url: sourceUrl, html: markup(excluded) }), extract: async () => offer({ vatIncluded: null, retailPrice: true, taxStatus: 'not-stated' }) });
  assert.deepEqual((await negative.findOffers(entry, unit, settings)).offers, []);
  const invented = createMaterialPriceSources({ fetchPage: async () => ({ url: sourceUrl, html: html(body) }), extract: async () => offer({ vatIncluded: null, retailPrice: true, taxStatus: 'not-stated' }) });
  assert.deepEqual((await invented.findOffers(entry, unit, settings)).offers, []);
});

test('a model cannot hide a used or refurbished Product/Offer behind another NewCondition field', async () => {
  const body = quote + ' Регион: Московская область. В наличии.';
  for (const [productCondition, offerCondition] of [
    ['NewCondition', 'UsedCondition'], ['NewCondition', 'RefurbishedCondition'],
    ['UsedCondition', 'NewCondition'], ['RefurbishedCondition', 'NewCondition'],
  ]) {
    const product = { '@type': 'Product', name: title, url: sourceUrl,
      itemCondition: 'https://schema.org/' + productCondition,
      offers: { '@type': 'Offer', url: sourceUrl, price: '1234.5678', priceCurrency: 'RUB', unitText: 'шт.',
        availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/' + offerCondition } };
    let modelCalls = 0;
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ url: sourceUrl, html: html(body, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      extract: async () => { modelCalls++; return offer({ vatIncluded: null, retailPrice: true, taxStatus: 'not-stated', condition: 'new' }); },
    });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, [], `${productCondition}/${offerCondition}`);
    assert.equal(modelCalls, 1, 'the fallback model claim also undergoes condition validation');
  }
});

test('unstated-VAT retail proof needs native stock for this Offer rather than availability of a recommendation', async () => {
  const product = { '@type': 'Product', name: title, url: sourceUrl, itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', url: sourceUrl, price: '1234.5678', priceCurrency: 'RUB', unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition',
  } };
  const body = quote + ' Регион: Московская область. Рекомендуем другой товар: В наличии.';
  let modelCalls = 0;
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ url: sourceUrl, html: html(body, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => { modelCalls++; return offer({ vatIncluded: null, retailPrice: true, taxStatus: 'not-stated', inStock: true }); },
  });
  assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
  assert.equal(modelCalls, 1);
});

test('source grounding rejects hallucinated quotes, prices, titles, units and commercial facts', async () => {
  const invalid = [
    { changes: { evidenceQuote: 'Несуществующая цена 1 234,5678 ₽ за шт.' } },
    { changes: { price: '9999' } },
    { changes: { price: '9' } }, // A dimension in the title is not a monetary price.
    { changes: { unit: 'м²' } },
    { changes: { title: title + ' другой бренд' } },
    { body: quote + ' ' + facts.replace('В наличии', 'Нет в наличии') },
    { body: quote + ' ' + facts.replace('с НДС', 'без НДС') },
    { body: quote + ' ' + facts.replace('Московская область', 'Тверская область') },
    { changes: { match: false } },
    { changes: { priceKind: 'from' } },
    { body: `${title}. Цена от 1 234,5678 ₽ за шт. ${facts}`, changes: { evidenceQuote: `${title}. Цена от 1 234,5678 ₽ за шт.` } },
    { heading: 'Каталог строительных материалов', body: 'Навигация: ' + quote + ' ' + facts },
    { body: `${title}. Рекомендуем: другой товар. Цена 1 234,5678 ₽ за шт. ${facts}`,
      changes: { evidenceQuote: 'Рекомендуем: другой товар. Цена 1 234,5678 ₽ за шт.' } },
  ];
  for (const candidate of invalid) {
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(candidate.body, candidate.heading) }), extract: async () => offer(candidate.changes) });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, [], JSON.stringify(candidate));
  }
});

test('adversarial small-model outputs cannot invent the wanted grade or override explicit out-of-stock evidence', async () => {
  const wanted = { ...entry, title: 'Цемент М500 50 кг' };
  const actual = 'Цемент М400 25 кг';
  const actualQuote = `${actual}. Цена 1 234,5678 ₽ за шт.`;
  for (const evidenceQuote of [`${wanted.title}. Цена 1 234,5678 ₽ за шт.`, actualQuote]) {
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(actualQuote + ' ' + facts, actual) }),
      extract: async () => offer({ title: wanted.title, evidenceQuote }),
    });
    assert.deepEqual((await sources.findOffers(wanted, unit, settings)).offers, []);
  }
  const unavailable = `${quote} НЕТ В НАЛИЧИИ. Московская область. Цена с НДС.`;
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(unavailable) }),
    extract: async () => offer({ inStock: true, evidenceQuote: unavailable }),
  });
  assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
});

test('JSON-LD direct extraction preserves numeric lexemes and avoids the model when all facts are explicit', async () => {
  const exact = '1234.123456789012345678';
  const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: exact, priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
  } };
  const json = JSON.stringify(product).replace(`"price":"${exact}"`, `"price":${exact}`);
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html('Регион: Московская область.', title, `<script type="application/ld+json">${json}</script>`) }),
    extract: async () => { assert.fail('A fully evidenced JSON-LD offer should not consume a model request'); },
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].price, exact);
  assert.ok(result.offers[0].evidenceQuote.includes(`"price":"${exact}"`));
});

test('a direct target-unit quote is preferred over a dimensional conversion of another published offer', async () => {
  const name = 'Доска строганая 20х150х6000 мм';
  const product = { '@type': 'Product', name, itemCondition: 'https://schema.org/NewCondition', offers: [
    { '@type': 'Offer', price: '870', unitText: 'шт', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true } },
    { '@type': 'Offer', price: '45000', unitText: 'м³', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true } },
  ] };
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html('Москва.', name, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => assert.fail('Complete direct quotes need no model') });
  const result = await sources.findOffers({ ...entry, title: name }, { value: 'м³' }, settings);
  assert.equal(result.offers[0]?.price, '45000');
  assert.equal(result.offers[0]?.conversion, undefined);
});

test('literal primary package proof distinguishes vendor retail pieces from one physical fastener or plate', async () => {
  async function find(name, wanted, price, targetUnit, additionalProperty = []) {
    const product = { '@type': 'Product', name, unitText: 'Штука', additionalProperty, itemCondition: 'https://schema.org/NewCondition', offers: {
      '@type': 'Offer', price, priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
    } };
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html('Москва. Доставка в упаковке.', name, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      extract: async () => assert.fail('Primary literal package facts require no model') });
    return sources.findOffers({ ...entry, title: wanted }, { value: targetUnit }, settings);
  }
  const fastener = await find('Узел Сила 10х150 мм упаковка 50 шт', 'Узел Сила 10х150 мм', '5000', 'шт');
  assert.equal(fastener.offers[0]?.price, '100.00');
  assert.equal(fastener.offers[0]?.conversion.sourceUnit, 'упак');
  assert.equal(fastener.offers[0]?.conversion.supplierUnit, 'Штука');
  assert.equal(fastener.offers[0]?.sourcePackage.supplierUnit, 'Штука');
  const ambiguous = await find('Узел Сила 10х150 мм 50 шт', 'Узел Сила 10х150 мм', '5000', 'шт');
  assert.deepEqual(ambiguous.offers, [], 'Bare bulk counts and unrelated page packaging text do not prove a package price');
  const explicitProperty = await find('Узел Сила 10х150 мм 50 шт', 'Узел Сила 10х150 мм', '5000', 'шт', [{ name: 'Тип упаковки', value: 'Пакет' }]);
  assert.equal(explicitProperty.offers[0]?.price, '100.00');
  const individual = await find('Узел Сила 10х150 мм 1 шт', 'Узел Сила 10х150 мм', '100', 'шт', [{ name: 'Количество штук в упаковке', value: '50' }]);
  assert.equal(individual.offers[0]?.price, '100', 'Inventory package contents cannot turn an explicit one-fastener price into a package price');
  assert.equal(individual.offers[0]?.conversion, undefined);
  const rockwoolName = 'Утеплитель Роквул 100х600х800 мм упаковка 2,88 м² 6 плит';
  const plate = await find(rockwoolName, rockwoolName, '1200', 'шт');
  assert.equal(plate.offers[0]?.price, '200.00', 'Catalog pieces always mean one physical insulation plate');
  const pack = await find(rockwoolName, rockwoolName, '1200', 'упак');
  assert.equal(pack.offers[0]?.price, '1200');
  assert.equal(pack.offers[0]?.conversion, undefined, 'A catalog package keeps its whole-package price');
  assert.equal(pack.offers[0]?.sourcePackage.supplierUnit, 'Штука');
  const membrane = await find('Пароизоляция Изоспан B 35 м²', 'Пароизоляция Изоспан B', '3500', 'м²', [{ name: 'Тип упаковки', value: 'Рулон' }]);
  assert.equal(membrane.offers[0]?.price, '100.00');
  assert.equal(membrane.offers[0]?.conversion.sourceUnit, 'упак');
});

test('package enrichment uses only corroborating primary Product facts and rejects conflicting contents', async () => {
  const name = 'Узел Сила 10х150 мм упаковка 50 шт';
  const product = { '@type': 'Product', name, unitText: 'шт', additionalProperty: [{ name: 'Количество штук в упаковке', value: '6' }], itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: '5000', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
  } };
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html('Москва.', name, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }) });
  const result = await sources.findOffers({ ...entry, title: 'Узел Сила 10х150 мм' }, { value: 'шт' }, settings);
  assert.deepEqual(result.offers, []);
  assert.equal(result.diagnostics.pages[0].extraction.reason, 'UNIT_CONVERSION_NOT_PROVEN');
});

test('model extraction may report an actual piece unit but only verified source geometry can convert its original price', async () => {
  const name = 'Доска строганая 20х150х6000 мм';
  const sourceQuote = `${name}. Цена 870 ₽ за 1 шт.`;
  let requests = 0;
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(sourceQuote + ' ' + facts, name) }),
    extract: async () => { requests++; return offer({ title: name, price: '870', unit: 'шт', evidenceQuote: sourceQuote }); } });
  const result = await sources.findOffers({ ...entry, title: name }, { value: 'м³' }, settings);
  assert.equal(requests, 1);
  assert.equal(result.offers[0]?.price, '48333.33');
  assert.equal(result.offers[0]?.conversion.sourcePrice, '870');
  assert.equal(result.offers[0]?.conversion.sourceUnit, 'шт');
  const incompleteName = 'Доска строганая 20х150 мм';
  const incompleteQuote = `${incompleteName}. Цена 870 ₽ за 1 шт.`;
  const incomplete = createMaterialPriceSources({ fetchPage: async () => ({ html: html(incompleteQuote + ' ' + facts, incompleteName) }),
    extract: async () => offer({ title: incompleteName, price: '870', unit: 'шт', evidenceQuote: incompleteQuote }) });
  const rejected = await incomplete.findOffers({ ...entry, title: incompleteName }, { value: 'м³' }, settings);
  assert.deepEqual(rejected.offers, []);
  assert.equal(rejected.diagnostics.pages[0].extraction.reason, 'UNIT_CONVERSION_NOT_PROVEN');
});

test('model fallback cannot relabel an explicit area or pack price using a piece count elsewhere in the quote', async () => {
  for (const structuredUnit of ['м²', 'упаковка']) {
    for (const location of ['product', 'offer', 'specification', 'referenceQuantity']) {
      const sourceQuote = `${title}. Цена 1 234,5678 ₽ за ${structuredUnit}. 1 шт = 3,125 м².`;
      const product = { '@type': 'Product', name: title, unitText: location === 'product' ? structuredUnit : 'шт.', offers: {
        '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
      } };
      if (location === 'offer') product.offers.unitText = structuredUnit;
      if (location === 'specification') product.offers.priceSpecification.unitText = structuredUnit;
      if (location === 'referenceQuantity') product.offers.priceSpecification.referenceQuantity = { value: '1', unitText: structuredUnit };
      const sources = createMaterialPriceSources({
        fetchPage: async () => ({ html: html(sourceQuote + ' ' + facts, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
        extract: async () => offer({ evidenceQuote: sourceQuote }),
      });
      const result = await sources.findOffers(entry, unit, settings);
      assert.deepEqual(result.offers, [], `${location}: ${structuredUnit}`);
      assert.equal(result.diagnostics.pages[0].extraction.reason, 'UNIT_MISMATCH');
    }
  }
});

test('the selected offer unit overrides a generic product unit and retains exact unit aliases without conversion', async () => {
  for (const sourceUnit of ['шт.', 'штука', 'лист']) {
    for (const location of ['offer', 'specification', 'referenceQuantity']) {
      const product = { '@type': 'Product', name: title, unitText: 'м²', itemCondition: 'https://schema.org/NewCondition', offers: {
        '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
      } };
      if (location === 'offer') product.offers.unitText = sourceUnit;
      if (location === 'specification') product.offers.priceSpecification.unitText = sourceUnit;
      if (location === 'referenceQuantity') product.offers.priceSpecification.referenceQuantity = { value: '1', unitText: sourceUnit };
      const sources = createMaterialPriceSources({
        fetchPage: async () => ({ html: html('Московская область.', title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
        extract: async () => assert.fail('An exact price-specific unit should be verified directly'),
      });
      const result = await sources.findOffers(entry, unit, settings);
      assert.equal(result.offers[0]?.price, '1234.5678', `${location}: ${sourceUnit}`);
      assert.equal(result.offers[0]?.unit, unit.value);
      assert.equal(result.diagnostics.pages[0].extraction.method, 'json-ld');
    }
  }
});

test('a price-adjacent unit or quantity cannot be overridden by incidental units elsewhere in a model quote', async () => {
  for (const [basis, wantedUnit, reason] of [
    ['₽ за м²', 'шт', 'UNIT_MISMATCH'], ['руб/м²', 'шт', 'UNIT_MISMATCH'], ['руб/уп', 'шт', 'UNIT_MISMATCH'],
    ['₽ за 2 шт', 'шт', 'PRICE_BASIS_MISMATCH'], ['руб/0,5 м²', 'м²', 'PRICE_BASIS_MISMATCH'],
  ]) {
    const sourceQuote = `${title}. Цена 1 234,5678 ${basis}. 1 шт = 3,125 м².`;
    const product = { '@type': 'Product', name: title, offers: { '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB',
      availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true } } };
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(sourceQuote + ' ' + facts, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      extract: async () => offer({ unit: wantedUnit, evidenceQuote: sourceQuote }) });
    const result = await sources.findOffers(entry, { value: wantedUnit }, settings);
    assert.deepEqual(result.offers, [], basis);
    assert.equal(result.diagnostics.pages[0].extraction.reason, reason, basis);
  }
  for (const basis of ['₽ за1штуку', 'руб/шт', 'руб/лист']) {
    const sourceQuote = `${title}. Цена 1 234,5678 ${basis}. Площадь листа 3,125 м².`;
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(sourceQuote + ' ' + facts) }),
      extract: async () => offer({ evidenceQuote: sourceQuote }) });
    const result = await sources.findOffers(entry, unit, settings);
    assert.equal(result.offers[0]?.price, '1234.5678', basis);
  }
});

test('price reference quantity must be exactly one while ordinary minimum-order quantity semantics remain separate', async () => {
  for (const referenceQuantity of [{ value: '0.5' }, { minValue: '0.5' }, { maxValue: '0.5' }, { value: '0' }]) {
    const product = { '@type': 'Product', name: title, unitText: 'м²', itemCondition: 'https://schema.org/NewCondition', offers: {
      '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
      priceSpecification: { valueAddedTaxIncluded: true, referenceQuantity: { unitText: 'м²', ...referenceQuantity } },
    } };
    const sourceQuote = `${title}. Цена 1 234,5678 ₽ за м².`;
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(sourceQuote + ' ' + facts, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      extract: async () => offer({ unit: 'м²', evidenceQuote: sourceQuote }) });
    assert.deepEqual((await sources.findOffers(entry, { value: 'м²' }, settings)).offers, [], JSON.stringify(referenceQuantity));
  }
});

test('JSON-LD quantity, membership, coupon and conditional price restrictions cannot become exact offers', async () => {
  const restrictions = [
    { eligibleQuantity: { '@type': 'QuantitativeValue', minValue: '2', unitText: 'шт.' } },
    { eligibleQuantity: { value: '10' } },
    { minimumOrderQuantity: '2' },
    { validForMemberTier: { '@type': 'MemberProgramTier', name: 'Клуб' } },
    { couponCode: 'TEST-ONLY-COUPON' },
    { priceSpecification: { valueAddedTaxIncluded: true, validForMemberTier: 'https://shop.example/club' } },
    { priceSpecification: { valueAddedTaxIncluded: true, priceType: 'https://schema.org/MemberPrice' } },
    { priceSpecification: { valueAddedTaxIncluded: true, name: 'Цена по карте' } },
    { priceSpecification: { valueAddedTaxIncluded: true, referenceQuantity: { value: '100', unitText: 'шт.' } } },
    { priceSpecification: { '@type': 'CompoundPriceSpecification', valueAddedTaxIncluded: true, priceComponent: [{ price: '1' }] } },
  ];
  for (const restriction of restrictions) {
    const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
      '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
      priceSpecification: { valueAddedTaxIncluded: true }, ...restriction,
    } };
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      // Even if the model overlooks the source restriction, grounding must reject it.
      extract: async () => offer(),
    });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, [], JSON.stringify(restriction));
  }
});

test('JSON-LD unconditional single-unit prices remain eligible while an unknown-price member offer cannot use the model fallback', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
    eligibleQuantity: { minValue: '1' }, minimumOrderQuantity: '1',
    priceSpecification: { valueAddedTaxIncluded: true, referenceQuantity: { value: '1', unitText: 'шт.' } },
  } };
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => assert.fail('An unrestricted explicit one-unit price should use JSON-LD directly'),
  });
  assert.equal((await sources.findOffers(entry, unit, settings)).offers.length, 1);
  delete product.offers.price;
  product.offers.validForMemberTier = { name: 'Members' };
  const fallback = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => offer(),
  });
  assert.deepEqual((await fallback.findOffers(entry, unit, settings)).offers, []);
});

test('structured current price prevents selecting a visible old or unrelated price', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.', offers: { '@type': 'Offer', price: '2000.1234', priceCurrency: 'RUB' } };
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }), extract: async () => offer() });
  assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
});

test('JSON-LD collection and category pages are skipped before model extraction', async () => {
  for (const type of ['ItemList', 'CollectionPage', 'SearchResultsPage']) {
    const metadata = { '@type': type, itemListElement: [{ '@type': 'Product', name: title }] };
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(metadata)}</script>`) }),
      extract: async () => assert.fail('A category page must not be sent to the model'),
    });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
  }
});

test('supplier keyword search URLs cannot become product evidence even when cards contain complete Product JSON-LD', async () => {
  const searchUrl = 'https://elka-palka.ru/products?keyword=50';
  const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
  } };
  for (const requestedUrl of [searchUrl, 'https://elka-palka.ru/old-product']) {
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ url: searchUrl, html: html('Московская область.', title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      extract: async () => assert.fail('Search results must not reach model extraction'),
    });
    const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: [requestedUrl] } }, unit, settings);
    assert.deepEqual(result.offers, []);
    assert.equal(result.diagnostics.pages[0].extraction.reason, 'SEARCH_PAGE');
  }
  const skuUrl = 'https://shop.example/product?sku=5460&variant=9';
  const skuSource = createMaterialPriceSources({
    fetchPage: async () => ({ url: skuUrl, html: html('Московская область.', title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => assert.fail('A complete product offer should be verified directly'),
  });
  const skuResult = await skuSource.findOffers({ ...entry, priceTracking: { sourceUrls: [skuUrl] } }, unit, settings);
  assert.equal(skuResult.offers.length, 1);
  assert.equal(skuResult.offers[0].url, skuUrl, 'SKU selection parameters retain product-page semantics');
});

test('an extraction deadline aborts the underlying model request rather than leaving it running', async (t) => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    deadlines.push(milliseconds);
    return originalTimeout(milliseconds === 120000 ? 15 : milliseconds);
  });
  let stopped = false;
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html() }),
    extract: async (page, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { stopped = true; resolve(null); }, { once: true });
    }),
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.deepEqual(result.offers, []);
  assert.match(result.reason, /время/iu);
  assert.equal(stopped, true);
  assert.ok(deadlines.includes(120000));
});

test('main product text precedes large navigation and the extractor receives actual structured products', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.' };
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: `<nav>${'Каталог раздел '.repeat(2000)}</nav>${html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`)}` }),
    extract: async (page) => { assert.ok(page.text.startsWith(title)); assert.ok(page.text.length <= 6200); assert.equal(page.structuredProducts[0].name, title); return offer(); },
  });
  assert.equal((await sources.findOffers(entry, unit, settings)).offers.length, 1);
});

test('DuckDuckGo discovery unwraps links and fetches five suppliers before repeated links from the leading host', async () => {
  const domains = ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru'];
  const urls = [...Array.from({ length: 5 }, (_, index) => `https://petrovich.ru/product-${index}`),
    ...domains.slice(1).map(domain => `https://${domain}/product`)];
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      if (new URL(url).hostname === 'html.duckduckgo.com') return { html: urls.map(target => `<a href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=public">result</a>`).join('') };
      return { url, html: html() };
    }, extract: async () => offer(),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: { query: 'точный запрос' } }, unit, { minSources: 5, sourceDomains: [...domains, 'gostles.ru'] });
  assert.equal(calls.length, 12);
  assert.equal(new URL(calls[2]).searchParams.get('q'), 'точный запрос');
  assert.deepEqual(calls.slice(3, 8), [urls[0], ...urls.slice(5)]);
  assert.deepEqual(calls.slice(8), urls.slice(1, 5), 'Known alternatives still receive a native-price check after the supplier minimum');
  assert.equal(result.offers.length, 5);
  assert.equal(result.diagnostics.counts.verifiedSuppliers, 5);
  calls.length = 0;
  await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  const defaultQuery = new URL(calls.find(url => new URL(url).hostname === 'html.duckduckgo.com')).searchParams.get('q');
  for (const domain of ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru', 'gostles.ru']) assert.ok(defaultQuery.includes('site:' + domain));
  assert.match(defaultQuery, / OR /u);
});

test('failed or empty DuckDuckGo falls back to concise single-supplier Bing RSS without consuming product slots', async () => {
  for (const failed of [true, false]) {
    const calls = [];
    const domains = ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'fifth.example'];
    const urls = Array.from({ length: 10 }, (_, index) => `https://${domains[index % 5]}/product-${index}?delivery=moscow&unit=piece`);
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><link>https://www.bing.com/</link>${urls.map((url, index) =>
      `<item><title>Товар в Московской области</title><link>${index % 2 ? url.replaceAll('&', '&amp;') : `<![CDATA[${url}]]>`}</link></item>`).join('')}
      <item><link>https://petrovich.ru.evil.example/wrong</link></item><item><link>https://127.0.0.1/private</link></item></channel></rss>`;
    const sources = createMaterialPriceSources({
      fetchPage: async (url, options) => {
        calls.push(url);
        const host = new URL(url).hostname;
        if (host === 'html.duckduckgo.com') {
          assert.equal(options.allowRss, false);
          if (failed) throw Object.assign(new Error('HTTP 400'), { code: 'HTTP_STATUS' });
          return { html: '<html><body>No results</body></html>' };
        }
        if (host === 'www.bing.com') {
          assert.equal(options.allowRss, true);
          assert.equal(new URL(url).searchParams.get('format'), 'rss');
          assert.equal(new URL(url).searchParams.get('cc'), 'RU');
          assert.equal(new URL(url).searchParams.get('setlang'), 'ru');
          const query = new URL(url).searchParams.get('q');
          assert.ok(query.includes(materialMatchTitle(entry)));
          assert.equal((query.match(/site:/gu) || []).length, 1);
          assert.ok(!query.includes(' OR '));
          assert.equal(options.allowDomain('www.bing.com'), true);
          assert.equal(options.allowDomain('internal.example'), false);
          return { html: rss };
        }
        assert.equal(options.allowRss, undefined);
        return { url, html: html() };
      },
      extract: async () => offer(),
    });
    const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: domains, minSources: 5 });
    assert.equal(calls.length, 16);
    assert.deepEqual(calls.filter(url => domains.includes(new URL(url).hostname)), urls);
    assert.equal(result.offers.length, 5);
    assert.equal(result.diagnostics.counts.searchPages, 6);
    assert.equal(result.diagnostics.counts.productPages, 10);
    assert.equal(result.diagnostics.searches[0].status, failed ? 'error' : 'ok');
    assert.ok(result.offers.every((item) => item.region === 'Московская область'));
  }
});

test('RSS discovery rejects DTDs/entities and filters non-supplier URLs without resolving external content', async () => {
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      return { html: new URL(url).hostname === 'html.duckduckgo.com' ? '<html>No results</html>'
        : '<!DOCTYPE rss [<!ENTITY leaked SYSTEM "file:///private">]><rss><channel><item><link>&leaked;</link></item></channel></rss>' };
    },
    extract: async () => assert.fail('An entity reference must not produce a product page'),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: ['petrovich.ru'] });
  assert.deepEqual(result.offers, []);
  assert.equal(calls.length, 2);
  assert.ok(result.diagnostics.searches.slice(1).every(item => item.reason === 'RSS_FORMAT'));
  assert.ok(calls.every((url) => /^https:\/\/(?:html.duckduckgo.com|www.bing.com)\//u.test(url)));
});

test('nonempty unverified discovery triggers supplier fallback and shortening never changes the required product identity', async () => {
  const wantedTitle = title + ' (для устройства чернового пола)';
  const wanted = { ...entry, title: wantedTitle, priceTracking: {} };
  const domains = ['petrovich.ru', 'lemanapro.ru'];
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.hostname === 'html.duckduckgo.com') return { html: domains.map(domain => `<a href="https://${domain}/unrelated">result</a>`).join('') };
      if (parsed.hostname === 'www.bing.com') {
        const query = parsed.searchParams.get('q');
        assert.ok(query.includes(materialMatchTitle(entry)), 'Dimensions stay in concise discovery');
        assert.ok(!query.includes('чернового'), 'A usage note is omitted only in discovery');
        const domain = domains.find(value => query.includes('site:' + value));
        return { html: `<rss><channel><item><link>https://${domain}/correct</link></item></channel></rss>` };
      }
      const heading = parsed.pathname === '/correct' ? wantedTitle : 'ОСБ плита 2500х1250х12мм';
      return { html: html(`${heading}. Цена 1 234,5678 ₽ за шт. ${facts}`, heading) };
    },
    extract: async (page) => {
      assert.equal(page.entry.title, wantedTitle);
      return offer({ title: page.title, evidenceQuote: `${page.title}. Цена 1 234,5678 ₽ за шт.` });
    },
  });
  const result = await sources.findOffers(wanted, unit, { sourceDomains: domains });
  assert.equal(result.offers.length, 2);
  assert.ok(result.offers.every(item => item.title === wantedTitle));
  assert.equal(wanted.title, wantedTitle);
  assert.equal(result.diagnostics.pages.filter(item => item.extraction.reason === 'PRODUCT_MISMATCH').length, 2);
  assert.equal(result.diagnostics.counts.searchPages, 3);
  assert.equal(result.diagnostics.counts.productPages, 4);
  assert.ok(new URL(calls[0]).searchParams.get('q').includes(materialMatchTitle(wanted)));
});

test('product-page and search-page caps remain separate and candidate retries are fair between suppliers', async () => {
  const domains = ['first.example', 'second.example', 'third.example', 'fourth.example', 'fifth.example'];
  const urls = domains.flatMap(domain => Array.from({ length: 6 }, (_, index) => `https://${domain}/product-${index}`));
  const fetched = [];
  const sources = createMaterialPriceSources({
    search: async () => urls,
    fetchPage: async (url) => { fetched.push(url); return { html: html() }; },
    extract: async () => offer({ evidenceQuote: 'An invented quote that must fail grounding' }),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: domains });
  assert.equal(fetched.length, 10);
  assert.deepEqual(fetched.slice(0, 5).map(url => new URL(url).hostname), domains);
  assert.deepEqual(fetched.slice(5).map(url => new URL(url).hostname), domains);
  assert.equal(result.diagnostics.counts.searchPages, 1);
  assert.equal(result.diagnostics.counts.productPages, 10);
  assert.equal(result.diagnostics.exhausted.productPages, true);
  assert.ok(result.diagnostics.pages.every(page => page.extraction.reason === 'QUOTE_NOT_GROUNDED'));
});

test('a full primary candidate queue cannot suppress a newly discovered supplier fallback product', async () => {
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'html.duckduckgo.com') return { html: Array.from({ length: 10 }, (_, index) => `<a href="https://supplier.example/wrong-${index}">result</a>`).join('') };
      if (parsed.hostname === 'www.bing.com') return { html: '<rss><channel><item><link>https://supplier.example/correct</link></item></channel></rss>' };
      return { html: html(undefined, parsed.pathname === '/correct' ? title : 'ОСБ плита 2500х1250х12мм') };
    },
    extract: async (page) => offer({ title: page.title }),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: ['supplier.example'] });
  assert.equal(result.offers.length, 1);
  assert.equal(result.diagnostics.counts.productPages, 6);
  assert.ok(result.diagnostics.candidates.some(item => item.status === 'superseded'));
  assert.equal(result.offers[0].url, 'https://supplier.example/correct');
});

test('concise canonical identity is explicit and still requires the exact dimensions and requested price unit', async () => {
  const wanted = { ...entry, title: title + ' (длинное назначение из сметы)', priceTracking: { sourceUrls: [sourceUrl], matchTitle: title } };
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html() }), extract: async () => offer() });
  const result = await sources.findOffers(wanted, unit, settings);
  assert.equal(result.offers.length, 1);
  for (const [heading, sourceUnit] of [['ОСБ плита 2500х1250х12мм', 'шт.'], [title, 'м²']]) {
    const invalid = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(undefined, heading) }),
      extract: async () => offer({ title: heading, unit: sourceUnit }),
    });
    assert.deepEqual((await invalid.findOffers(wanted, unit, settings)).offers, []);
  }
});

test('discovery records engine failures, caches unavailable engines and rejects unsafe candidates before fetching', async () => {
  const domains = Array.from({ length: 10 }, (_, index) => `supplier${index}.example`);
  let requests = 0;
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      requests++;
      if (new URL(url).hostname === 'html.duckduckgo.com') return { html: '<a href="https://127.0.0.1/p">unsafe</a><a href="https://unrelated.example/p">unrelated</a>' };
      throw Object.assign(new Error('Offline'), { code: 'HTTP_STATUS' });
    },
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: domains });
  assert.equal(requests, 2);
  assert.equal(result.diagnostics.counts.searchPages, 2);
  assert.equal(result.diagnostics.counts.productPages, 0);
  assert.equal(result.diagnostics.exhausted.searchPages, false);
  assert.deepEqual(result.diagnostics.candidates.map(item => item.reason), ['UNSAFE_URL', 'SOURCE_DOMAIN']);
  assert.ok(result.diagnostics.searches.slice(1).every(item => item.engine === 'bing' && ['HTTP_STATUS', 'ENGINE_UNAVAILABLE_CACHED'].includes(item.reason)));
  assert.ok(result.diagnostics.searches.some(item => item.status === 'skipped' && item.cached));
});

test('available but empty engines still obey the seven-page discovery budget', async () => {
  let requests = 0;
  const sources = createMaterialPriceSources({ fetchPage: async url => {
    requests++;
    return { html: new URL(url).hostname === 'html.duckduckgo.com' ? '<html>No results</html>' : '<rss><channel/></rss>' };
  } });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: Array.from({ length: 10 }, (_, index) => `supplier${index}.example`) });
  assert.equal(requests, 7);
  assert.equal(result.diagnostics.counts.searchPages, 7);
  assert.equal(result.diagnostics.exhausted.searchPages, true);
});

test('external engine fallback shares a configurable wall-clock budget across all supplier queries', async t => {
  let now = 100000;
  let requests = 0;
  t.mock.method(Date, 'now', () => now);
  const sources = createMaterialPriceSources({ timingPolicy: { engineTimeoutMs: 3000, engineBudgetMs: 6000 }, fetchPage: async url => {
    requests++;
    now += 3500;
    return { html: new URL(url).hostname === 'html.duckduckgo.com' ? '<html>No results</html>' : '<rss><channel/></rss>' };
  } });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: Array.from({ length: 10 }, (_, index) => `supplier${index}.example`) });
  assert.equal(requests, 2);
  assert.equal(result.diagnostics.counts.searchPages, 2);
});

test('one transient network or 429/5xx failure can recover once without weakening price verification', async () => {
  for (const failure of [
    { code: 'TIMEOUT' }, { code: 'ECONNRESET' }, { code: 'HTTP_STATUS', httpStatus: 429 }, { code: 'HTTP_STATUS', httpStatus: 503 },
  ]) {
    let calls = 0;
    const sources = createMaterialPriceSources({ timingPolicy: { retryDelayMs: 0 }, fetchPage: async () => {
      if (++calls === 1) throw Object.assign(new Error('Transient'), failure);
      return { html: html() };
    }, extract: async () => offer() });
    const result = await sources.findOffers(entry, unit, settings);
    assert.equal(calls, 2, JSON.stringify(failure));
    assert.equal(result.offers.length, 1);
    const diagnostics = result.diagnostics.pages[0].fetch;
    assert.equal(diagnostics.attempts, 2);
    assert.deepEqual(diagnostics.attemptDetails.map(attempt => attempt.status), ['error', 'ok']);
    assert.equal(diagnostics.attemptDetails[0].reason, failure.code);
    assert.equal(diagnostics.attemptDetails[0].httpStatus, failure.httpStatus);
    assert.ok(diagnostics.elapsedMs >= 0);
  }
});

test('retry cap is two attempts; forbidden, CAPTCHA, invalid-content and oversized failures never retry', async () => {
  for (const failure of [
    { code: 'TIMEOUT', calls: 2 }, { code: 'HTTP_STATUS', httpStatus: 403, calls: 1 },
    { code: 'HTTP_STATUS', httpStatus: 404, calls: 1 }, { code: 'CAPTCHA', calls: 1 },
    { code: 'CONTENT_TYPE', calls: 1 }, { code: 'BODY_LIMIT', calls: 1 },
    { code: 'HTTP_STATUS', httpStatus: 429, retryAfterMs: 999999, calls: 1 },
  ]) {
    let calls = 0;
    const sources = createMaterialPriceSources({ timingPolicy: { retryDelayMs: 0 }, fetchPage: async () => {
      calls++; throw Object.assign(new Error('Failure'), failure);
    }, extract: async () => assert.fail('Failed pages cannot be extracted') });
    const result = await sources.findOffers(entry, unit, settings);
    assert.equal(calls, failure.calls, JSON.stringify(failure));
    assert.deepEqual(result.offers, []);
    assert.equal(result.diagnostics.pages[0].fetch.attempts, failure.calls);
  }
});

test('one timed-out shop does not mislabel successfully fetched but mismatched pages as a total timeout', async () => {
  for (const available of [false, true]) {
    const sources = createMaterialPriceSources({ timingPolicy: { retryDelayMs: 0 }, fetchPage: async url => {
      if (available && url === 'https://other.example/product') return { url, html: html('Другой товар', 'Цемент М500') };
      throw Object.assign(Error('Shop timeout'), { code: 'TIMEOUT' });
    }, extract: async () => assert.fail('A different product cannot be extracted') });
    const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: [sourceUrl, 'https://other.example/product'] } }, unit, settings);
    assert.deepEqual(result.offers, []);
    if (available) {
      assert.match(result.reason, /В доступных страницах не подтверждено/iu);
      assert.match(result.reason, /Часть остальных источников/iu);
      assert.doesNotMatch(result.reason, /^Источники не ответили/iu);
    } else assert.equal(result.reason, 'Источники не ответили в установленное время.');
  }
});

test('HTTP error status precedes content parsing and a retried HTTPS request rechecks and pins public DNS', async t => {
  const transport = mockedHttp(t, [
    { status: 503, headers: { 'content-type': 'image/png', 'retry-after': '0' }, body: 'Unavailable' },
    { body: html() },
  ]);
  const sources = createMaterialPriceSources({ timingPolicy: { retryDelayMs: 0 }, extract: async () => offer() });
  const result = await sources.findOffers(entry, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.deepEqual(transport.lookups, ['shop.example', 'shop.example']);
  assert.equal(transport.calls.length, 2);
  assert.equal(result.diagnostics.pages[0].fetch.attemptDetails[0].httpStatus, 503);
  for (const { options } of transport.calls) {
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    const address = await new Promise((resolve, reject) => options.lookup('shop.example', {}, (failure, value) => failure ? reject(failure) : resolve(value)));
    assert.equal(address, '93.184.216.34');
  }
});

test('abort during retry preparation retains verified partial offers and starts no second request', async () => {
  const controller = new AbortController();
  let failingCalls = 0;
  const sources = createMaterialPriceSources({ fetchPage: async url => {
    if (new URL(url).hostname === 'first.example') return { html: html() };
    failingCalls++;
    queueMicrotask(() => controller.abort());
    throw Object.assign(new Error('Transient'), { code: 'ECONNRESET' });
  }, extract: async () => offer() });
  await assert.rejects(sources.findOffers({ ...entry, priceTracking: { sourceUrls: ['https://first.example/product', 'https://second.example/product'] } }, unit, settings,
    { signal: controller.signal }), failure => {
    assert.equal(failure.name, 'AbortError');
    assert.equal(failure.offers.length, 1);
    return true;
  });
  assert.equal(failingCalls, 1);
});

test('material deadline aborts an active page and prevents retry beyond the total budget', async () => {
  let calls = 0, aborted = false;
  const sources = createMaterialPriceSources({ timingPolicy: { materialTimeoutMs: 20, requestTimeoutMs: 100, retryDelayMs: 0 }, fetchPage: async (url, { signal }) => {
    calls++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true; reject(Object.assign(new Error('Stopped'), { name: 'AbortError' }));
    }, { once: true }));
  } });
  await assert.rejects(sources.findOffers(entry, unit, settings), failure => {
    assert.equal(failure.code, 'TIMEOUT');
    assert.equal(failure.diagnostics.pages[0].fetch.status, 'aborted');
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(aborted, true);
});

test('elapsed material deadline is enforced even before the abort timer callback runs', async t => {
  let now=1000,calls=0;
  t.mock.method(Date,'now',()=>now);
  const sources=createMaterialPriceSources({timingPolicy:{materialTimeoutMs:20,requestTimeoutMs:100},fetchPage:async()=>{
    calls++;now=1021;return {html:html()};
  },extract:async()=>assert.fail('Expired material must not start model extraction')});
  await assert.rejects(sources.findOffers(entry,unit,settings),failure=>{
    assert.equal(failure.code,'TIMEOUT');
    assert.equal(failure.diagnostics.pages[0].fetch.status,'aborted');
    return true;
  });
  assert.equal(calls,1);
});

test('injected A/B timing budgets let a slow valid page succeed without changing extraction rules', async () => {
  async function probe(requestTimeoutMs) {
    const sources = createMaterialPriceSources({ timingPolicy: { requestTimeoutMs, retryDelayMs: 0 }, fetchPage: async (url, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve({ html: html() }); }, 12);
      const stop = () => { clearTimeout(timer); reject(Object.assign(new Error('Deadline'), { name: 'AbortError' })); };
      signal.addEventListener('abort', stop, { once: true });
    }), extract: async () => offer() });
    return sources.findOffers(entry, unit, settings);
  }
  const old = await probe(2), longer = await probe(100);
  assert.deepEqual(old.offers, []);
  assert.equal(old.diagnostics.pages[0].fetch.attempts, 2);
  assert.equal(longer.offers.length, 1);
  assert.equal(longer.diagnostics.pages[0].fetch.attempts, 1);
});

test('transient and forbidden engine cooldowns expire separately and cached failures are not reported as fresh timeouts', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  for (const [failure, firstCalls, recoveryDelay] of [[{ code: 'TIMEOUT' }, 4, 61], [{ code: 'HTTP_STATUS', httpStatus: 403 }, 2, 301]]) {
    let calls = 0;
    const sources = createMaterialPriceSources({ timingPolicy: { transientCooldownMs: 60, blockedCooldownMs: 300, retryDelayMs: 0 }, fetchPage: async () => {
      calls++; throw Object.assign(new Error('Unavailable'), failure);
    } });
    const discover = () => sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: ['supplier.example'] });
    await discover();
    assert.equal(calls, firstCalls);
    const cached = await discover();
    assert.equal(calls, firstCalls);
    assert.ok(cached.diagnostics.searches.every(search => search.status === 'skipped' && search.reason === 'ENGINE_UNAVAILABLE_CACHED' && search.attempts === 0));
    assert.match(cached.reason, /не полностью/iu);
    assert.doesNotMatch(cached.reason, /не ответили в установленное время/iu);
    now += 61;
    if (failure.httpStatus === 403) { await discover(); assert.equal(calls, firstCalls); now += recoveryDelay; }
    await discover();
    assert.equal(calls, firstCalls * 2);
  }
});

test('cached supplier-catalog timeouts remain distinguishable from a new failed page request', async () => {
  const sources = createMaterialPriceSources({ timingPolicy: { retryDelayMs: 0 }, fetchPage: async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/osb' || parsed.pathname === '/category/osb-plity/') throw Object.assign(new Error('Catalog timeout'), { code: 'TIMEOUT' });
    return { html: parsed.hostname === 'www.bing.com' ? '<rss><channel/></rss>' : '<html>No results</html>' };
  } });
  const discover = () => sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: ['elka-palka.ru', 'gostles.ru'] });
  const fresh = await discover();
  assert.ok(fresh.diagnostics.searches.some(record => record.engine === 'catalog' && record.status === 'error' && record.reason === 'TIMEOUT'));
  const cached = await discover();
  assert.ok(cached.diagnostics.searches.filter(record => record.engine === 'catalog').every(record => record.reason === 'CATALOG_UNAVAILABLE_CACHED' && record.cachedReason === 'TIMEOUT' && record.attempts === 0));
  assert.match(cached.reason, /не полностью/iu);
  assert.doesNotMatch(cached.reason, /не ответили в установленное время/iu);
});

test('all prior verified suppliers are fetched fresh even after two independent prices suppress external discovery', async () => {
  const fetched = [];
  const previousSources = ['https://first.example/product', 'https://second.example/product', 'https://third.example/product'];
  const sources = createMaterialPriceSources({
    fetchPage: async url => { fetched.push(url); return { html: nativeHtml(title, String(1500 - fetched.length * 100)) }; },
    search: async () => assert.fail('Two reverified suppliers already satisfy the source requirement'),
    extract: async () => assert.fail('Native facts need no model'),
  });
  const original = { ...entry, priceTracking: {} };
  const result = await sources.findOffers(original, unit, { sourceDomains: ['first.example', 'second.example', 'third.example'] }, { previousSources });
  assert.deepEqual(fetched, previousSources);
  assert.equal(result.offers.length, 3);
  assert.equal(result.offers[2].price, '1200', 'The cheaper third prior source still participates in comparison');
  assert.equal(result.diagnostics.counts.searchPages, 0);
  assert.deepEqual(original.priceTracking, {});
});

test('one- and two-source settings still compare all supplied/prior prices fairly, including a cheaper same-shop alternative', async () => {
  const first = 'https://first.example/expensive', second = 'https://second.example/product';
  const repeat = 'https://first.example/cheaper', third = 'https://third.example/product';
  const prices = new Map([[first, '4000'], [second, '3500'], [repeat, '2500'], [third, '2800']]);
  for (const minSources of [1, 2]) {
    const fetched = [];
    const sources = createMaterialPriceSources({
      fetchPage: async url => { fetched.push(url); return { html: nativeHtml(title, prices.get(url)) }; },
      search: async () => assert.fail('Enough verified suppliers must suppress optional external search'),
      extract: async () => assert.fail('Native comparison must not start a model request'),
    });
    const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: [first, second] } }, unit,
      { minSources, sourceDomains: ['first.example', 'second.example', 'third.example'] }, { previousSources: [repeat, third] });
    assert.deepEqual(fetched, [first, second, third, repeat], 'Each shop gets its first slot before another page from the same shop');
    assert.equal(result.offers.length, 4);
    assert.equal(result.offers.find(value => value.url === repeat)?.price, '2500');
    assert.equal(result.diagnostics.counts.verifiedSuppliers, 3);
  }
});

test('the verified-source minimum suppresses model fallback while remaining supplied pages still receive native checks', async () => {
  const urls = ['https://first.example/product', 'https://second.example/product', 'https://third.example/product'];
  const fetched = [];
  const sources = createMaterialPriceSources({
    fetchPage: async url => { fetched.push(url); return { html: url === urls[2] ? html() : nativeHtml(title, '1234') }; },
    extract: async () => assert.fail('Optional comparisons must not spend a model request after native prices satisfy the minimum'),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: urls } }, unit, settings);
  assert.deepEqual(fetched, urls);
  assert.equal(result.offers.length, 2);
  assert.equal(result.diagnostics.pages[2].extraction.method, 'json-ld');
});

test('all supported native catalogs are compared after the minimum, with a new shop before same-shop alternatives', async () => {
  const name = 'Доска обрезная 50х200х6000 1 сорт';
  const explicit = ['https://elka-palka.ru/known', 'https://gostles.ru/product/known/'];
  const alternatives = ['https://elka-palka.ru/alternative-a', 'https://elka-palka.ru/alternative-b', 'https://gostles.ru/product/alternative/'];
  const cheapest = 'https://emwoody.ru/shop/board/';
  const prices = new Map([[explicit[0], '40000'], [explicit[1], '39000'], [alternatives[0], '38000'],
    [alternatives[1], '37000'], [alternatives[2], '36000'], [cheapest, '28000']]);
  for (const minSources of [1, 2]) {
    const products = [], catalogs = [];
    const sources = createMaterialPriceSources({ fetchPage: async url => {
      const parsed = new URL(url);
      assert.ok(['elka-palka.ru', 'gostles.ru', 'emwoody.ru'].includes(parsed.hostname), 'The native catalog comparison must not invoke an external engine');
      if (parsed.pathname === '/obreznaya-doska') {
        catalogs.push(parsed.hostname);
        return { html: alternatives.slice(0, 2).map(href => `<a href="${href}" title="${name}" class="cover_box with_hover"></a>`).join('') };
      }
      if (parsed.pathname === '/category/doska-obreznaya-gost/') {
        catalogs.push(parsed.hostname);
        return { html: `<a href="${alternatives[2]}">${name}</a>` };
      }
      if (parsed.pathname === '/wp-json/wc/store/v1/products') {
        catalogs.push(parsed.hostname);
        return { html: JSON.stringify([{ name, permalink: cheapest }]) };
      }
      assert.ok(prices.has(url), url);
      products.push(url);
      return { html: nativeHtml(name, prices.get(url), 'м³') };
    }, extract: async () => assert.fail('All current native prices are independently grounded without a model') });
    const result = await sources.findOffers({ type: 'material', title: name, priceTracking: { sourceUrls: explicit } },
      { value: 'м³' }, { minSources, sourceDomains: ['elka-palka.ru', 'gostles.ru', 'emwoody.ru'] });
    assert.deepEqual(catalogs, ['elka-palka.ru', 'gostles.ru', 'emwoody.ru']);
    assert.deepEqual(products, [...explicit, cheapest, alternatives[0], alternatives[2], alternatives[1]]);
    assert.equal(result.offers.length, 6);
    assert.equal(result.offers.find(value => value.url === cheapest)?.price, '28000', 'A cheaper third native shop cannot be skipped after two prices');
    assert.equal(result.offers.find(value => value.url === alternatives[1])?.price, '37000', 'A verified shop can still have a cheaper matching SKU');
  }
});

test('five supplied product URLs do not disable supported native catalog comparisons', async () => {
  const explicit = Array.from({ length: 5 }, (_, i) => `https://manual${i}.example/product`);
  const cheapest = 'https://emwoody.ru/shop/board/';
  const products = [];
  const sources = createMaterialPriceSources({ fetchPage: async url => {
    if (new URL(url).pathname === '/wp-json/wc/store/v1/products') return { html: JSON.stringify([{ name: title, permalink: cheapest }]) };
    products.push(url);
    return { html: nativeHtml(title, url === cheapest ? '900' : '1200') };
  }, extract: async () => assert.fail('Native product facts need no model') });
  const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: explicit } }, unit, { sourceDomains: ['emwoody.ru'] });
  assert.deepEqual(products, [...explicit, cheapest]);
  assert.equal(result.offers.length, 6);
  assert.equal(result.offers[5].price, '900');
});

test('previous source hints obey the current custom allowlist while manual source URLs retain explicit semantics', async () => {
  const manualUrl = 'https://manual.example/product';
  const allowedUrl = 'https://current.example/product';
  const retiredUrl = 'https://retired.example/product';
  const deceptiveUrl = 'https://current.example.evil.example/product';
  const fetched = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { allowDomain }) => {
      fetched.push(url);
      assert.equal(allowDomain('retired.example'), url === manualUrl, 'Only the manually supplied URL keeps explicit domain semantics');
      return { html: html() };
    },
    search: async () => assert.fail('Manual plus currently allowed previous source already satisfy the source requirement'),
    extract: async () => offer(),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: [manualUrl] } }, unit,
    { sourceDomains: ['current.example'] }, { previousSources: [retiredUrl, deceptiveUrl, allowedUrl] });
  assert.deepEqual(fetched, [manualUrl, allowedUrl]);
  assert.equal(result.offers.length, 2);
  for (const url of [retiredUrl, deceptiveUrl]) {
    assert.ok(result.diagnostics.candidates.some(candidate => candidate.origin === 'previous' && candidate.url === url && candidate.reason === 'SOURCE_DOMAIN'));
  }
});

test('several stale previous suppliers cannot suppress discovery of new suppliers', async () => {
  let searches = 0;
  const previousSources = Array.from({ length: 5 }, (_, index) => `https://old${index}.example/product`);
  const sources = createMaterialPriceSources({
    fetchPage: async url => {
      if (new URL(url).hostname.startsWith('old')) throw Object.assign(new Error('Unavailable'), { code: 'HTTP_STATUS' });
      return { html: html() };
    },
    search: async () => { searches++; return ['https://first.example/product', 'https://second.example/product']; },
    extract: async () => offer(),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit,
    { sourceDomains: [...previousSources.map(url => new URL(url).hostname), 'first.example', 'second.example'] }, { previousSources });
  assert.equal(searches, 1);
  assert.equal(result.offers.length, 2);
});

test('catalog discovery finds multiple unbound SKUs in both shops before any external engine and caches only index links', async () => {
  const sizes = ['50х200х6000', '50х150х6000', '25х100х6000'];
  const names = sizes.map(size => `Доска обрезная ${size} 1 сорт`);
  const indexCalls = [];
  const productCalls = [];
  const sources = createMaterialPriceSources({ fetchPage: async (url, options) => {
    const parsed = new URL(url);
    assert.ok(['elka-palka.ru', 'gostles.ru'].includes(parsed.hostname), 'Catalogs must finish before engines');
    if (parsed.pathname === '/sitemap-shop.xml') {
      throw Object.assign(new Error('Sitemap unavailable; category must work independently'), { code: 'HTTP_STATUS', httpStatus: 503 });
    }
    if (parsed.pathname === '/obreznaya-doska' || parsed.pathname === '/category/doska-obreznaya-gost/') {
      assert.equal(options.allowDomain('evil.' + parsed.hostname), false);
      indexCalls.push(url);
      return { html: names.map((name, index) => parsed.hostname === 'elka-palka.ru'
        ? `<a href="/board-${index}" title="${name}" class="cover_box with_hover"></a>`
        : `<a href="/product/board-${index}/">${name}</a>`).join('') };
    }
    const index = Number(parsed.pathname.match(/board-(\d+)/u)?.[1]);
    assert.ok(Number.isInteger(index));
    productCalls.push(url);
    const product = { '@type': 'Product', name: names[index], unitText: 'м3', itemCondition: 'https://schema.org/NewCondition', offers: {
      '@type': 'Offer', price: '21350', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
    } };
    return { html: html('Московская область', names[index], `<script type="application/ld+json">${JSON.stringify(product)}</script>`) };
  }, extract: async () => assert.fail('Verified product JSON-LD needs no model') });
  for (const name of names) {
    const result = await sources.findOffers({ type: 'material', title: name, priceTracking: {} }, { value: 'м³' }, { sourceDomains: ['elka-palka.ru', 'gostles.ru'] });
    assert.equal(result.offers.length, 2);
    assert.ok(result.diagnostics.searches.every(item => item.engine === 'catalog'));
  }
  assert.equal(indexCalls.length, 2);
  assert.equal(productCalls.length, 6, 'Product facts and prices must be checked afresh for every SKU');
});

test('scoped provider aborts and model timeouts keep partial verified offers and do not claim a network failure', async () => {
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html() }), extract: async page => {
    if (new URL(page.url).hostname === 'first.example') return offer();
    throw Object.assign(new Error('Local model timeout'), { name: 'AbortError' });
  } });
  const result = await sources.findOffers({ ...entry, priceTracking: { sourceUrls: ['https://first.example/product', 'https://second.example/product'] } }, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.equal(result.diagnostics.pages[1].extraction.reason, 'MODEL_TIMEOUT');
  const unavailable = createMaterialPriceSources({ fetchPage: async () => ({ html: html() }), extract: async () => { throw Object.assign(new Error('Unavailable'), { code: 'MODEL_UNAVAILABLE' }); } });
  const empty = await unavailable.findOffers(entry, unit, settings);
  assert.match(empty.reason, /модель Ollama недоступна/iu);
});

test('an explicitly mismatching product is rejected before optional model extraction', async () => {
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(undefined, 'ОСБ плита 2500х1250х12мм') }),
    extract: async () => assert.fail('A model cannot override proven wrong dimensions') });
  const result = await sources.findOffers(entry, unit, settings);
  assert.deepEqual(result.offers, []);
  assert.equal(result.diagnostics.pages[0].extraction.reason, 'PRODUCT_MISMATCH');
});

test('Elka own search discovers verified product cards using section dimensions and excludes navigation and foreign links', async () => {
  const wantedTitle = 'Доска строганая 50 х 200 х 6000 мм';
  const wanted = { ...entry, title: wantedTitle, priceTracking: {} };
  const productQuote = `${wantedTitle}. Цена 1 234,5678 ₽ за шт.`;
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url, options) => {
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.hostname === 'html.duckduckgo.com') throw Object.assign(new Error('Unavailable'), { code: 'HTTP_STATUS' });
      assert.equal(parsed.hostname, 'elka-palka.ru');
      if (parsed.pathname === '/products') {
        assert.equal(parsed.searchParams.get('keyword'), '50х200');
        assert.equal(options.allowDomain('elka-palka.ru'), true);
        assert.equal(options.allowDomain('www.elka-palka.ru'), true);
        assert.equal(options.allowDomain('evil.elka-palka.ru'), false);
        return { html: `<a href="/nav">navigation</a><a href="/search?q=wood" class="cover_box with_hover">search</a>
          <a href="https://evil.example/foreign" class="cover_box with_hover">foreign</a>
          <a href="https://127.0.0.1/private" class="cover_box with_hover">unsafe</a>
          <a href="doska-stroganaya-50-200" title="Доска строганая 50 х 200 мм" class="cover_box with_hover"><img src="board.jpg"></a>` };
      }
      assert.equal(parsed.pathname, '/doska-stroganaya-50-200');
      return { html: html(productQuote + ' ' + facts, wantedTitle) };
    },
    extract: async () => offer({ title: wantedTitle, evidenceQuote: productQuote }),
  });
  const result = await sources.findOffers(wanted, unit, { sourceDomains: ['elka-palka.ru'] });
  assert.equal(result.offers.length, 1);
  assert.equal(calls.length, 4);
  assert.equal(result.diagnostics.searches[2].engine, 'supplier');
  assert.equal(result.diagnostics.counts.productPages, 1);
  assert.ok(result.diagnostics.candidates.every(item => !item.url?.includes('evil.example')));
});

test('Elka own search failure retains a bounded Bing fallback and never treats search cards as price evidence', async () => {
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.hostname === 'html.duckduckgo.com') return { html: '<html>No results</html>' };
      if (parsed.hostname === 'elka-palka.ru') return { url: 'https://evil.example/redirected', html: html() };
      assert.equal(parsed.hostname, 'www.bing.com');
      return { html: '<rss><channel/></rss>' };
    },
    extract: async () => assert.fail('Search results never prove a product price'),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, { sourceDomains: ['elka-palka.ru'] });
  assert.deepEqual(result.offers, []);
  assert.equal(calls.length, 4);
  assert.equal(result.diagnostics.searches[0].reason, 'SOURCE_DOMAIN');
  assert.equal(result.diagnostics.searches[2].reason, 'SOURCE_DOMAIN');
  assert.equal(result.diagnostics.searches[3].engine, 'bing');
  assert.equal(result.diagnostics.counts.productPages, 0);
});

test('an injected search remains one bounded operation and does not invoke a default search fallback', async () => {
  let searches = 0;
  const sources = createMaterialPriceSources({ search: async () => { searches++; return []; }, fetchPage: async () => assert.fail('Default search must not run') });
  assert.deepEqual((await sources.findOffers({ ...entry, priceTracking: {} }, unit, {})).offers, []);
  assert.equal(searches, 1);
});

test('RSS search cancellation reaches its active HTTPS fetch', async () => {
  const controller = new AbortController();
  let searchAborted = false;
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { signal, allowRss }) => {
      if (!allowRss) throw new Error('DDG unavailable');
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => { searchAborted = true; resolve({ html: '<rss><channel/></rss>' }); }, { once: true });
        queueMicrotask(() => controller.abort());
      });
    },
  });
  await assert.rejects(sources.findOffers({ ...entry, priceTracking: {} }, unit, {}, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(searchAborted, true);
});

test('an entry deadline exposes partial search and page diagnostics while preserving timeout cancellation', async () => {
  const controller = new AbortController();
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ html: html() }), { once: true });
      queueMicrotask(() => controller.abort(new DOMException('Entry deadline', 'TimeoutError')));
    }),
  });
  await assert.rejects(sources.findOffers(entry, unit, settings, { signal: controller.signal }), (failure) => {
    assert.equal(failure.code, 'TIMEOUT');
    assert.equal(failure.diagnostics.counts.productPages, 1);
    assert.equal(failure.diagnostics.pages[0].fetch.status, 'aborted');
    assert.equal(failure.diagnostics.pages[0].fetch.reason, 'TIMEOUT');
    assert.deepEqual(failure.offers, []);
    return true;
  });
});

test('XML response content is accepted only with the explicit RSS permission', async (t) => {
  const rss = '<rss><channel><item><link>https://petrovich.ru/product</link></item></channel></rss>';
  const transport = mockedHttp(t, [
    { body: rss, headers: { 'content-type': 'text/xml; charset=utf-8' } },
    { body: rss, headers: { 'content-type': 'text/xml; charset=utf-8' } },
  ]);
  await assert.rejects(fetchPublicPage('https://www.bing.com/search?format=rss&q=test'), { code: 'CONTENT_TYPE' });
  const page = await fetchPublicPage('https://www.bing.com/search?format=rss&q=test', { allowRss: true });
  assert.equal(page.html, rss);
  assert.match(transport.calls[1].options.headers.Accept, /rss\+xml/u);
});

test('configured discovery domains are enforced while explicit public source URLs are limited to five', async () => {
  const fetched = [];
  const sources = createMaterialPriceSources({
    search: async () => ['https://lemanapro.ru.evil.example/p', 'https://vseinstrumenti.ru/p', 'http://petrovich.ru/p', 'https://127.0.0.1/p', 'https://petrovich.ru:8443/p', 'https://petrovich.ru@evil.example/p'],
    fetchPage: async url => { fetched.push(url); return { url, html: html() }; }, extract: async () => offer(),
  });
  await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  assert.deepEqual(fetched, ['https://vseinstrumenti.ru/p']);
  fetched.length = 0;
  await sources.findOffers({ ...entry, priceTracking: { sourceUrls: Array.from({ length: 9 }, (_, i) => `https://custom.example/product-${i}`) } }, unit, settings);
  assert.equal(fetched.length, 5);
});

test('CAPTCHA pages are skipped without model extraction or challenge bypass, including discovery challenges', async () => {
  let extracts = 0;
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html('Подтвердите, что вы не робот') }), extract: async () => { extracts++; return offer(); } });
  const result = await sources.findOffers(entry, unit, settings);
  assert.deepEqual(result.offers, []); assert.match(result.reason, /CAPTCHA/u); assert.equal(extracts, 0);
  const discovered = await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  assert.deepEqual(discovered.offers, []); assert.match(discovered.reason, /CAPTCHA/u);
});

test('injected overlarge pages, unsafe final redirects and search result pages are not extracted', async () => {
  for (const raw of [{ html: 'a'.repeat(1024 * 1024 + 1) }, { url: 'https://169.254.169.254/metadata', html: html() }, { url: 'https://shop.example/search?q=material', html: html() }]) {
    let extracts = 0;
    const sources = createMaterialPriceSources({ fetchPage: async () => raw, extract: async () => { extracts++; return offer(); } });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []); assert.equal(extracts, 0);
  }
});

test('public HTTPS fetch rejects private, link-local, reserved, credentialed and non-HTTPS destinations before connecting', async (t) => {
  const transport = mockedHttp(t, []);
  for (const url of ['http://example.com/', 'file:///etc/passwd', 'https://localhost/', 'https://10.0.0.1/', 'https://127.0.0.1/', 'https://2130706433/',
    'https://0x7f000001/', 'https://169.254.169.254/', 'https://172.16.0.1/', 'https://192.168.1.1/', 'https://100.100.100.200/',
    'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[fc00::1]/', 'https://[fe80::1]/', 'https://example.com:8443/', 'https://user:pass@example.com/']) {
    await assert.rejects(fetchPublicPage(url), { code: 'UNSAFE_URL' }, url);
  }
  assert.deepEqual(transport.calls, []); assert.deepEqual(transport.lookups, []);
});

test('DNS answers are checked at every redirect and a mixed public/private DNS answer is rejected', async (t) => {
  const transport = mockedHttp(t, [{ status: 302, headers: { location: 'https://private.example/product' } }], hostname => [{ address: hostname === 'private.example' ? '10.1.2.3' : '93.184.216.34', family: 4 }]);
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'PRIVATE_ADDRESS' });
  assert.equal(transport.calls.length, 1); assert.deepEqual(transport.lookups, ['shop.example', 'private.example']);
});

test('HTTPS connects using the pinned public DNS answer, with TLS verification and no shared connection pool', async (t) => {
  const transport = mockedHttp(t, [{ body: html() }], () => [{ address: '93.184.216.34', family: 4 }]);
  const page = await fetchPublicPage(sourceUrl);
  assert.equal(page.url, sourceUrl); assert.equal(transport.lookups.length, 1);
  const { options } = transport.calls[0]; assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
  assert.deepEqual(await new Promise((resolve, reject) => options.lookup('shop.example', { all: true }, (err, values) => err ? reject(err) : resolve(values))), [{ address: '93.184.216.34', family: 4 }]);
});

test('a hostname resolving to any private or reserved IPv4/IPv6 address is never requested', async (t) => {
  let answers = [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.10', family: 4 }];
  const transport = mockedHttp(t, [], () => answers);
  for (const blocked of [answers, [{ address: '::ffff:127.0.0.1', family: 6 }], [{ address: '2001:db8::1', family: 6 }]]) {
    answers = blocked; await assert.rejects(fetchPublicPage(sourceUrl), { code: 'PRIVATE_ADDRESS' });
  }
  assert.equal(transport.calls.length, 0);
});

test('streamed, advertised and decompressed bodies are bounded to one megabyte', async (t) => {
  mockedHttp(t, [
    { body: Buffer.alloc(1024 * 1024 + 1) },
    { headers: { 'content-length': String(1024 * 1024 + 1) } },
    { body: zlib.gzipSync(Buffer.alloc(1024 * 1024 + 1)), headers: { 'content-encoding': 'gzip' } },
  ]);
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'BODY_LIMIT' });
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'BODY_LIMIT' });
  await assert.rejects(fetchPublicPage(sourceUrl), error => ['BODY_LIMIT', 'ERR_BUFFER_TOO_LARGE'].includes(error.code));
});

test('request and extraction abort signals reach the underlying work, and pre-aborted checks do no work', async (t) => {
  let fetched = 0;
  const already = new AbortController(); already.abort();
  const unused = createMaterialPriceSources({ fetchPage: async () => { fetched++; return html(); } });
  await assert.rejects(unused.findOffers(entry, unit, settings, { signal: already.signal }), { name: 'AbortError' }); assert.equal(fetched, 0);
  const transport = mockedHttp(t, [{ neverEnd: true }]);
  const controller = new AbortController();
  const checking = fetchPublicPage(sourceUrl, { signal: controller.signal });
  while (!transport.calls.length) await Promise.resolve();
  controller.abort(); await assert.rejects(checking, { name: 'AbortError' }); assert.equal(transport.calls[0].destroyed, true);
  let modelAborted = false;
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html() }), extract: async (page, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { modelAborted = true; reject(Object.assign(new Error('Stopped'), { name: 'AbortError' })); }, { once: true });
  }) });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30);
  try { await assert.rejects(sources.findOffers(entry, unit, settings, { signal: stop.signal }), { name: 'AbortError' }); }
  finally { clearTimeout(timer); }
  assert.equal(modelAborted, true);
});

test('several successful catalog reads are not counted as retry attempts', async () => {
  const name='Доска обрезная 25х150х6000 мм 1 сорт';
  const redirected='https://gostles.ru/category/doska-obreznaya/';
  const cards=`<a href="/product/board/">${name}</a>`;
  const product={'@type':'Product',name,unitText:'м3',itemCondition:'https://schema.org/NewCondition',offers:{
    '@type':'Offer',price:'21350',priceCurrency:'RUB',availability:'https://schema.org/InStock',priceSpecification:{valueAddedTaxIncluded:true}}};
  const sources=createMaterialPriceSources({fetchPage:async url=>{
    if(url==='https://gostles.ru/category/doska-obreznaya-gost/')return {url:redirected,html:cards};
    if(url==='https://gostles.ru/sitemap-shop.xml')return {html:`<urlset><url><loc>${redirected}</loc></url></urlset>`};
    if(url===redirected)return {html:cards};
    if(url==='https://gostles.ru/product/board/')return {html:html('Московская область',name,`<script type="application/ld+json">${JSON.stringify(product)}</script>`)};
    return {html:'<rss><channel/></rss>'};
  }});
  const result=await sources.findOffers({type:'material',title:name,priceTracking:{}},{value:'м³'},{sourceDomains:['gostles.ru']});
  const catalog=result.diagnostics.searches.find(s=>s.engine==='catalog');
  assert.equal(catalog.attempts,3);
  assert.equal(catalog.retries,0);
  assert.equal(catalog.attemptDetails.length,3);
});

test('DNS lookup timeouts are bounded without opening an HTTPS connection', async (t) => {
  const transport = mockedHttp(t, []);
  t.mock.method(dns, 'lookup', () => new Promise(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = fetchPublicPage(sourceUrl);
  t.mock.timers.tick(25001);
  await assert.rejects(pending, { code: 'TIMEOUT' });
  assert.equal(transport.calls.length, 0);
});
