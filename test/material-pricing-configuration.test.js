const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { SPECS, review, planMaterialPricingConfiguration: plan, configurePostgres, parseArguments } = require('../scripts/configure-material-pricing');

const units = [{ id: '1', value: 'шт.' }, { id: '5', value: 'м²' }, { id: '11', value: 'рул.' }];
function fixture() {
  return { units: structuredClone(units), catalog: SPECS.map((spec, index) => ({ id: spec.id, title: spec.title, type: 'material', archived: false,
    unitId: spec.unitId, revision: index + 2, price: '123.45', category: 'Существующая категория', source: { row: index + 10 },
    priceTracking: { enabled: true, query: 'Существующий поисковый запрос', sourceUrls: [], ...(spec.packageQuantity ? { packageQuantity: spec.packageQuantity } : {}),
      ...(spec.expectedPackageSizeValue ? { packageSizeValue: spec.expectedPackageSizeValue, packageSizeUnits: [...spec.expectedPackageSizeUnits] } : {}) } })) };
}
test('known pricing configuration changes only verified discovery settings without changing prices, units or source metadata', () => {
  const input = fixture(), original = structuredClone(input), result = plan(input);
  assert.deepEqual(input, original);
  assert.deepEqual(result.changes, { entries: SPECS.length, staleObservationsCleared: 0 });
  for (const change of result.entries) {
    const before = change.current, after = change.suggested;
    assert.equal(after.price, before.price); assert.equal(after.unitId, before.unitId); assert.equal(after.title, before.title);
    assert.deepEqual(after.source, before.source); assert.equal(after.category, before.category);
    assert.equal(after.priceTracking.query, before.priceTracking.query); assert.equal(after.revision, before.revision);
  }
  const imitation = result.entries.find(change => change.id === '39d2d766-6376-4f6d-9c84-b67bbe187a3c').suggested;
  assert.equal(imitation.priceTracking.allowAnyDimensions, true);
  assert.equal(imitation.priceTracking.matchTitle, undefined);
  assert.match(imitation.title, /АБ/u);
  const oil245 = result.entries.find(change => change.id === '8b253e2f-2a3d-4ede-9799-f39e806adf8c').suggested;
  assert.equal(oil245.priceTracking.coverageM2PerLitre, '18'); assert.equal(oil245.priceTracking.coatingLayers, 1);
  assert.equal(oil245.priceTracking.coverageSourceUrl, 'https://www.gnature.ru/catalog/tverdoe-maslo-245');
  const oil280 = result.entries.find(change => change.id === '3da712f9-5436-43a8-90f9-090e24a08216').suggested;
  assert.equal(oil280.priceTracking.coverageM2PerLitre, '20'); assert.equal(oil280.priceTracking.coatingLayers, 1);
  assert.match(oil280.priceTracking.coverageSourceUrl, /^https:\/\/ekaterinburg\.gnature\.ru\//u);
  const applied = { ...input, catalog: result.entries.map(change => ({ ...change.suggested, revision: change.expectedRevision + 1 })) };
  assert.equal(plan(applied).entries.length, 0);
});

test('source hints preserve old explicit links and are never treated as present market offers', () => {
  const input = fixture(), id = 'f10727d2-59ce-4eb5-8de1-0fb8abab016c';
  const membrane = input.catalog.find(entry => entry.id === id);
  membrane.priceTracking.sourceUrls = ['https://prior-shop.example/item?variant=35', 'https://elka-palka.ru/izospan-b'];
  const changed = plan(input).entries.find(entry => entry.id === id).suggested;
  assert.deepEqual(changed.priceTracking.sourceUrls.slice(0, 2), membrane.priceTracking.sourceUrls);
  assert.equal(changed.priceTracking.sourceUrls.length, 3);
  assert.equal(changed.priceObservation, undefined);
  assert.equal(changed.price, membrane.price);
  const rock = plan(input).entries.find(entry => entry.id === 'c5310eff-db7b-44bd-bac0-879f01b895dc').suggested;
  assert.deepEqual(rock.priceTracking.sourceUrls, ['https://elka-palka.ru/rockwool-lajt-batts-skandik', 'https://shop.rvul.ru/lajt-batts-skandik-800-600-100/']);
  membrane.priceTracking.sourceUrls = Array.from({ length: 5 }, (_, index) => `https://prior-shop.example/item-${index}`);
  assert.throws(() => plan(input), { code: 'PRICING_SOURCE_LIMIT' });
  assert.equal(membrane.priceTracking.sourceUrls.length, 5);
});

test('configuration reruns preserve the explicitly migrated AM70 identity and reject incomplete renames', () => {
  const input = fixture();
  for (const spec of SPECS.filter(spec => spec.migratedTitle)) {
    const entry = input.catalog.find(entry => entry.id === spec.id);
    entry.title = spec.migratedTitle;
    entry.priceTracking = { ...entry.priceTracking, matchTitle: 'Изоспан АМ 90 г/м² 43.75х1.6 м', packageSizeValue: '70', packageSizeUnits: ['м²'] };
  }
  const result = plan(input);
  for (const change of result.entries.filter(change => change.current.title.includes('рулон 70 м²'))) {
    assert.equal(change.suggested.title, change.current.title);
    assert.equal(change.suggested.priceTracking.packageSizeValue, '70');
    assert.equal(change.suggested.priceTracking.matchTitle, 'Изоспан АМ 90 г/м² 43.75х1.6 м');
  }
  delete input.catalog.find(entry => entry.id === 'fb576fea-973f-4c81-a690-f9c96644d223').priceTracking.packageSizeValue;
  assert.throws(() => plan(input), { code: 'PRICING_CONFIGURATION_PRECONDITION' });
});

test('unmigrated roll/plate bases and changed or missing known records fail without a partial plan', () => {
  for (const alter of [
    input => { input.catalog.find(entry => entry.id === 'f10727d2-59ce-4eb5-8de1-0fb8abab016c').unitId = '1'; },
    input => { delete input.catalog.find(entry => entry.id === 'c5310eff-db7b-44bd-bac0-879f01b895dc').priceTracking.packageQuantity; },
  ]) {
    const input = fixture(); alter(input);
    assert.throws(() => plan(input), { code: 'MATERIAL_UNITS_NOT_MIGRATED' });
  }
  for (const alter of [
    input => { input.catalog.pop(); },
    input => { input.catalog[0].title = 'Имитация брус сорт C'; },
    input => { input.catalog[0].type = 'work'; },
    input => { input.catalog[0].archived = true; },
    input => { input.catalog.push(structuredClone(input.catalog[0])); },
    input => { input.units.find(unit => unit.id === '5').value = 'шт.'; },
    input => { input.catalog[5].priceTracking.sourceUrls = ['http://prior-shop.example/product']; },
  ]) {
    const input = fixture(); alter(input); const before = structuredClone(input);
    assert.throws(() => plan(input)); assert.deepEqual(input, before);
  }
});

test('stale observations are cleared only when the canonical source identity changes', () => {
  const input = fixture(); input.catalog[0].priceObservation = { sourceUrl: 'https://old.example/product', price: '123.45' };
  const first = plan(input); assert.equal(first.entries[0].observationCleared, true);
  assert.equal(first.entries[0].suggested.priceObservation, undefined);
  const configured = { ...input, catalog: first.entries.map(entry => structuredClone(entry.suggested)) };
  configured.catalog[0].priceObservation = { sourceUrl: 'https://fresh.example/product', price: '123.45' };
  const repeated = plan(configured);
  assert.deepEqual(repeated.changes, { entries: 0, staleObservationsCleared: 0 });
  assert.ok(configured.catalog[0].priceObservation);
  // Canonical source identity intentionally stores coverage as a string, so
  // changing only its JSON representation must not discard a valid quote.
  const oil = configured.catalog.find(entry => entry.id === '8b253e2f-2a3d-4ede-9799-f39e806adf8c');
  oil.priceTracking.coverageM2PerLitre = 18; oil.priceObservation = { sourceUrl: 'https://fresh.example/oil' };
  const representationOnly = plan(configured).entries.find(entry => entry.id === oil.id);
  assert.equal(representationOnly.identityChanged, false); assert.equal(representationOnly.observationCleared, false);
  assert.deepEqual(representationOnly.suggested.priceObservation, oil.priceObservation);
});

function database({ busy = false, conflictAt = -1 } = {}) {
  let state = { ...fixture(), runs: [{ id: 'saved-run', entries: { 41: { price: '2500' } } }],
    templates: [{ id: 'template', revision: 3 }], history: [{ id: 'old-event' }] };
  const sql = []; let writes = 0;
  return { get state() { return state; }, sql,
    async transaction(work) {
      const before = structuredClone(state);
      try { return await work({ query: async (query, values = []) => {
        sql.push(query);
        if (/^SET |^LOCK TABLE /u.test(query)) return { rows: [] };
        if (query.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: !busy }] };
        if (query.startsWith('SELECT data, revision FROM estimate_catalog')) return { rows: state.catalog.map(data => ({ data: structuredClone(data), revision: String(data.revision) })) };
        if (query.startsWith('SELECT data FROM estimate_units')) return { rows: state.units.map(data => ({ data: structuredClone(data) })) };
        if (query.startsWith('UPDATE estimate_catalog')) {
          if (writes++ === conflictAt) return { rowCount: 0 };
          const index = state.catalog.findIndex(entry => entry.id === values[0] && entry.revision === values[3] && isDeepStrictEqual(entry, values[4]));
          if (index < 0) return { rowCount: 0 };
          state.catalog[index] = structuredClone(values[1]); return { rowCount: 1 };
        }
        throw Error('Forbidden configuration SQL: ' + query);
      } }); } catch (error) { state = before; throw error; }
    },
  };
}
test('PostgreSQL dry-run is read-only and reviewed CAS application is idempotent and preserves all historical data', async () => {
  const db = database(), original = structuredClone(db.state);
  const dryRun = await configurePostgres(db);
  assert.equal(dryRun.applied, false); assert.equal(dryRun.changes.entries, SPECS.length);
  assert.deepEqual(db.state, original);
  assert.ok(db.sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'));
  assert.equal(db.sql.some(query => /^LOCK |^UPDATE /u.test(query)), false);
  await assert.rejects(configurePostgres(db, { apply: true, expectPlan: 'f'.repeat(64) }), { code: 'PRICING_CONFIGURATION_CHANGED' });
  assert.deepEqual(db.state, original);
  const applied = await configurePostgres(db, { apply: true, expectPlan: dryRun.planSha256 });
  assert.equal(applied.applied, true); assert.equal(applied.priceChanges, 0); assert.equal(applied.historyEvents, 0);
  for (const entry of db.state.catalog) {
    const old = original.catalog.find(value => value.id === entry.id);
    assert.equal(entry.price, old.price); assert.equal(entry.unitId, old.unitId); assert.equal(entry.revision, old.revision + 1);
  }
  assert.deepEqual(db.state.runs, original.runs); assert.deepEqual(db.state.templates, original.templates); assert.deepEqual(db.state.history, original.history);
  const after = structuredClone(db.state);
  const repeated = await configurePostgres(db, { apply: true, expectPlan: dryRun.planSha256 });
  assert.equal(repeated.applied, false); assert.equal(repeated.changes.entries, 0); assert.deepEqual(db.state, after);
});
test('a busy pricebot or a conflict after earlier writes rolls back the entire configuration', async () => {
  const busy = database({ busy: true }), beforeBusy = structuredClone(busy.state);
  await assert.rejects(configurePostgres(busy, { apply: true, expectPlan: 'a'.repeat(64) }), { code: 'PRICE_REFRESH_BUSY' });
  assert.deepEqual(busy.state, beforeBusy);
  const conflict = database({ conflictAt: 6 }), beforeConflict = structuredClone(conflict.state);
  const checked = await configurePostgres(conflict);
  await assert.rejects(configurePostgres(conflict, { apply: true, expectPlan: checked.planSha256 }), { code: 'PRICING_CONFIGURATION_CONFLICT' });
  assert.deepEqual(conflict.state, beforeConflict);
});
test('configuration CLI defaults to dry-run and requires a reviewed hash for apply', () => {
  assert.deepEqual(parseArguments([]), { apply: false });
  assert.equal(parseArguments(['--postgres', '--dry-run']).apply, false);
  assert.equal(parseArguments(['--postgres', '--apply', '--expect-plan', 'a'.repeat(64)]).apply, true);
  assert.throws(() => parseArguments(['--apply'])); assert.throws(() => parseArguments(['--apply', '--dry-run']));
  assert.throws(() => parseArguments(['--expect-plan'])); assert.throws(() => parseArguments(['--input', 'unreviewed.json']));
  assert.equal(review(fixture()).plan.entries.length, SPECS.length);
});
