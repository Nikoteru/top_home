const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesAllowedPackageSize: matches } = require('../src/utils/materialPricePackageSize');
const entry = { priceTracking: { packageSizeValue: '10', packageSizeUnits: ['кг', 'л'] } };
const offer = title => ({ title, unit: 'шт.', verified: true, price: '2100' });

test('one approved 10 kg or 10 litre primary can is accepted without changing the actual commodity or price', () => {
  for (const title of ['Сенеж антисептик канистра 10 кг', 'Сенеж антисептик 10л', 'Сенеж антисептик 10,0 кг 1 шт.', 'Сенеж антисептик 010.00 л']) {
    const source = offer(title), before = structuredClone(source);
    assert.equal(matches(source, entry), true, title); assert.deepEqual(source, before);
  }
  assert.equal(matches(offer('Сенеж 10 кг'), { priceTracking: { packageSizeValue: '10', packageSizeUnits: ['кг'] } }), true);
  assert.equal(matches(offer('Сенеж 10 л'), { priceTracking: { packageSizeValue: '10', packageSizeUnits: ['кг'] } }), false);
});

test('missing size, wrong sizes, multipacks, ambiguous products and a raw per-kg/per-litre offer fail closed', () => {
  for (const title of ['Сенеж антисептик', 'Сенеж 5 кг', 'Сенеж 10 шт.', 'Сенеж 100 кг', 'Сенеж 10 кг 2 шт.',
    'Сенеж набор 10 кг', 'Сенеж 5-10 кг', 'Сенеж 5 - 10 кг', 'Сенеж 10 кг или 10 л', 'Сенеж 5 кг и 10 кг',
    'Сенеж 10000 мл', 'Сенеж 10 кг + подарок']) assert.equal(matches(offer(title), entry), false, title);
  for (const unit of ['кг', 'л', '10л.', 'упак.']) assert.equal(matches({ ...offer('Сенеж 10 кг'), unit }, entry), false, unit);
  assert.equal(matches({ ...offer('Сенеж'), evidenceQuote: 'Похожие товары: Сенеж 10 кг' }, entry), false);
  assert.equal(matches(offer('Сенеж'), { ...entry, title: 'Сенеж 10 кг' }), false);
});

test('absence of package settings preserves normal matching; partial or invalid settings cannot silently opt out', () => {
  assert.equal(matches(offer('Доска'), {}), true);
  for (const tracking of [{ packageSizeValue: '10' }, { packageSizeUnits: ['кг', 'л'] },
    { packageSizeValue: '0', packageSizeUnits: ['кг'] }, { packageSizeValue: '10', packageSizeUnits: [] },
    { packageSizeValue: '10', packageSizeUnits: ['шт'] }, { packageSizeValue: '1e1', packageSizeUnits: ['л'] }]) {
    assert.equal(matches(offer('Сенеж 10 кг'), { priceTracking: tracking }), false);
  }
});

test('approved70-square-metre physical roll requires a literal primary area, preserving density as a separate fact', () => {
  const roll = { priceTracking: { packageSizeValue: '70', packageSizeUnits: ['м²'] } };
  for (const title of ['Изоспан AM 70 м2 рулон 90 г/м² 43.75х1.6 м', 'Изоспан АМ рулон 70 м²', 'Изоспан АМ рулон 70 кв. м', 'Изоспан АМ 1 рулон 70.0 м2']) {
    assert.equal(matches(offer(title), roll), true, title);
  }
  assert.equal(matches(offer('Изоспан АМ рулон 70 м²'), { priceTracking: { packageSizeValue: '70', packageSizeUnits: ['м2'] } }), true);
  assert.equal(matches(offer('Изоспан АМ рулон 70 м²'), { priceTracking: { packageSizeValue: '70', packageSizeUnits: ['кв.м'] } }), true);
  for (const title of ['Изоспан АМ рулон 35 м²', 'Изоспан АМ рулон 35-70 м²', 'Изоспан АМ рулон 35 м² и 70 м²',
    'Изоспан АМ 2 рулона 70 м²', 'Изоспан АМ рулон 43.75х1.6 м', 'Изоспан АМ рулон 70 шт']) {
    assert.equal(matches(offer(title), roll), false, title);
  }
  assert.equal(matches({ ...offer('Изоспан АМ рулон 70 м²'), unit: 'рулон' }, roll), false, 'size guard runs only after a one-roll-to-one-piece conversion');
});

const { isDeepStrictEqual } = require('node:util');
const { SPECS, TITLE, TEMPLATE_ID, OLD_UNIT_ID, planSenezhPackageMigration: migrationPlan,
  review, migratePostgres, parseArguments } = require('../scripts/migrate-senezh-packages');
function fixture() {
  return {
    units: [{ id: OLD_UNIT_ID, value: '10л.' }, { id: '1', value: 'шт.' }],
    catalog: SPECS.map(spec => ({ id: spec.id, title: TITLE, unitId: OLD_UNIT_ID, type: 'material', archived: false,
      category: spec.stageTitle, revision: 3, price: '2100', source: { row: spec.sourceRow, sheet: 'Смета', key: 'import:' + spec.sourceRow },
      priceTracking: { enabled: true, sourceUrls: ['https://prior.example/senezh'] }, priceObservation: { sourceUrl: 'https://prior.example/senezh' } })),
    templates: [{ id: TEMPLATE_ID, revision: 7, isTemplate: true, title: 'Импортированный шаблон',
      stages: SPECS.map(spec => ({ stageId: spec.stageId, title: spec.stageTitle,
        groups: [{ type: 'material', items: [{ title: TITLE, unit: '10л.', quantity: '2', price: '2100',
          baseCells: ['price', 'quantity'], formulas: { amount: spec.amount } }] }] })) }],
  };
}
test('approved Senezh cans migrate two identical titles through their proven source rows and stage/formula linkage', () => {
  const input = fixture(), before = structuredClone(input), plan = migrationPlan(input);
  assert.deepEqual(input, before);
  assert.deepEqual(plan.changes, { entries: 2, templates: 1, items: 2 });
  assert.equal(plan.priceChanges, 0); assert.equal(plan.quantityChanges, 0); assert.equal(plan.massVolumeConversion, false);
  for (const change of plan.entries) {
    assert.equal(change.suggested.price, change.current.price); assert.equal(change.suggested.unitId, '1');
    assert.equal(change.suggested.title, change.current.title); assert.deepEqual(change.suggested.source, change.current.source);
    assert.deepEqual(change.suggested.priceTracking.packageSizeUnits, ['кг', 'л']);
    assert.equal(change.suggested.priceTracking.packageSizeValue, '10');
    assert.deepEqual(change.suggested.priceTracking.sourceUrls, change.current.priceTracking.sourceUrls);
    assert.equal(change.suggested.priceObservation, undefined);
  }
  for (const change of plan.templates[0].itemChanges) {
    assert.equal(change.suggested.quantity, change.current.quantity); assert.equal(change.suggested.price, change.current.price);
    assert.deepEqual(change.suggested.formulas, change.current.formulas);
    assert.deepEqual(change.suggested.baseCells, change.current.baseCells);
    assert.equal(change.suggested.unit, 'шт.'); assert.equal(change.suggested.unitId, '1');
    const spec = SPECS.find(spec => spec.amount === change.current.formulas.amount);
    assert.equal(change.suggested.catalogId, spec.id);
  }
  const after = { ...input, catalog: plan.entries.map(entry => ({ ...entry.suggested, revision: entry.expectedRevision + 1 })),
    templates: plan.templates.map(template => ({ ...template.suggested, revision: template.expectedRevision + 1 })) };
  assert.deepEqual(migrationPlan(after).changes, { entries: 0, templates: 0, items: 0 });
});

test('unknown Senezh row linkage, external cell dependencies and partial basis changes block the whole migration', () => {
  for (const alter of [
    input => { input.catalog[0].source.row = 25; },
    input => { input.catalog[0].category = 'Стены'; },
    input => { input.templates[0].stages[0].stageId = '3'; },
    input => { input.templates[0].stages[0].groups[0].items[0].catalogId = SPECS[1].id; },
    input => { input.templates[0].stages[0].groups[0].items[0].formulas.amount = '=D7*E7'; },
    input => { input.templates[0].stages[0].groups[0].items.push({ title: 'Иная позиция', formulas: { quantity: '=E6' } }); },
    input => { input.templates[0].stages[0].groups[0].items.push({ title: 'Иная позиция', formulas: { quantity: '=SUM(C1:F9)' } }); },
    input => { input.catalog[0].unitId = '1'; },
    input => { input.templates[0].stages[0].groups[0].items[0].unit = 'шт.'; },
    input => { input.templates.push(structuredClone(input.templates[0])); input.templates[1].id = 'unproven-copy'; },
  ]) {
    const input = fixture(); alter(input); const before = structuredClone(input);
    assert.throws(() => migrationPlan(input)); assert.deepEqual(input, before);
  }
});

function database({ busy = false, conflict = false } = {}) {
  let state = { ...fixture(), runs: [{ id: 'saved-run', template: fixture().templates[0], price: '2100', quantity: '2' }], history: [{ id: 'prior-price-event' }] };
  const sql = [];
  return { get state() { return state; }, sql,
    async transaction(work) {
      const before = structuredClone(state);
      try { return await work({ query: async (query, values = []) => {
        sql.push(query);
        if (/^SET |^LOCK TABLE /u.test(query)) return { rows: [] };
        if (query.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: !busy }] };
        if (query.startsWith('SELECT data, revision FROM estimate_catalog')) return { rows: state.catalog.map(data => ({ data: structuredClone(data), revision: String(data.revision) })) };
        if (query.startsWith('SELECT data FROM estimate_units')) return { rows: state.units.map(data => ({ data: structuredClone(data) })) };
        if (query.startsWith('SELECT data, revision FROM estimate_templates')) return { rows: state.templates.map(data => ({ data: structuredClone(data), revision: String(data.revision) })) };
        if (query.startsWith('UPDATE estimate_catalog') || query.startsWith('UPDATE estimate_templates')) {
          if (conflict && query.startsWith('UPDATE estimate_templates')) return { rowCount: 0 };
          const collection = query.startsWith('UPDATE estimate_catalog') ? state.catalog : state.templates;
          const index = collection.findIndex(entry => entry.id === values[0] && entry.revision === values[3] && isDeepStrictEqual(entry, values[4]));
          if (index < 0) return { rowCount: 0 };
          collection[index] = structuredClone(values[1]); return { rowCount: 1 };
        }
        throw Error('Forbidden Senezh migration SQL: ' + query);
      } }); } catch (error) { state = before; throw error; }
    },
  };
}
test('Senezh reviewed migration uses read-only dry-run, CAS, and preserves historical runs, all prices and all quantities', async () => {
  const db = database(), before = structuredClone(db.state);
  const checked = await migratePostgres(db);
  assert.deepEqual(db.state, before);
  assert.equal(checked.applied, false); assert.ok(db.sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'));
  assert.equal(db.sql.some(query => /^LOCK |^UPDATE /u.test(query)), false);
  await assert.rejects(migratePostgres(db, { apply: true, expectPlan: 'f'.repeat(64) }), { code: 'SENEZH_PLAN_CHANGED' });
  assert.deepEqual(db.state, before);
  const applied = await migratePostgres(db, { apply: true, expectPlan: checked.planSha256 });
  assert.equal(applied.applied, true); assert.equal(applied.historyEvents, 0);
  assert.deepEqual(db.state.runs, before.runs); assert.deepEqual(db.state.history, before.history);
  for (const entry of db.state.catalog) assert.equal(entry.price, before.catalog.find(value => value.id === entry.id).price);
  const after = structuredClone(db.state);
  const repeated = await migratePostgres(db, { apply: true, expectPlan: checked.planSha256 });
  assert.equal(repeated.applied, false); assert.deepEqual(db.state, after);
});
test('an active updater and a late template CAS failure cannot leave half-migrated Senezh catalog entries', async () => {
  const busy = database({ busy: true }), beforeBusy = structuredClone(busy.state);
  await assert.rejects(migratePostgres(busy, { apply: true, expectPlan: 'a'.repeat(64) }), { code: 'PRICE_REFRESH_BUSY' });
  assert.deepEqual(busy.state, beforeBusy);
  const conflict = database({ conflict: true }), beforeConflict = structuredClone(conflict.state), checked = await migratePostgres(conflict);
  await assert.rejects(migratePostgres(conflict, { apply: true, expectPlan: checked.planSha256 }), { code: 'SENEZH_REVISION_CONFLICT' });
  assert.deepEqual(conflict.state, beforeConflict);
});
test('Senezh CLI requires a reviewed hash for apply and defaults to dry-run', () => {
  assert.deepEqual(parseArguments([]), { apply: false });
  assert.equal(parseArguments(['--postgres', '--apply', '--expect-plan', 'a'.repeat(64)]).apply, true);
  assert.throws(() => parseArguments(['--apply'])); assert.throws(() => parseArguments(['--apply', '--dry-run']));
  assert.equal(review(fixture()).plan.entries.length, 2);
});
