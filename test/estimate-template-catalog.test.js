const assert = require('node:assert/strict');
const test = require('node:test');
const {
  EstimateValidationError, normalizeEstimateTemplate, asEstimateTemplate, copyEstimateTemplate,
  getEstimateEditorDraft, bindEstimateTemplateCatalog,
} = require('../src/utils/estimates');

const stages = [{ id: 'walls', title: 'Стены' }, { id: 'roof', title: 'Кровля' }];
const units = [{ id: 'm2', value: 'м²' }, { id: 'piece', value: 'шт.' }, { id: 'trip', value: 'рейс' }];
const material = { id: 'insulation', type: 'material', title: 'Утеплитель', category: 'Стены', unitId: 'm2', price: '12.3456', archived: false };
const work = { id: 'installation', type: 'work', title: 'Монтаж', category: 'Стены', unitId: 'piece', price: '30', archived: false };
const context = { catalogEntries: [material, work], estimateUnits: units };
const row = (values = {}) => ({ title: 'Старая позиция', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {}, ...values });
const template = (items, { stageId = 'walls', type = 'material', title = 'Шаблон' } = {}) => ({
  title, isTemplate: true, stages: [{ stageId, title: stages.find(({ id }) => id === stageId)?.title || stageId,
    groups: [{ type, items }] }],
});
const normalize = (draft, existing, currentContext = context) => normalizeEstimateTemplate(draft, existing, stages, currentContext);

test('new catalog rows take trusted name, unit and type and keep formula configuration', () => {
  const draft = template([row({ catalogId: material.id, title: 'Подмена', unit: 'л', unitId: 'trip', type: 'work', price: '999',
    formulas: { amount: '=D4*E4' } })]);
  const normalized = normalize(draft);
  assert.deepEqual(normalized.stages[0].groups[0].items[0], {
    catalogId: 'insulation', unitId: 'm2', title: 'Утеплитель', unit: 'м²',
    baseCells: ['price', 'quantity'], formulas: { amount: '=D4*E4' },
  });
  assert.equal(Object.hasOwn(normalized.stages[0].groups[0].items[0], 'price'), false);
  assert.equal(draft.stages[0].groups[0].items[0].title, 'Подмена', 'normalization does not mutate submitted data');
});

test('catalog context blocks free rows, unknown IDs, wrong group types and missing units', () => {
  assert.throws(() => normalize(template([row()])), EstimateValidationError);
  assert.throws(() => normalize(template([row({ catalogId: 'unknown' })])), /не найдена/u);
  assert.throws(() => normalize(template([row({ catalogId: work.id })])), /только материал/u);
  assert.throws(() => normalize(template([row({ catalogId: material.id })], { type: 'work' })), /только работу/u);
  assert.throws(() => normalize(template([row({ catalogId: 123 })])), /справочника/u);
  assert.throws(() => normalize(template([row({ catalogId: material.id })]), undefined, { ...context, estimateUnits: [] }), /измерения/u);
  assert.throws(() => normalize(template([row()]), undefined, { catalogEntries: [], estimateUnits: [] }), /справочника/u);
});

test('legacy rows retain identity and may change formulas within the old occurrence budget', () => {
  const existing = template([row({ materialId: 'old-material', unitId: 'piece' }), row()]);
  const draft = structuredClone(existing);
  draft.stages[0].groups[0].items[0].formulas = { amount: '=D4*E4+1' };
  draft.stages[0].groups[0].items[0].materialId = 'forged';
  draft.stages[0].groups[0].items[0].unitId = 'trip';
  const normalized = normalize(draft, existing);
  assert.equal(normalized.stages[0].groups[0].items[0].materialId, 'old-material');
  assert.equal(normalized.stages[0].groups[0].items[0].unitId, 'piece');
  assert.equal(normalized.stages[0].groups[0].items.length, 2);
  assert.equal(normalized.stages[0].groups[0].items[0].formulas.amount, '=D4*E4+1');
  draft.stages[0].groups[0].items.push(row());
  assert.throws(() => normalize(draft, existing), /справочника/u);
});

test('legacy rows cannot be renamed, change units or move to another stage or type', () => {
  const existing = template([row()]);
  assert.throws(() => normalize(template([row({ title: 'Новая строка' })]), existing), /справочника/u);
  assert.throws(() => normalize(template([row({ unit: 'м²' })]), existing), /справочника/u);
  assert.throws(() => normalize(template([row()], { stageId: 'roof' }), existing), /справочника/u);
  assert.throws(() => normalize(template([row()], { type: 'work' }), existing), /справочника/u);
  const duplicatedStage = structuredClone(existing);
  duplicatedStage.stages.push(structuredClone(duplicatedStage.stages[0]));
  assert.throws(() => normalize(duplicatedStage, existing), /справочника/u);
  const replaced = normalize(template([row({ catalogId: material.id })]), existing);
  assert.equal(replaced.stages[0].groups[0].items[0].title, material.title);
});

test('legacy rows without a saved stage ID keep their budget after stage selection is resolved', () => {
  const existing = template([row()]);
  delete existing.stages[0].stageId;
  const draft = structuredClone(existing);
  draft.stages[0].stageId = 'walls';
  assert.equal(normalize(draft, existing).stages[0].groups[0].items[0].title, 'Старая позиция');
});

test('archived entries preserve existing links but cannot create or duplicate them', () => {
  const archived = { ...material, archived: true };
  const archivedContext = { ...context, catalogEntries: [archived, work] };
  const linked = row({ catalogId: material.id, unitId: 'm2', title: material.title, unit: 'м²' });
  const existing = template([linked]);
  const normalized = normalize(structuredClone(existing), existing, archivedContext);
  assert.equal(normalized.stages[0].groups[0].items[0].catalogId, material.id);
  assert.throws(() => normalize(template([linked]), undefined, archivedContext), /архиве/u);
  assert.throws(() => normalize(template([linked, linked]), existing, archivedContext), /архиве/u);
  assert.throws(() => normalize(template([linked], { stageId: 'roof' }), existing, archivedContext), /архиве/u);
  const oldUnlinked = template([row({ title: material.title, unit: 'м²' })]);
  assert.throws(() => normalize(template([linked]), oldUnlinked, archivedContext), /архиве/u);
});

test('editor binds unambiguous legacy matches and resolves repeats only by the stage category', () => {
  const source = template([
    row({ title: ' Утеплитель ', unit: 'м²' }), row({ title: 'Монтаж', unit: 'шт.' }),
    row({ title: 'Доставка', unit: 'шт.' }),
  ]);
  const otherStageMaterial = { ...material, id: 'roof-insulation', category: 'Кровля' };
  const duplicateInStage = { ...material, id: 'walls-insulation-2' };
  const delivery = { id: 'delivery', type: 'material', title: 'Доставка', category: 'Стены', unitId: 'trip', archived: false };
  const scopedContext = { ...context, catalogEntries: [otherStageMaterial, material, work, delivery] };
  const before = structuredClone(source);
  const draft = getEstimateEditorDraft(source, stages, scopedContext);
  assert.equal(draft.stages[0].groups[0].items[0].catalogId, material.id);
  assert.equal(draft.stages[0].groups[0].items[0].unitId, 'm2');
  assert.equal(draft.stages[0].groups[0].items[1].catalogId, undefined, 'work does not bind inside material group');
  assert.equal(draft.stages[0].groups[0].items[2].catalogId, undefined, 'рейс does not match шт.');
  assert.deepEqual(source, before);
  const ambiguous = bindEstimateTemplateCatalog(source, { ...scopedContext, catalogEntries: [...scopedContext.catalogEntries, duplicateInStage] });
  assert.equal(ambiguous.stages[0].groups[0].items[0].catalogId, undefined);
  const archived = bindEstimateTemplateCatalog(source, { ...context, catalogEntries: [{ ...material, archived: true }] });
  assert.equal(archived.stages[0].groups[0].items[0].catalogId, undefined);
});

test('editor refreshes existing archived links without modifying saved data or adding price', () => {
  const existing = template([row({ catalogId: material.id, title: 'Старое название', unit: 'шт.' })]);
  const before = structuredClone(existing);
  const draft = getEstimateEditorDraft(existing, stages, { ...context, catalogEntries: [{ ...material, archived: true }] });
  assert.deepEqual(existing, before);
  const linked = draft.stages[0].groups[0].items[0];
  assert.equal(linked.title, material.title);
  assert.equal(linked.unit, 'м²');
  assert.equal(linked.price, undefined);
});

test('conversion and copying preserve catalog and unit IDs without changing run snapshots', () => {
  const legacy = { title: 'Смета', stages: [{ title: 'Стены', groups: [{ type: 'material',
    items: [{ title: material.title, unit: 'м²', catalogId: material.id, unitId: 'm2', materialId: 'legacy-id' }] }] }] };
  const snapshot = structuredClone(legacy);
  const converted = asEstimateTemplate(legacy);
  assert.equal(converted.stages[0].groups[0].items[0].catalogId, material.id);
  assert.equal(converted.stages[0].groups[0].items[0].unitId, 'm2');
  const copied = copyEstimateTemplate(legacy, 'Копия');
  assert.equal(copied.stages[0].groups[0].items[0].catalogId, material.id);
  copied.stages[0].groups[0].items[0].title = 'Изменено в копии';
  assert.deepEqual(legacy, snapshot);
});

test('pure normalization remains compatible without catalog context', () => {
  const draft = template([row()]);
  const normalized = normalizeEstimateTemplate(draft, undefined, stages);
  assert.equal(normalized.stages[0].groups[0].items[0].title, 'Старая позиция');
  const linked = normalizeEstimateTemplate(template([row({ catalogId: material.id, unitId: 'm2' })]), undefined, stages);
  assert.equal(linked.stages[0].groups[0].items[0].catalogId, material.id);
  assert.equal(linked.stages[0].groups[0].items[0].unitId, 'm2');
});
