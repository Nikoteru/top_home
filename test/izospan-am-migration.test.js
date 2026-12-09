const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { SPECS, TEMPLATE_ID, SOURCE_URL, MATCH_TITLE, planIzospanAmMigration: plan,
  review, migratePostgres, parseArguments } = require('../scripts/migrate-izospan-am');

function fixture() {
  return {
    units: [{ id: '1', value: 'шт.' }],
    catalog: SPECS.map(spec => ({ id: spec.id, title: spec.oldTitle, unitId: '1', type: 'material', archived: false,
      category: spec.stageTitle, revision: 2, price: '5000', source: { row: spec.sourceRow, sheet: 'Смета', key: 'import:' + spec.sourceRow },
      priceTracking: { enabled: true, sourceUrls: ['https://elka-palka.ru/izospan-am'] },
      priceObservation: { sourceUrl: 'https://old.example/am', sourceIdentity: { old: true } } })),
    templates: [{ id: TEMPLATE_ID, revision: 3, isTemplate: true, title: 'Дом под ключ — шаблон из Excel',
      stages: SPECS.map(spec => ({ title: spec.stageTitle, ...(spec.stageId ? { stageId: spec.stageId } : {}), groups: [{ type: 'material',
        items: [{ title: spec.oldTitle, unit: 'шт.', price: '5000', ...(spec.oldQuantity ? {} : { quantity: '2' }),
          baseCells: spec.oldQuantity ? ['price'] : ['price', 'quantity'],
          formulas: { amount: spec.amount, ...(spec.oldQuantity ? { quantity: spec.oldQuantity } : {}) } }] }] })) },
      { id: 'unrelated-template', revision: 9, isTemplate: true, stages: [{ title: 'Иной этап', groups: [{ type: 'work', items: [{ title: 'Иная работа', formulas: { quantity: '=E86' } }] }] }] }],
  };
}
test('AM70 plan changes only approved identity and one roof quantity formula while preserving old prices and manual counts', () => {
  const input = fixture(), before = structuredClone(input), result = plan(input);
  assert.deepEqual(input, before);
  assert.deepEqual(result.changes, { entries: 2, templates: 1, items: 2, quantityFormulas: 1 });
  assert.equal(result.priceChanges, 0); assert.equal(result.unitChanges, 0);
  assert.deepEqual(result.quantityCorrections, [{ catalogId: SPECS[0].id, oldFormula: '=E46/50', newFormula: '=E46/70' }]);
  for (const change of result.entries) {
    assert.equal(change.suggested.price, '5000'); assert.equal(change.suggested.unitId, '1');
    assert.deepEqual(change.suggested.source, change.current.source);
    assert.equal(change.suggested.title, SPECS.find(spec => spec.id === change.id).newTitle);
    assert.equal(change.suggested.priceTracking.matchTitle, MATCH_TITLE);
    assert.equal(change.suggested.priceTracking.packageSizeValue, '70');
    assert.deepEqual(change.suggested.priceTracking.packageSizeUnits, ['м²']);
    assert.deepEqual(change.suggested.priceTracking.sourceUrls, ['https://elka-palka.ru/izospan-am', SOURCE_URL]);
    assert.equal(change.suggested.priceObservation, undefined);
  }
  const [roof, finish] = result.templates[0].itemChanges;
  assert.equal(roof.suggested.formulas.quantity, '=E46/70'); assert.equal(roof.suggested.formulas.amount, '=D37*E37');
  assert.equal(roof.suggested.price, roof.current.price);
  assert.equal(finish.suggested.quantity, '2'); assert.deepEqual(finish.suggested.formulas, finish.current.formulas);
  for (const item of [roof, finish]) { assert.equal(item.suggested.unit, item.current.unit); assert.equal(item.suggested.unitId, '1'); assert.ok(item.suggested.catalogId); }
  const migrated = { ...input, catalog: result.entries.map(change => ({ ...change.suggested, revision: change.expectedRevision + 1 })),
    templates: input.templates.map(template => { const change = result.templates.find(value => value.id === template.id); return change ? { ...change.suggested, revision: change.expectedRevision + 1 } : template; }) };
  assert.deepEqual(plan(migrated).changes, { entries: 0, templates: 0, items: 0, quantityFormulas: 0 });
});

test('unproven changed roof formulas, row linkage, unknown copies or partial migration cannot be silently rewritten', () => {
  for (const alter of [
    input => { input.templates[0].stages[0].groups[0].items[0].formulas.quantity = '=E46/35'; },
    input => { input.templates[0].stages[0].groups[0].items[0].formulas.quantity = '=E46/50+1'; },
    input => { input.templates[0].stages[0].groups[0].items[0].quantity = '2'; },
    input => { input.templates[0].stages[0].groups[0].items[0].catalogId = SPECS[1].id; },
    input => { input.templates[0].stages[1].groups[0].items[0].formulas.quantity = '=E46/50'; },
    input => { input.templates[0].stages[0].groups[0].items.push({ title: 'Иная работа', formulas: { quantity: '=E37' } }); },
    input => { input.templates[0].stages[0].groups[0].items.push({ title: 'Иная работа', formulas: { quantity: '=SUM(C30:F40)' } }); },
    input => { input.templates.push({ ...structuredClone(input.templates[0]), id: 'copy' }); },
    input => { input.catalog[0].source.row = 84; },
    input => { input.catalog[0].unitId = '11'; },
    input => { input.catalog[0].title = SPECS[0].newTitle; },
    input => { input.catalog[1].priceTracking.sourceUrls = Array.from({ length: 5 }, (_, i) => `https://prior.example/am-${i}`); },
  ]) {
    const input = fixture(); alter(input); const before = structuredClone(input);
    assert.throws(() => plan(input)); assert.deepEqual(input, before);
  }
});

test('a valid observation for already-curated90g/70m² source identity need not be discarded for a display-name correction', () => {
  const input = fixture();
  for (const entry of input.catalog) entry.priceTracking = { ...entry.priceTracking, matchTitle: MATCH_TITLE,
    packageSizeValue: '70', packageSizeUnits: ['м²'], sourceUrls: [SOURCE_URL] };
  const result = plan(input);
  for (const entry of result.entries) {
    assert.equal(entry.identityChanged, false); assert.deepEqual(entry.suggested.priceObservation, entry.current.priceObservation);
  }
});

function database({ busy = false, conflict = false } = {}) {
  let state = { ...fixture(), runs: [{ id: 'saved-run', template: fixture().templates[0], entries: { 37: { price: '5000' }, 86: { quantity: '2' } } }], history: [{ id: 'old-price-history' }] };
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
        throw Error('Forbidden AM migration query: ' + query);
      } }); } catch (error) { state = before; throw error; }
    },
  };
}
test('AM transaction applies only a reviewed CAS plan, is idempotent and preserves historical runs/prices', async () => {
  const db = database(), before = structuredClone(db.state), checked = await migratePostgres(db);
  assert.deepEqual(db.state, before);
  assert.ok(db.sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'));
  assert.equal(db.sql.some(query => /^LOCK |^UPDATE /u.test(query)), false);
  await assert.rejects(migratePostgres(db, { apply: true, expectPlan: 'f'.repeat(64) }), { code: 'IZOSPAN_AM_PLAN_CHANGED' });
  assert.deepEqual(db.state, before);
  const applied = await migratePostgres(db, { apply: true, expectPlan: checked.planSha256 });
  assert.equal(applied.applied, true); assert.equal(applied.priceChanges, 0); assert.equal(applied.historyEvents, 0);
  assert.equal(db.state.templates[0].revision, 4); assert.deepEqual(db.state.templates[1], before.templates[1]);
  assert.deepEqual(db.state.runs, before.runs); assert.deepEqual(db.state.history, before.history);
  for (const entry of db.state.catalog) assert.equal(entry.price, before.catalog.find(value => value.id === entry.id).price);
  const after = structuredClone(db.state), repeated = await migratePostgres(db, { apply: true, expectPlan: checked.planSha256 });
  assert.equal(repeated.applied, false); assert.deepEqual(db.state, after);
});
test('a running updater or late template conflict cannot leave half-applied AM identities', async () => {
  const busy = database({ busy: true }), beforeBusy = structuredClone(busy.state);
  await assert.rejects(migratePostgres(busy, { apply: true, expectPlan: 'a'.repeat(64) }), { code: 'PRICE_REFRESH_BUSY' }); assert.deepEqual(busy.state, beforeBusy);
  const conflict = database({ conflict: true }), beforeConflict = structuredClone(conflict.state), checked = await migratePostgres(conflict);
  await assert.rejects(migratePostgres(conflict, { apply: true, expectPlan: checked.planSha256 }), { code: 'IZOSPAN_AM_REVISION_CONFLICT' }); assert.deepEqual(conflict.state, beforeConflict);
});
test('AM CLI requires an explicit reviewed hash for apply and defaults to dry-run', () => {
  assert.deepEqual(parseArguments([]), { apply: false }); assert.throws(() => parseArguments(['--apply']));
  assert.throws(() => parseArguments(['--apply', '--dry-run']));
  assert.equal(parseArguments(['--postgres', '--apply', '--expect-plan', 'a'.repeat(64)]).apply, true);
  assert.equal(review(fixture()).plan.entries.length, 2);
});
