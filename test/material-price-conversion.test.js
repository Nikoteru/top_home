const test = require('node:test');
const assert = require('node:assert/strict');
const { convertMaterialPriceOffer: convert, normalizeMaterialPriceConversion: normalize } = require('../src/utils/materialPriceConversion');
const offer = (title, price = '870', unit = 'шт') => ({ title, price, unit, verified: true, match: true,
  vatIncluded: true, condition: 'new', evidenceQuote: `${title}: ${price} руб.`, url: 'https://supplier.ru/product' });
const entry = { title: 'Доска сухая строганная 20х150х6000 мм' };
const target = value => ({ value });

test('converts an independently proven 0.018 m3 piece price with exact math and preserves original evidence', () => {
  const source = offer('Доска сухая строганная 20х150х6000мм');
  const original = structuredClone(source);
  const result = convert(source, entry, target('м³'));
  assert.equal(result.price, '48333.33');
  assert.equal(result.unit, 'м³');
  assert.deepEqual(result.conversion, { sourcePrice: '870', sourceUnit: 'шт', targetUnit: 'м³', factor: '500/9',
    quantityPerSourceUnit: '0.018', formula: '870 / 0.018 = 48333.33', dimensionsMm: ['20', '150', '6000'], evidenceQuote: source.evidenceQuote });
  assert.equal(result.title, source.title);
  assert.equal(result.evidenceQuote, source.evidenceQuote);
  assert.equal(result.verified, true);
  assert.deepEqual(source, original);
  assert.equal(convert({ ...source, verified: false }, entry, target('м³')), null);
});

test('reverse conversions retain source geometry and do not infer geometry from the catalog request', () => {
  assert.equal(convert(offer('Брус 100х200х6000 мм', '22000', 'м³'), {}, target('шт')).price, '2640.00');
  assert.equal(convert(offer('Доска 150х20х6000 мм'), {}, target('м³')).price, '48333.33');
  for (const title of ['Доска строганная 20х150 мм', 'Доска строганная 20х150х6000', 'Доска 20х150х6000 см',
    'Доска 20 мм х 150 см х 6000 мм', 'Доска 20-25х150х6000 мм', 'Доска 20х150х6000 мм или 25х150х6000 мм',
    'Доска 20х150х6000 мм упаковка 10 шт', 'Доска 20х150х6000х2 мм', 'Доска примерно 20х150х6000 мм']) {
    assert.equal(convert(offer(title), entry, target('м³')), null, title);
  }
  assert.equal(convert(offer('Доска 20 мм х 150 мм х 6000 мм'), {}, target('м³')).price, '48333.33');
});

test('sheet conversions use source face area and thickness without treating OSB grade as a dimension', () => {
  const osb = convert(offer('OSB-3 9х1250х2500 мм', '707.60'), {}, target('м²'));
  assert.equal(osb.price, '226.43');
  assert.equal(osb.conversion.quantityPerSourceUnit, '3.125');
  assert.equal(osb.title, 'OSB-3 9х1250х2500 мм');
  assert.equal(convert(offer('OSB-3 9 мм 1250х2500 мм', '707.60'), {}, target('м²')).price, '226.43');
  assert.equal(convert(offer('Фанера ФК 1525х1525 мм 21 мм', '1000'), {}, target('м³')).price, '20475.81');
  assert.equal(convert(offer('Гипсокартон 1200х2500 мм', '900'), {}, target('м²')).price, '300.00');
  assert.equal(convert(offer('Фанера 1250х2500 мм', '1000'), {}, target('м³')), null);
  assert.equal(convert(offer('OSB-3 9 см 1250х2500 мм', '700'), {}, target('м³')), null);
  assert.equal(convert(offer('OSB-3 1250х2500 мм 4 м²', '700'), {}, target('м²')), null, 'conflicting explicit coverage cannot override geometry');
  assert.equal(convert(offer('OSB-3 1250х2500 см 1250х2500 мм', '700'), {}, target('м²')), null, 'multiple dimensional variants remain ambiguous');
  assert.equal(convert(offer('Утеплитель 100х600х800 мм'), {}, target('м²')), null, 'a geometric insulation panel may actually be sold as a pack');
  assert.equal(convert(offer('OSB-3 1250х2500 мм', '226.432', 'м²'), {}, target('шт')).price, '707.60');
});

test('linear quantity and package contents need explicit source facts, never density or paint coverage', () => {
  assert.equal(convert(offer('Труба полипропиленовая длина 2 м', '1000'), {}, target('мп')).price, '500.00');
  assert.equal(convert(offer('Труба полипропиленовая 20 мм', '1000'), {}, target('мп')), null);
  assert.equal(convert(offer('Доска 20х150х6000 мм', '900'), {}, target('пог.м')).price, '150.00');
  assert.equal(convert(offer('Мембрана рулон 70 м²', '3500', 'рулон'), {}, target('м²')).price, '50.00');
  assert.equal(convert(offer('Утеплитель Роквул 100х600х800 мм 2,88 м²', '1440', 'упаковка'), {}, target('м²')).price, '500.00');
  assert.equal(convert(offer('Утеплитель 2,88 м²', '1440'), {}, target('м²')), null, 'one unspecified item does not prove a package area');
  assert.equal(convert(offer('Смесь сухая мешок 25 кг', '500'), {}, target('кг')).price, '20.00');
  assert.equal(convert(offer('Масло-краска 2,5 л расход 20 м²', '4000', 'уп'), {}, target('м²')), null);
  assert.equal(convert(offer('Смесь 25 кг', '500', 'кг'), {}, target('м³')), null);
  assert.equal(convert(offer('Краска 10 л', '1000'), {}, target('кг')), null);
  assert.equal(convert(offer('Мембрана рулон 70 м² или 100 м²', '3500', 'рулон'), {}, target('м²')), null);
});

test('half-up rounding is deterministic at sub-cent boundaries and same-unit offers are unchanged', () => {
  assert.equal(convert(offer('Гипсокартон 1000х1000 мм', '1.005'), {}, target('м²')).price, '1.01');
  assert.equal(convert(offer('Гипсокартон 1000х1000 мм', '1.004999999999999999'), {}, target('м²')).price, '1.00');
  const source = offer('Брус 100х100 мм', '123.123456789012345678', 'шт.');
  assert.equal(convert(source, {}, target('лист')), source);
  assert.equal(convert({ ...source, conversion: { untrusted: true } }, {}, target('м³')), null, 'conversions never compound');
});

test('custom 10 litre catalog units preserve their declared quantity and require source liquid contents', () => {
  const tenLitres = target('10л.');
  const five = convert(offer('Сенеж антисептик 5 л', '1000'), { title: 'Сенеж антисептик' }, tenLitres);
  assert.equal(five.price, '2000.00');
  assert.equal(five.unit, '10л.');
  assert.equal(five.conversion.factor, '2');
  assert.equal(five.conversion.quantityPerSourceUnit, '0.5');
  assert.deepEqual(normalize(five.conversion), five.conversion);
  const ten = convert(offer('Сенеж антисептик 10л', '1000'), {}, tenLitres);
  assert.equal(ten.price, '1000.00');
  assert.equal(ten.conversion.factor, '1');
  assert.equal(convert(offer('Сенеж антисептик', '100', 'л'), {}, tenLitres).price, '1000.00');
  assert.equal(convert(offer('Сенеж антисептик', '1000', '10л.'), {}, target('л')).price, '100.00');
  assert.equal(convert(offer('Сенеж антисептик 5000 мл', '1000'), {}, tenLitres).price, '2000.00');
  assert.equal(convert(offer('Краска 5 л расход 20 м²', '1000'), {}, tenLitres).price, '2000.00', 'declared liquid contents remain usable without converting coverage');
  for (const source of [offer('Сенеж антисептик', '1000'), offer('Сенеж антисептик 5 кг', '1000'),
    offer('Сенеж антисептик 5 л', '1000', 'кг'), offer('Сенеж антисептик 5 л и 10 л', '1000'),
    offer('Сенеж антисептик 5-10 л', '1000'), offer('Сенеж антисептик 5 л упаковка 2 шт', '1000')]) {
    assert.equal(convert(source, { title: 'Сенеж 10 л' }, tenLitres), null, JSON.stringify(source));
  }
});

test('pieces always mean one physical item and explicit package counts support separate package prices', () => {
  const source = offer('Узел Сила болт М8х200 упаковка 50 шт', '2500', 'упак.');
  const perBolt = convert(source, { title: 'Узел Сила болт М8х200' }, target('шт'));
  assert.equal(perBolt.price, '50.00');
  assert.equal(perBolt.conversion.sourceUnit, 'упак.');
  assert.equal(perBolt.conversion.factor, '0.02');
  assert.equal(perBolt.conversion.quantityPerSourceUnit, '50');
  assert.deepEqual(normalize(perBolt.conversion), perBolt.conversion);
  assert.equal(convert(offer('Узел Сила болт М8х200 50 шт', '2500'), {}, target('шт')), null, 'a pack price cannot pass through as a one-bolt price');
  assert.equal(convert(offer('Узел Сила болт М8х200 упаковка 50 шт', '2500'), {}, target('шт')), null);
  assert.equal(convert(offer('Плита Роквул 6 плит', '1500'), {}, target('шт')), null);
  assert.equal(convert(offer('Болт 1 шт', '50'), {}, target('шт')).price, '50');
  for (const title of ['Болт упаковка', 'Болт упаковка 0 шт', 'Болт упаковка 20-50 шт', 'Болт упаковка 20 - 50 шт', 'Болт упаковка 20 шт или 50 шт']) {
    assert.equal(convert(offer(title, '2500', 'уп'), {}, target('шт')), null, title);
  }
  const oneBolt = offer('Узел Сила болт М8х200', '50');
  const configured = { title: 'Узел Сила болт', priceTracking: { packageQuantity: '50' } };
  const perPack = convert(oneBolt, configured, target('упак.'));
  assert.equal(perPack.price, '2500.00');
  assert.equal(perPack.conversion.factor, '50');
  assert.equal(perPack.conversion.quantityPerSourceUnit, '0.02');
  assert.deepEqual(normalize(perPack.conversion), perPack.conversion);
  assert.equal(convert(oneBolt, {}, target('упак.')), null, 'the source item does not specify the target package size');
  assert.equal(convert(oneBolt, { title: 'Болт (упаковка 50 шт)' }, target('уп')).price, '2500.00');
  assert.equal(convert(oneBolt, { title: 'Болт (упаковка 40 шт)', priceTracking: { packageQuantity: 50 } }, target('уп')), null);
  assert.equal(convert(oneBolt, { priceTracking: { packageQuantity: '0' } }, target('уп')), null);
  assert.equal(convert(offer('Утеплитель Роквул упаковка 2,88 м² 6 плит', '1500', 'упак.'), {}, target('шт')).price, '250.00');
  const rockwool = offer('Утеплитель Роквул упаковка 100х600х800 мм 2,88 м²', '1500', 'упак.');
  const plate = convert(rockwool, { priceTracking: { packageQuantity: 6 } }, target('шт'));
  assert.equal(plate.price, '250.00', 'the current piece unit remains one plate despite a future package setting');
  assert.equal(plate.conversion.quantityPerSourceUnit, '6');
  assert.deepEqual(plate.conversion.dimensionsMm, ['100', '600', '800']);
  assert.equal(convert({ ...rockwool, unit: 'шт' }, {}, target('шт')), null, 'a source pack cannot retain its price as one plate through the same-unit path');
  assert.equal(convert({ ...rockwool, title: rockwool.title.replace('2,88', '3') }, {}, target('шт')), null, 'noninteger plate count is ambiguous');
  assert.equal(convert({ ...rockwool, title: rockwool.title + ' 8 плит' }, {}, target('шт')), null, 'explicit count must agree with primary geometry and coverage');
  assert.equal(convert({ ...rockwool, title: 'Утеплитель Роквул упаковка 2,88 м²' }, { title: 'Утеплитель 100х600х800 мм' }, target('шт')), null, 'wanted dimensions cannot supply missing source geometry');
});

test('native package prices require the configured target package count to match the proven source package', () => {
  const configured = { title: 'Узел Сила болт', priceTracking: { packageQuantity: '50' } };
  const fifty = offer('Узел Сила болт упаковка 50 шт', '2500', 'упак.');
  assert.equal(convert(fifty, configured, target('упак.')), fifty);
  assert.equal(convert({ ...fifty, title: 'Узел Сила болт упаковка 100 шт' }, configured, target('упак.')), null);
  assert.equal(convert({ ...fifty, title: 'Узел Сила болт упаковка' }, configured, target('упак.')), null);
  assert.equal(convert(fifty, { title: 'Болт (упаковка 50 шт)' }, target('упак.')), fifty);
  assert.equal(convert(fifty, { priceTracking: { packageQuantity: 'bad' } }, target('упак.')), null);
  assert.equal(convert(fifty, { priceTracking: { packageQuantity: '' } }, target('упак.')), null);
  const rockwool = offer('Утеплитель Роквул упаковка 100х600х800 мм 2,88 м²', '1500', 'упак.');
  assert.equal(convert(rockwool, { priceTracking: { packageQuantity: '6' } }, target('упак.')), rockwool);
  assert.equal(convert(rockwool, { priceTracking: { packageQuantity: '8' } }, target('упак.')), null);
  const unconfigured = offer('Изоспан упаковка 70 м²', '2000', 'упак.');
  assert.equal(convert(unconfigured, {}, target('упак.')), unconfigured, 'native matching remains available without a target piece-count basis');
  assert.equal(convert(offer('Болт', '50'), configured, target('шт')).price, '50', 'a future package setting does not alter a current piece unit');
});

test('conversion metadata normalizer validates exact reciprocal quantities and bounds stored fields', () => {
  const value = convert(offer('Доска 20х150х6000 мм'), {}, target('м³')).conversion;
  assert.deepEqual(normalize(value), value);
  assert.equal(normalize({ ...value, supplierUnit: 'шт' }).supplierUnit, 'шт');
  for (const invalid of [{ ...value, factor: 'Infinity' }, { ...value, quantityPerSourceUnit: '0.02' },
    { ...value, dimensionsMm: ['20', '0', '6000'] }, { ...value, sourcePrice: 870 },
    { ...value, formula: '' }, { ...value, targetUnit: 'шт' }, { ...value, supplierUnit: '' }]) assert.equal(normalize(invalid), null);
});

test('one-coat material coverage is opt-in and uses the published litre or one-can basis with manufacturer evidence', () => {
  const entry = { title: 'Gnature 245 Hartöl, масло для внутренних работ', priceTracking: {
    coverageM2PerLitre: '18', coverageSourceUrl: 'https://www.gnature.ru/catalog/tverdoe-maslo-245', coatingLayers: 1,
  } };
  const perCan = convert(offer('Gnature 245 Hartöl банка 5 л', '9000'), entry, target('м²'));
  assert.equal(perCan.price, '100.00');
  assert.equal(perCan.conversion.quantityPerSourceUnit, '90');
  assert.equal(perCan.conversion.formula, '9000 / (5 × 18) = 100.00');
  assert.deepEqual(perCan.conversion.coverage, { m2PerLitre: '18', litresPerSourceUnit: '5', layers: 1,
    sourceUrl: 'https://www.gnature.ru/catalog/tverdoe-maslo-245' });
  assert.deepEqual(normalize(perCan.conversion), perCan.conversion);
  const perLitre = convert(offer('Gnature 245 Hartöl', '1800', 'л'), entry, target('м²'));
  assert.equal(perLitre.price, '100.00');
  assert.equal(perLitre.conversion.coverage.litresPerSourceUnit, '1');
  assert.equal(convert(offer('Gnature 245 Hartöl', '18000', '10л.'), entry, target('м²')).price, '100.00');
  assert.equal(convert(offer('Gnature 245 Hartöl банка 5 л', '9000', 'банка'), entry, target('м²')).price, '100.00');
  const exterior = { title: 'Gnature 280 защитное масло', priceTracking: { ...entry.priceTracking, coverageM2PerLitre: '20',
    coverageSourceUrl: 'https://ekaterinburg.gnature.ru/upload/iblock/e62/u6hg4cgzz8chwbgzpiu2fzr0n941t1oc.pdf' } };
  assert.equal(convert(offer('Gnature 280 банка 2,5 л', '5000'), exterior, target('м²')).price, '100.00');
  assert.equal(convert(offer('Gnature 245 Hartöl банка 0,75 л', '1800'), entry, target('м²')).price, '133.33');
});

test('one-coat coverage never guesses can size, weight-to-volume density, multiple cans or an unapproved number of layers', () => {
  const source = offer('Gnature 245 масло банка 5 л', '9000');
  const tracking = { coverageM2PerLitre: '18', coverageSourceUrl: 'https://www.gnature.ru/catalog/tverdoe-maslo-245', coatingLayers: 1 };
  for (const patch of [{ coatingLayers: undefined }, { coatingLayers: 3 }, { coverageM2PerLitre: undefined },
    { coverageM2PerLitre: '0' }, { coverageM2PerLitre: 'Infinity' }, { coverageM2PerLitre: '1001' },
    { coverageSourceUrl: undefined }, { coverageSourceUrl: 'http://www.gnature.ru/catalog/tverdoe-maslo-245' }]) {
    assert.equal(convert(source, { priceTracking: { ...tracking, ...patch } }, target('м²')), null, JSON.stringify(patch));
  }
  for (const invalid of [offer('Gnature 245 масло', '9000'), offer('Gnature 245 масло 5 кг', '9000'),
    offer('Gnature 245 масло 5 л упаковка 2 шт', '9000'), offer('Gnature 245 масло 5-10 л', '9000'),
    offer('Gnature 245 масло 5 л или 10 л', '9000'), offer('Gnature 245 масло 5 л', '9000', 'кг'),
    offer('Gnature 245 масло 5 л', '9000', 'упак.'), { ...source, verified: false }]) {
    assert.equal(convert(invalid, { title: 'Gnature 245 масло банка 5 л', priceTracking: tracking }, target('м²')), null, JSON.stringify(invalid));
  }
  const converted = convert(source, { priceTracking: tracking }, target('м²')).conversion;
  assert.equal(normalize({ ...converted, coverage: { ...converted.coverage, m2PerLitre: '20' } }), null);
  assert.equal(normalize({ ...converted, coverage: { ...converted.coverage, layers: 3 } }), null);
  assert.equal(normalize({ ...converted, targetUnit: 'м³' }), null);
});

test('one physically proven roll maps to one piece without dividing its price by the roll area', () => {
  const primary = offer('Изоспан АМ рулон 70 м² 90 г/м² 43.75х1.6 м', '4050', 'рулон');
  primary.evidenceAttributes = { physicalItemType: 'roll', physicalItemCount: '1', areaPerRollM2: '70' };
  const converted = convert(primary, { priceTracking: { packageSizeValue: '70', packageSizeUnits: ['м²'] } }, target('шт.'));
  assert.equal(converted.price, '4050.00'); assert.equal(converted.unit, 'шт.');
  assert.equal(converted.conversion.factor, '1'); assert.equal(converted.conversion.quantityPerSourceUnit, '1');
  assert.equal(converted.conversion.sourceUnit, 'рулон'); assert.equal(converted.conversion.formula, '4050 / 1 = 4050.00');
  assert.deepEqual(converted.evidenceAttributes, primary.evidenceAttributes);
  assert.deepEqual(normalize(converted.conversion), converted.conversion);
  const logical = { ...primary, unit: 'упак.', sourcePackage: { supplierUnit: 'шт.', description: 'рулон', count: '1' } };
  assert.equal(convert(logical, {}, target('шт')).price, '4050.00');
  assert.equal(convert({ ...logical, sourcePackage: { ...logical.sourcePackage, count: '2' } }, {}, target('шт')), null);
  for (const title of ['Изоспан АМ 70 м²', 'Изоспан АМ рулон 35-70 м²', 'Изоспан АМ набор 2 рулона 70 м²',
    'Изоспан АМ 2 рулона 70 м²', 'Изоспан АМ рулон 70 м² 2 шт', 'Изоспан АМ рулон 70 м² или 35 м²']) {
    assert.equal(convert(offer(title, '4050', 'рулон'), {}, target('шт')), null, title);
  }
  assert.equal(normalize({ ...converted.conversion, factor: '0.5', quantityPerSourceUnit: '2' }), null);
  assert.equal(normalize({ ...converted.conversion, quantityPerSourceUnit: undefined }), null);
});
