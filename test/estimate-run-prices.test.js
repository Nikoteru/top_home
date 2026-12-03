const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareEstimateRunPrices } = require('../src/utils/estimateRunPrices');
const { normalizeEntry, evaluateEstimate } = require('../public/js/estimate-formulas');
const { normalizeEstimateRun } = require('../src/utils/estimates');

const units = [{ id: 'm3', value: 'м³' }, { id: 'piece', value: 'шт.' }, { id: 'trip', value: 'рейс' }, { id: 'litre', value: 'л' }];
const entry = { id: 'concrete', type: 'material', title: 'Бетон', unitId: 'm3', category: 'Фундамент', price: '12.3456', archived: false };
const context = { catalogEntries: [entry], estimateUnits: units };
const item = (overrides = {}) => ({ catalogId: entry.id, unitId: 'm3', title: 'Бетон', unit: 'м³', baseCells: ['price', 'quantity'], formulas: {}, ...overrides });
const template = (...items) => ({ id: 'template', revision: 1, title: 'Шаблон', isTemplate: true,
  stages: [{ title: 'Фундамент', groups: [{ type: 'material', items }] }] });

test('editable catalog prices prefill missing and blank cells exactly without changing template or entries', () => {
  const source = template(item(), item(), item(), item());
  const entries = { 5: { price: '  ', quantity: '2' }, 6: { price: '0' }, 7: { price: '99.00001' } };
  const before = structuredClone({ source, entries });
  const prepared = prepareEstimateRunPrices(source, entries, context);
  assert.deepEqual(prepared.entries, {
    4: { price: '12.3456' }, 5: { price: '12.3456', quantity: '2' }, 6: { price: '0' }, 7: { price: '99.00001' },
  });
  assert.deepEqual({ source, entries }, before);
  assert.equal(Object.hasOwn(prepared, 'template'), false);
  const normalized = normalizeEstimateRun({ title: 'Расчёт', entries: prepared.entries }, source);
  assert.equal(normalized.entries[5].price, '12.3456');
  assert.equal(normalized.totalCents, '2469');
  assert.equal(evaluateEstimate(source, normalized.entries).rows[5].price, 12.3456);
});

test('formula price cells stay unchanged and existing entered prices always win', () => {
  const source = template(item({ baseCells: ['quantity'], formulas: { price: '=25.5555' } }), item());
  const entries = { 4: { quantity: '2' }, 5: { price: ' 0 ', quantity: '3' } };
  const prepared = prepareEstimateRunPrices(source, entries, context);
  assert.deepEqual(prepared.entries, entries);
  assert.deepEqual(source.stages[0].groups[0].items[0].formulas, { price: '=25.5555' });
  assert.equal(evaluateEstimate(source, prepared.entries).rows[4].price, 25.5555);
});

test('linked matching uses the ID, exact group type and semantic unit while allowing archived saved links', () => {
  const source = template(
    item({ title: 'Историческое название', unit: 'м3' }),
    item({ catalogId: 'missing' }), item({ unit: 'рейс' }),
  );
  const prepared = prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [{ ...entry, archived: true }] });
  assert.deepEqual(prepared.entries, { 4: { price: '12.3456' } });
  const wrongType = structuredClone(source);
  wrongType.stages[0].groups[0].type = 'work';
  assert.deepEqual(prepareEstimateRunPrices(wrongType, {}, context).entries, {});
  assert.deepEqual(prepareEstimateRunPrices(source, {}, { ...context, estimateUnits: [] }).entries, {});
});

test('legacy matching requires unique active title/type/semantic unit, using stage category to disambiguate', () => {
  const source = template(item({ catalogId: undefined, unitId: undefined, unit: 'м^3' }));
  const otherCategory = { ...entry, id: 'concrete-roof', category: 'Кровля', price: '30' };
  assert.equal(prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [entry, otherCategory] }).entries[4].price, '12.3456');
  const duplicate = { ...entry, id: 'duplicate', price: '99' };
  assert.deepEqual(prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [entry, duplicate] }).entries, {});
  assert.deepEqual(prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [{ ...entry, archived: true }] }).entries, {});
  const unknownStage = structuredClone(source);
  unknownStage.stages[0].title = 'Другой этап';
  assert.deepEqual(prepareEstimateRunPrices(unknownStage, {}, { ...context, catalogEntries: [entry, otherCategory] }).entries, {});
});

test('package and transport units cannot inherit a price from a different semantic unit', () => {
  const source = template(item({ catalogId: undefined, title: 'Бетон', unit: '10л.' }), item({ catalogId: undefined, title: 'Бетон', unit: 'рейс' }));
  const alternatives = [{ ...entry, unitId: 'litre' }, { ...entry, id: 'piece-price', unitId: 'piece' }];
  assert.deepEqual(prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: alternatives }).entries, {});
});

test('shared numeric validation supports 18 price decimals and retains amount, quantity and integer limits', () => {
  assert.equal(normalizeEntry('12,123456789012345678', 'price'), '12.123456789012345678');
  assert.equal(normalizeEntry('12.1234567890123456789', 'price'), null);
  assert.equal(normalizeEntry('1000000000', 'price'), null);
  assert.equal(normalizeEntry('12.123', 'amount'), null);
  assert.equal(normalizeEntry('12.123', 'quantity'), '12.123');
  assert.equal(normalizeEntry('12.1234', 'quantity'), null);
  const source = template(item());
  const exact = '0.123456789012345678';
  const prepared = prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [{ ...entry, price: exact }] });
  assert.equal(prepared.entries[4].price, exact);
  assert.equal(normalizeEstimateRun({ title: 'Точная цена', entries: prepared.entries }, source).entries[4].price, exact);
});

test('unsupported catalog prices are left blank without rounding or altering malformed submitted overrides', () => {
  const source = template(item());
  for (const price of ['1.1234567890123456789', '1000000000', '-1', 'NaN', undefined]) {
    assert.deepEqual(prepareEstimateRunPrices(source, {}, { ...context, catalogEntries: [{ ...entry, price }] }).entries, {});
  }
  for (const entries of [null, undefined, [], { 4: null }, { 4: { price: null } }, { 4: { price: 'NaN' } }]) {
    assert.deepEqual(prepareEstimateRunPrices(source, entries, context).entries, entries);
  }
});
