const assert = require('node:assert/strict');
const test = require('node:test');
const { EstimateValidationError } = require('../src/utils/estimates');
const { normalizeEstimateRunSheet, hasEstimateRunRowChanges } = require('../src/utils/estimateRunSheet');
const { evaluateEstimate, getWorksheetRows } = require('../public/js/estimate-formulas');

const units = [{ id: 'm2', value: 'м²' }, { id: 'piece', value: 'шт.' }];
const catalogEntries = [
  { id: 'work', type: 'work', title: 'Монтаж', unitId: 'm2', archived: false },
  { id: 'material', type: 'material', title: 'Утеплитель', unitId: 'piece', archived: false },
  { id: 'archived', type: 'work', title: 'Архивная работа', unitId: 'piece', archived: true },
];
const context = { catalogEntries, estimateUnits: units };
const row = (values = {}) => ({ title: 'Старая позиция', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {}, ...values });
const source = () => ({ id: 'source', revision: 3, title: 'Исходный шаблон', isTemplate: true, stages: [
  { stageId: 'walls', title: 'Стены', groups: [{ type: 'work', items: [row()] }, { type: 'material', items: [] }] },
  { stageId: 'roof', title: 'Кровля', groups: [{ type: 'work', items: [] }] },
] });
const normalize = (sheet, template = source(), currentContext = context) => normalizeEstimateRunSheet(sheet, template, currentContext);

test('run rows can be added, removed and reselected using trusted catalog identities', () => {
  const template = source();
  const sheet = structuredClone(template);
  sheet.id = 'forged';
  sheet.title = 'forged';
  sheet.stages[0].groups[0].items = [row({ catalogId: 'work', type: 'material', title: 'Подмена', unit: 'л', unitId: 'piece' })];
  sheet.stages[0].groups[1].items.push(row({ catalogId: 'material' }), row({ catalogId: 'material' }));
  const frozen = normalize(sheet, template);
  assert.equal(frozen.id, template.id);
  assert.equal(frozen.revision, 3);
  assert.equal(frozen.title, template.title);
  assert.equal(frozen.isTemplate, true);
  assert.deepEqual(frozen.stages[0].groups[0].items[0], {
    catalogId: 'work', unitId: 'm2', title: 'Монтаж', unit: 'м²', baseCells: ['price', 'quantity'], formulas: {},
  });
  assert.equal(frozen.stages[0].groups[1].items.length, 2);
  sheet.stages[0].groups[0].items = [];
  assert.equal(normalize(sheet, template).stages[0].groups[0].items.length, 0);
});

test('run sheets reject free rows, unknown catalog IDs, wrong types and missing units', () => {
  const template = source();
  for (const invalidRow of [row(), row({ catalogId: 'unknown' }), row({ catalogId: 'material' })]) {
    const sheet = structuredClone(template);
    sheet.stages[1].groups[0].items.push(invalidRow);
    assert.throws(() => normalize(sheet, template), EstimateValidationError);
  }
  const sheet = structuredClone(template);
  sheet.stages[0].groups[0].items = [row({ catalogId: 'work' })];
  assert.throws(() => normalize(sheet, template, { ...context, estimateUnits: [] }), /измерения/u);
});

test('stage and group count, identity and ordering remain fixed', () => {
  const template = source();
  const changedSheets = [];
  const reversedStages = structuredClone(template);
  reversedStages.stages.reverse();
  changedSheets.push(reversedStages);
  const extraStage = structuredClone(template);
  extraStage.stages.push(structuredClone(template.stages[1]));
  changedSheets.push(extraStage);
  const missingStage = structuredClone(template);
  missingStage.stages.pop();
  changedSheets.push(missingStage);
  const renamedStage = structuredClone(template);
  renamedStage.stages[0].title = 'Изменённый этап';
  changedSheets.push(renamedStage);
  const differentId = structuredClone(template);
  differentId.stages[0].stageId = 'roof';
  changedSheets.push(differentId);
  const reversedGroups = structuredClone(template);
  reversedGroups.stages[0].groups.reverse();
  changedSheets.push(reversedGroups);
  const missingGroup = structuredClone(template);
  missingGroup.stages[0].groups.pop();
  changedSheets.push(missingGroup);
  for (const sheet of changedSheets) assert.throws(() => normalize(sheet, template), /существующих этапов/u);
});

test('legacy rows remain editable without allowing renamed, moved or extra legacy occurrences', () => {
  const template = source();
  const sheet = structuredClone(template);
  sheet.stages[0].groups[0].items[0].formulas = { amount: '=D4*E4+1' };
  assert.equal(normalize(sheet, template).stages[0].groups[0].items[0].formulas.amount, '=D4*E4+1');
  const duplicated = structuredClone(template);
  duplicated.stages[0].groups[0].items.push(row());
  assert.throws(() => normalize(duplicated, template), /справочника/u);
  const renamed = structuredClone(template);
  renamed.stages[0].groups[0].items[0].title = 'Новая строка';
  assert.throws(() => normalize(renamed, template), /справочника/u);
  const changedUnit = structuredClone(template);
  changedUnit.stages[0].groups[0].items[0].unit = 'м²';
  assert.throws(() => normalize(changedUnit, template), /справочника/u);
  const moved = structuredClone(template);
  moved.stages[0].groups[0].items = [];
  moved.stages[1].groups[0].items.push(row());
  assert.throws(() => normalize(moved, template), /справочника/u);
});

test('archived links can be retained once in their old stage and type but cannot be added', () => {
  const template = source();
  template.stages[0].groups[0].items = [row({ catalogId: 'archived' })];
  const frozen = normalize(structuredClone(template), template);
  assert.equal(frozen.stages[0].groups[0].items[0].title, 'Старая позиция');
  const duplicated = structuredClone(template);
  duplicated.stages[0].groups[0].items.push(row({ catalogId: 'archived' }));
  assert.throws(() => normalize(duplicated, template), /архиве/u);
  const moved = structuredClone(template);
  moved.stages[0].groups[0].items = [];
  moved.stages[1].groups[0].items.push(row({ catalogId: 'archived' }));
  assert.throws(() => normalize(moved, template), /архиве/u);
});

test('group order and row addresses are preserved for cross-group formulas', () => {
  const template = source();
  const sheet = structuredClone(template);
  sheet.stages[0].groups[0].items = [row({ catalogId: 'work', baseCells: [], formulas: { price: '=10', quantity: '=2' } })];
  sheet.stages[0].groups[1].items = [row({ catalogId: 'material', baseCells: [], formulas: { amount: '=F4+1' } })];
  const frozen = normalize(sheet, template);
  assert.deepEqual(frozen.stages[0].groups.map(({ type }) => type), ['work', 'material']);
  assert.deepEqual([...getWorksheetRows(frozen).keys()], [4, 7]);
  assert.equal(evaluateEstimate(frozen).amountCents[7], '2100');
});

test('base-cell and formula syntax, references and cycles are validated on the final sheet', () => {
  const template = source();
  const variants = [
    row({ catalogId: 'work', baseCells: ['unknown'] }),
    row({ catalogId: 'work', baseCells: undefined }),
    row({ catalogId: 'work', formulas: [] }),
    row({ catalogId: 'work', formulas: { price: 42 } }),
    row({ catalogId: 'work', formulas: { unknown: '=1' } }),
    row({ catalogId: 'work', baseCells: [], formulas: { price: 'garbage' } }),
    row({ catalogId: 'work', baseCells: [], formulas: { price: '=D99' } }),
    row({ catalogId: 'work', baseCells: [], formulas: { price: '=F4', amount: '=D4' } }),
    row({ catalogId: 'work', baseCells: [], formulas: {} }),
  ];
  for (const invalidRow of variants) {
    const sheet = structuredClone(template);
    sheet.stages[0].groups[0].items = [invalidRow];
    assert.throws(() => normalize(sheet, template), EstimateValidationError);
  }
});

test('source templates, existing run snapshots and submitted sheets remain unchanged', () => {
  const template = source();
  const sheet = structuredClone(template);
  sheet.stages[0].groups[0].items.push(row({ catalogId: 'work' }));
  const oldRun = { template: structuredClone(template), entries: { 4: { price: '10' } } };
  const before = structuredClone({ template, sheet, oldRun });
  const frozen = normalize(sheet, template);
  frozen.stages[0].groups[0].items[0].title = 'Изменена только копия';
  assert.deepEqual({ template, sheet, oldRun }, before);
});

test('row change detection tracks composition, order and identity while ignoring cell configuration', () => {
  const template = source();
  template.stages[0].groups[0].items.push(row({ catalogId: 'work', unitId: 'm2', title: 'Монтаж', unit: 'м²' }));
  const cellChanges = structuredClone(template);
  cellChanges.stages[0].groups[0].items[0].baseCells = ['quantity'];
  cellChanges.stages[0].groups[0].items[0].formulas.price = '=42';
  assert.equal(hasEstimateRunRowChanges(template, cellChanges), false);
  for (const field of ['title', 'unit', 'catalogId', 'unitId']) {
    const changed = structuredClone(template);
    changed.stages[0].groups[0].items[0][field] = `different-${field}`;
    assert.equal(hasEstimateRunRowChanges(template, changed), true, field);
  }
  const added = structuredClone(template);
  added.stages[0].groups[0].items.push(row());
  assert.equal(hasEstimateRunRowChanges(template, added), true);
  const removed = structuredClone(template);
  removed.stages[0].groups[0].items.pop();
  assert.equal(hasEstimateRunRowChanges(template, removed), true);
  const reordered = structuredClone(template);
  reordered.stages[0].groups[0].items.reverse();
  assert.equal(hasEstimateRunRowChanges(template, reordered), true);
  const moved = structuredClone(template);
  moved.stages[1].groups[0].items.push(moved.stages[0].groups[0].items.pop());
  assert.equal(hasEstimateRunRowChanges(template, moved), true);
});

test('unchanged linked rows keep their historical title and unit once while added rows use the live catalog', () => {
  for (const changeUnitId of [false, true]) {
    const template = source();
    const historical = row({ catalogId: 'work', unitId: 'm2', title: 'Исторический монтаж', unit: 'м²' });
    template.stages[0].groups[0].items = [historical];
    const currentContext = {
      catalogEntries: context.catalogEntries.map((entry) => entry.id === 'work'
        ? { ...entry, title: 'Новое название', unitId: changeUnitId ? 'piece' : 'm2' } : entry),
      estimateUnits: units.map((unit) => unit.id === 'm2' ? { ...unit, value: 'кв. м' } : unit),
    };
    const unchanged = normalize(structuredClone(template), template, currentContext);
    assert.deepEqual(unchanged.stages[0].groups[0].items[0], historical);
    assert.equal(hasEstimateRunRowChanges(template, unchanged), false);
    const sheet = structuredClone(template);
    sheet.stages[0].groups[0].items.push(structuredClone(historical));
    const frozen = normalize(sheet, template, currentContext);
    assert.deepEqual(frozen.stages[0].groups[0].items[0], historical);
    assert.equal(frozen.stages[0].groups[0].items[1].title, 'Новое название');
    assert.equal(frozen.stages[0].groups[0].items[1].unitId, changeUnitId ? 'piece' : 'm2');
    assert.equal(frozen.stages[0].groups[0].items[1].unit, changeUnitId ? 'шт.' : 'кв. м');
    assert.equal(hasEstimateRunRowChanges(template, frozen), true);
    assert.equal(template.stages[0].groups[0].items[0].title, 'Исторический монтаж');
  }
});

test('historical snapshot preservation still enforces archived occurrence budgets and live catalog type', () => {
  const template = source();
  const historical = row({ catalogId: 'archived', unitId: 'm2', title: 'Сохранённая работа', unit: 'м²' });
  template.stages[0].groups[0].items = [historical];
  const currentContext = { ...context, catalogEntries: context.catalogEntries.map((entry) => entry.id === 'archived'
    ? { ...entry, title: 'Переименованная архивная работа' } : entry) };
  const frozen = normalize(structuredClone(template), template, currentContext);
  assert.deepEqual(frozen.stages[0].groups[0].items[0], historical);
  const duplicated = structuredClone(template);
  duplicated.stages[0].groups[0].items.push(structuredClone(historical));
  assert.throws(() => normalize(duplicated, template, currentContext), /архиве/u);
  const changedType = { ...currentContext, catalogEntries: currentContext.catalogEntries.map((entry) => entry.id === 'archived'
    ? { ...entry, type: 'material' } : entry) };
  assert.throws(() => normalize(structuredClone(template), template, changedType), /только работу/u);
});
