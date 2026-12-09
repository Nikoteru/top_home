const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DEFAULT_PRICE_SETTINGS, createFileMaterialPriceStore, createPostgresMaterialPriceStore } = require('../src/data/materialPriceStore');
const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
const { materialPriceSourceIdentity } = require('../src/utils/materialPriceSourceIdentity');
const { normalizeMaterialPriceConversion } = require('../src/utils/materialPriceConversion');

const material = { id: 'material', revision: 1, type: 'material', title: 'Крепёж', category: 'Стены', unitId: 'piece', price: '10', archived: false,
  description: 'Исходное описание', source: { key: 'workbook:4', name: 'estimate.xlsx', sheet: 'Смета', row: 4 },
  priceTracking: { enabled: true, query: 'Крепёж', sourceUrls: ['https://petrovich.ru/product/1'] } };
const runInput = { slotKey: '2026-12-04T06:00:00+03:00', startedAt: '2026-12-04T03:00:00.000Z', mode: 'apply' };
const evidence = { sourceUrl: 'https://petrovich.ru/product/1', sourceTitle: 'Крепёж', supplier: 'Поставщик', offersCount: 2,
  offers: [{ url: 'https://petrovich.ru/product/1', price: '12.3456', verified: true }, { url: 'https://lemanapro.ru/product/1', price: '13', verified: true }] };
function tempStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'material-prices-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'material-prices-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([material]));
  fs.writeFileSync(path.join(directory, 'estimate-units.json'), JSON.stringify([{ id: 'piece', value: 'шт.', label: 'Штука' }]));
  return { directory, store: createFileMaterialPriceStore(directory) };
}
function fakePostgres({ ready = true } = {}) {
  const db = { enabled: true, state: { ready, settings: null, runs: [], checks: [], history: [], catalog: [structuredClone(material)], units: [{ id: 'piece', value: 'шт.' }] }, queries: [], failCheck: false, failAudit: false, locked: false, released: [] };
  db.query = async (sql, params = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim(); db.queries.push({ sql: query, params: structuredClone(params) });
    if (query.startsWith('SET LOCAL ')) return { rows: [], rowCount: 0 };
    if (query.startsWith('SELECT to_regclass(')) return { rows: [{ ready: db.state.ready }], rowCount: 1 };
    if (query.startsWith('CREATE TABLE IF NOT EXISTS material_price_settings')) { db.state.ready = true; return { rows: [], rowCount: 0 }; }
    if (query.startsWith('LOCK TABLE ')) { if (query.includes('estimate_catalog')) db.onCatalogLock?.(); return { rows: [], rowCount: 0 }; }
    if (query === 'SELECT data FROM material_price_settings WHERE singleton' || query === 'SELECT data FROM material_price_settings WHERE singleton FOR SHARE') return { rows: db.state.settings ? [{ data: structuredClone(db.state.settings) }] : [], rowCount: db.state.settings ? 1 : 0 };
    if (query.startsWith('INSERT INTO material_price_settings ')) { db.state.settings = structuredClone(params[0]); return { rowCount: 1 }; }
    if (query.startsWith('INSERT INTO material_price_runs ')) {
      if (db.state.runs.some((run) => run.slotKey === params[1])) return { rowCount: 0 };
      db.state.runs.push(structuredClone(params[2])); return { rowCount: 1 };
    }
    if (query === 'SELECT data FROM material_price_runs WHERE id = $1 FOR UPDATE') {
      const current = db.state.runs.find((run) => run.id === params[0]); return { rows: current ? [{ data: structuredClone(current) }] : [], rowCount: current ? 1 : 0 };
    }
    if (query.startsWith('UPDATE material_price_runs SET data')) {
      const index = db.state.runs.findIndex((run) => run.id === params[0]); db.state.runs[index] = structuredClone(params[1]); return { rowCount: 1 };
    }
    if (query === 'SELECT id FROM material_price_runs WHERE id = $1 FOR SHARE') return { rows: [], rowCount: db.state.runs.some((run) => run.id === params[0]) ? 1 : 0 };
    if (query === 'SELECT data FROM estimate_catalog WHERE id = $1') {
      const current = db.state.catalog.find((entry) => entry.id === params[0]); return { rows: current ? [{ data: structuredClone(current) }] : [], rowCount: current ? 1 : 0 };
    }
    if (query === 'SELECT data FROM estimate_units WHERE id = $1 FOR SHARE') return { rows: db.state.units.filter(unit => unit.id === params[0]).map(data => ({ data: structuredClone(data) })), rowCount: 1 };
    if (query.startsWith('INSERT INTO material_price_history ')) {
      if (db.failAudit) throw new Error('injected unified audit failure');
      if (db.state.history.some((entry) => entry.originKey === params[3])) return { rowCount: 0 };
      db.state.history.push(structuredClone(params[4])); db.onHistoryInsert?.(); return { rowCount: 1 };
    }
    if (query.startsWith('UPDATE estimate_catalog SET data')) {
      assert.match(query, /WHERE id = \$1 AND revision = \$4(?: AND clock_timestamp\(\) < \$5::timestamptz)?$/u);
      if (params[4] && db.rejectCutoffUpdate) return { rowCount: 0 };
      const index = db.state.catalog.findIndex((entry) => entry.id === params[0] && entry.revision === params[3]);
      if (index < 0) return { rowCount: 0 };
      db.state.catalog[index] = structuredClone(params[1]); return { rowCount: 1 };
    }
    if (query.startsWith('INSERT INTO material_price_checks ')) {
      if (db.failCheck) throw new Error('injected history failure');
      if (!db.state.runs.some((run) => run.id === params[1])) throw Object.assign(new Error('missing run'), { code: '23503' });
      db.state.checks.push(structuredClone(params[3])); return { rowCount: 1 };
    }
    if (query.startsWith('SELECT data FROM material_price_runs ORDER BY')) return { rows: [...db.state.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id)).slice(0, params[0]).map((data) => ({ data: structuredClone(data) })) };
    if (query.startsWith('SELECT data FROM material_price_checks WHERE')) return { rows: db.state.checks.filter((check) => (!params[0] || check.runId === params[0]) && (!params[1] || check.catalogId === params[1]))
      .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt) || a.id.localeCompare(b.id)).slice(0, params[2]).map((data) => ({ data: structuredClone(data) })) };
    throw new Error(`Unsupported fake query: ${query}`);
  };
  db.transaction = async (work) => { const before = structuredClone(db.state); try { return await work(db); } catch (error) { db.state = before; throw error; } };
  db.getPool = () => ({ connect: async () => ({
    query: async (sql) => {
      if (sql.includes('pg_try_advisory_lock')) { if (db.locked) return { rows: [{ locked: false }] }; db.locked = true; return { rows: [{ locked: true }] }; }
      if (sql.includes('pg_advisory_unlock')) { db.locked = false; return { rows: [] }; }
      throw new Error('Unexpected lock query');
    }, release: (error) => db.released.push(error || null),
  }) });
  return db;
}

test('Postgres unified audit failure rolls back the robot catalog update and its successful check', async () => {
  const db = fakePostgres(); const store = createPostgresMaterialPriceStore(db);
  const run = await store.createPriceRun(runInput); const before = structuredClone(db.state);
  db.failAudit = true;
  await assert.rejects(store.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1,
    price: '12.3456', checkedAt: runInput.startedAt, evidence }), /unified audit failure/u);
  assert.deepEqual(db.state, before);
});

for (const backend of ['json', 'postgres']) {
  function fixture(t) { if (backend === 'postgres') { const db = fakePostgres(); return { db, store: createPostgresMaterialPriceStore(db) }; } return tempStore(t); }
  test(`${backend}: defaults, fixed configuration, settings validation and revision CAS`, async (t) => {
    const { store } = fixture(t);
    assert.deepEqual(await store.getPriceSettings(), DEFAULT_PRICE_SETTINGS);
    for (const patch of [{ minSources: 0 }, { minSources: 6 }, { minSources: 1.5 }, { maxChangePercent: 201 }, { minPriceToMedian: 0.49 }, { maxMaterialsPerRun: 0 }, { maxMaterialsPerRun: true }, { model: 'bad model' }, { model: 'qwen3:cloud' }]) {
      assert.equal((await store.savePriceSettings({ ...DEFAULT_PRICE_SETTINGS, enabled: true, ...patch }, 0)).status, 422);
    }
    const saved = await store.savePriceSettings({ ...DEFAULT_PRICE_SETTINGS, enabled: true, model: 'qwen2.5:0.5b', region: 'Другой регион', hours: [1], provider: 'remote', sourceDomains: ['untrusted.example'], minSources: '3' }, 0);
    assert.equal(saved.revision, 1); assert.equal(saved.minSources, 3); assert.equal(saved.region, 'Московская область'); assert.equal(saved.provider, 'ollama'); assert.deepEqual(saved.hours, [6, 10, 14, 18]);
    assert.deepEqual(saved.sourceDomains, DEFAULT_PRICE_SETTINGS.sourceDomains);
    assert.equal((await store.savePriceSettings({ ...saved, enabled: false }, 0)).status, 409);
    assert.equal((await store.getPriceSettings()).enabled, true);
  });

  test(`${backend}: a saved one-source minimum permits one verified price and records its tax basis in history`, async t => {
    const data = fixture(t), { store } = data;
    const settings = await store.savePriceSettings({ ...DEFAULT_PRICE_SETTINGS, enabled: true, minSources: '1' }, 0);
    assert.equal(settings.minSources, 1);
    assert.equal((await store.savePriceSettings({ ...settings, minSources: 0 }, settings.revision)).status, 422);
    const run = await store.createPriceRun(runInput);
    const one = { ...evidence, offersCount: 1, taxStatus: 'not-stated', offers: [{ ...evidence.offers[0], vatIncluded: null, retailPrice: true, taxStatus: 'not-stated' }] };
    const saved = await store.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1,
      expectedSettingsRevision: settings.revision, price: '12.3456', checkedAt: runInput.startedAt, evidence: one });
    assert.equal(saved.revision, 2);
    const updated = data.db ? data.db.state.catalog[0] : createFileEstimateCatalogStore(data.directory).getCatalogEntries()[0];
    assert.equal(updated.priceObservation.offersCount, 1);
    assert.equal(updated.priceObservation.taxStatus, 'not-stated');
    assert.equal(updated.priceObservation.offers[0].vatIncluded, null);
    const checks = await store.getPriceChecks(); assert.equal(checks.length, 1); assert.equal(checks[0].offers.length, 1);
    const history = data.db ? data.db.state.history : require('../src/data/materialPriceHistory').readFileHistory(data.directory);
    assert.equal(history.length, 1); assert.equal(history[0].actor.type, 'robot'); assert.equal(history[0].taxStatus, 'not-stated');
    if (data.db) assert.ok(data.db.queries.some(({ sql }) => sql === 'SELECT data FROM material_price_settings WHERE singleton FOR SHARE'));
  });

  test(`${backend}: the current saved minimum cannot be bypassed by a request count or request settings`, async t => {
    const data = fixture(t), { store } = data; const run = await store.createPriceRun(runInput);
    assert.equal((await store.getPriceSettings()).minSources, 2, 'The backward-compatible default remains two suppliers');
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12.3456', checkedAt: runInput.startedAt,
      minSources: 1, settings: { minSources: 1 }, evidence: { ...evidence, offersCount: 1, offers: [evidence.offers[0]] } };
    assert.equal((await store.applyMaterialPrice(input)).status, 422);
    assert.equal((await store.applyMaterialPrice({ ...input, evidence: { ...input.evidence, offersCount: 2 } })).status, 422);
    assert.deepEqual(await store.getPriceChecks(), []);
    const history = data.db ? data.db.state.history : require('../src/data/materialPriceHistory').readFileHistory(data.directory);
    assert.deepEqual(history, []);
    const saved = await store.savePriceSettings({ ...DEFAULT_PRICE_SETTINGS, enabled: true, minSources: 1 }, 0);
    const raised = await store.savePriceSettings({ ...saved, minSources: 2 }, saved.revision);
    assert.equal(raised.minSources, 2);
    assert.equal((await store.applyMaterialPrice(input)).status, 422, 'An omitted settings CAS still uses the live saved minimum');
  });

  test(`${backend}: a changed settings revision rejects a stale price before any catalog or history write`, async t => {
    const data = fixture(t), { store } = data; const run = await store.createPriceRun(runInput);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, expectedSettingsRevision: 0,
      price: '12.3456', checkedAt: runInput.startedAt, evidence };
    const saved = await store.savePriceSettings({ ...DEFAULT_PRICE_SETTINGS, enabled: true, minSources: 1 }, 0);
    assert.equal((await store.applyMaterialPrice(input)).status, 409);
    assert.equal((await store.applyMaterialPrice({ ...input, expectedSettingsRevision: '1' })).status, 409);
    assert.deepEqual(await store.getPriceChecks(), []);
    const unchanged = data.db ? data.db.state.catalog[0] : createFileEstimateCatalogStore(data.directory).getCatalogEntries()[0];
    assert.equal(unchanged.price, material.price); assert.equal(unchanged.revision, material.revision);
    assert.equal((await store.applyMaterialPrice({ ...input, expectedSettingsRevision: saved.revision })).revision, 2);
  });

  test(`${backend}: legacy default domains refresh on read without changing revisions or custom domain intent`, async (t) => {
    const data = fixture(t); const { store } = data;
    const old = { ...DEFAULT_PRICE_SETTINGS, revision: 1, enabled: true,
      sourceDomains: ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru'] };
    const set = values => data.db ? data.db.state.settings = structuredClone(values)
      : fs.writeFileSync(path.join(data.directory, 'material-price-settings.json'), JSON.stringify(values));
    set(old);
    const read = await store.getPriceSettings();
    assert.equal(read.revision, 1); assert.equal(read.enabled, true);
    assert.deepEqual(read.sourceDomains, DEFAULT_PRICE_SETTINGS.sourceDomains);
    const persisted = data.db ? data.db.state.settings : JSON.parse(fs.readFileSync(path.join(data.directory, 'material-price-settings.json'), 'utf8'));
    assert.deepEqual(persisted, old);
    set({ ...old, sourceDomains: ['elka-palka.ru', 'gostles.ru', 'petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru'] });
    const expanded = await store.getPriceSettings();
    assert.deepEqual(expanded.sourceDomains, DEFAULT_PRICE_SETTINGS.sourceDomains);
    assert.ok(expanded.sourceDomains.includes('emwoody.ru'));
    assert.ok(expanded.sourceDomains.includes('shop.rvul.ru'));
    const custom = { ...old, sourceDomains: ['elka-palka.ru', 'supplier.example'] };
    set(custom); assert.deepEqual((await store.getPriceSettings()).sourceDomains, custom.sourceDomains);
    if (data.db) assert.ok(!data.db.queries.some(({ sql }) => /^(?:CREATE|INSERT|UPDATE|DELETE)/u.test(sql)));
  });

  test(`${backend}: changed unit semantics and aborted writes do not create price events`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: runInput.startedAt,
      evidence: { ...evidence, sourceIdentity: materialPriceSourceIdentity(material, 'м3') } };
    assert.equal((await store.applyMaterialPrice(input)).status, 409);
    const controller = new AbortController(); controller.abort();
    assert.equal((await store.applyMaterialPrice({ ...input, evidence, signal: controller.signal })).status, 422);
    assert.deepEqual(await store.getPriceChecks(), []);
    assert.deepEqual(data.db ? data.db.state.catalog : createFileEstimateCatalogStore(data.directory).getCatalogEntries(), [material]);
    assert.deepEqual(data.db ? data.db.state.history : require('../src/data/materialPriceHistory').readFileHistory(data.directory), []);
  });

  test(`${backend}: live price confirmations validate revision and unit without changing catalog or audit`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '10.00', checkedAt: runInput.startedAt,
      evidence: { ...evidence, sourceIdentity: materialPriceSourceIdentity(material, 'шт.') } };
    const baseline = data.db ? structuredClone(data.db.state) : fs.readFileSync(path.join(data.directory, 'estimate-catalog.json'), 'utf8');
    assert.equal((await store.confirmMaterialPrice(input)).unchanged, true);
    assert.equal((await store.confirmMaterialPrice({ ...input, price: '12', confirmOnly: false })).status, 409, 'confirmation cannot become an update');
    assert.equal((await store.confirmMaterialPrice({ ...input, expectedRevision: 0 })).status, 409);
    assert.equal((await store.confirmMaterialPrice({ ...input, evidence: { ...input.evidence,
      sourceIdentity: materialPriceSourceIdentity(material, 'м³') } })).status, 409, 'unit validation precedes no-change confirmation');
    if (data.db) data.db.state.units[0].value = 'кг';
    else fs.writeFileSync(path.join(data.directory, 'estimate-units.json'), JSON.stringify([{ id: 'piece', value: 'кг' }]));
    assert.equal((await store.confirmMaterialPrice(input)).status, 409, 'a changed live unit invalidates an otherwise equal price');
    if (data.db) data.db.state.units[0].value = 'шт.';
    else fs.writeFileSync(path.join(data.directory, 'estimate-units.json'), JSON.stringify([{ id: 'piece', value: 'шт.', label: 'Штука' }]));
    const controller = new AbortController(); controller.abort();
    assert.equal((await store.confirmMaterialPrice({ ...input, signal: controller.signal })).status, 422);
    assert.equal((await store.confirmMaterialPrice({ ...input, notAfter: new Date(Date.now() - 1000).toISOString() })).status, 422);
    assert.deepEqual(data.db ? data.db.state : fs.readFileSync(path.join(data.directory, 'estimate-catalog.json'), 'utf8'), baseline);
    assert.deepEqual(await store.getPriceChecks(), []);
    if (data.db) {
      assert.ok(data.db.queries.some(({ sql }) => sql === 'SELECT data FROM estimate_units WHERE id = $1 FOR SHARE'));
      assert.ok(!data.db.queries.some(({ sql }) => /^(?:UPDATE estimate_catalog|INSERT INTO material_price_(?:checks|history))/u.test(sql)));
    }
    else assert.deepEqual(require('../src/data/materialPriceHistory').readFileHistory(data.directory), []);
  });

  test(`${backend}: converted robot prices retain the source calculation in catalog, check and immutable history`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const conversion = { sourcePrice: '120', sourceUnit: 'кг', supplierUnit: 'килограмм', targetUnit: 'шт.', factor: '0.1',
      quantityPerSourceUnit: '10', formula: '120 / 10 = 12', evidenceQuote: 'Масса одного изделия 0,1 кг. Цена с НДС 120 руб/кг.' };
    const convertedEvidence = { ...evidence, conversion, offers: evidence.offers.map((offer, index) => ({ ...offer,
      price: index ? '13' : '12', unit: 'шт.', ...(index ? {} : { conversion }) })) };
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: runInput.startedAt, evidence: convertedEvidence };
    assert.equal((await store.applyMaterialPrice({ ...input, evidence: { ...convertedEvidence,
      conversion: { ...conversion, factor: '0' } } })).status, 422);
    assert.deepEqual(await store.getPriceChecks(), []);
    const saved = await store.applyMaterialPrice(input);
    assert.equal(saved.revision, 2);
    const updated = data.db ? data.db.state.catalog[0] : createFileEstimateCatalogStore(data.directory).getCatalogEntries()[0];
    const canonical = normalizeMaterialPriceConversion(conversion);
    assert.ok(canonical);
    assert.deepEqual(updated.priceObservation.conversion, canonical);
    assert.deepEqual(updated.priceObservation.offers[0].conversion, canonical);
    assert.equal(updated.unitId, material.unitId);
    const [check] = await store.getPriceChecks();
    assert.deepEqual(check.conversion, canonical); assert.deepEqual(check.offers[0].conversion, canonical);
    const events = data.db ? data.db.state.history : require('../src/data/materialPriceHistory').readFileHistory(data.directory);
    assert.equal(events.length, 1); assert.equal(events[0].actor.type, 'robot');
    assert.deepEqual(events[0].conversion, canonical);
    assert.equal(events[0].newPrice, '12'); assert.equal(events[0].unitValue, 'шт.');
    assert.equal(events[0].sourceUrl, evidence.sourceUrl);
  });

  test(`${backend}: one run per slot and filtered history with immutable run identity`, async (t) => {
    const { store } = fixture(t); const run = await store.createPriceRun(runInput);
    assert.ok(run.id); assert.equal((await store.createPriceRun(runInput)).status, 409);
    const check = await store.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: runInput.startedAt, status: 'rejected', reason: 'Нет двух независимых источников', oldPrice: '10', offers: [] });
    assert.ok(check.id); assert.equal((await store.getPriceChecks({ runId: run.id, catalogId: material.id, limit: 1 })).length, 1);
    assert.deepEqual(await store.getPriceChecks({ catalogId: 'other' }), []);
    const finished = await store.finishPriceRun(run.id, { id: 'forged', slotKey: 'forged', status: 'completed', updated: 0, rejected: 1 });
    assert.equal(finished.id, run.id); assert.equal(finished.slotKey, run.slotKey); assert.equal(finished.rejected, 1);
    assert.equal((await store.getPriceRuns({ limit: 1 }))[0].id, run.id);
  });

  test(`${backend}: atomic material update keeps provenance, rejects stale/unsafe updates, and records history`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12.3456', checkedAt: runInput.startedAt, evidence };
    assert.equal((await store.applyMaterialPrice({ ...input, expectedRevision: 0 })).status, 409);
    assert.equal((await store.applyMaterialPrice({ ...input, evidence: { ...evidence, offers: evidence.offers.map((offer) => ({ ...offer, verified: false })) } })).status, 422);
    assert.equal((await store.applyMaterialPrice({ ...input, evidence: { ...evidence, offers: [evidence.offers[0], { ...evidence.offers[1], url: 'https://www.petrovich.ru/product/2' }] } })).status, 422);
    const result = await store.applyMaterialPrice(input);
    assert.equal(result.revision, 2); assert.ok(result.checkId);
    const updated = data.db ? data.db.state.catalog[0] : createFileEstimateCatalogStore(data.directory).getCatalogEntries()[0];
    assert.equal(updated.price, '12.3456'); assert.equal(updated.priceObservation.offersCount, 2);
    assert.deepEqual(updated.priceObservation.sourceIdentity, materialPriceSourceIdentity(material, 'шт.'));
    assert.deepEqual((await store.getPriceChecks())[0].sourceIdentity, updated.priceObservation.sourceIdentity);
    assert.deepEqual(updated.source, material.source); assert.deepEqual(updated.priceTracking, material.priceTracking); assert.equal(updated.unitId, material.unitId);
    const checks = await store.getPriceChecks({ runId: run.id }); assert.equal(checks.length, 1); assert.equal(checks[0].oldPrice, '10'); assert.equal(checks[0].newPrice, '12.3456');
    assert.equal((await store.applyMaterialPrice(input)).status, 409);
    const unchanged = await store.applyMaterialPrice({ ...input, expectedRevision: 2, price: '12.345600' });
    assert.equal(unchanged.unchanged, true); assert.equal(unchanged.revision, 2); assert.equal((await store.getPriceChecks()).length, 1);
    const work = { ...updated, type: 'work' };
    if (data.db) data.db.state.catalog[0] = work; else fs.writeFileSync(path.join(data.directory, 'estimate-catalog.json'), JSON.stringify([work]));
    assert.equal((await store.applyMaterialPrice({ ...input, expectedRevision: 2 })).status, 422);
    const archived = { ...updated, archived: true };
    if (data.db) data.db.state.catalog[0] = archived; else fs.writeFileSync(path.join(data.directory, 'estimate-catalog.json'), JSON.stringify([archived]));
    assert.equal((await store.applyMaterialPrice({ ...input, expectedRevision: 2 })).status, 422);
  });

  test(`${backend}: concurrent run locks return busy and release after errors`, async (t) => {
    const { store } = fixture(t); let finish; let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const held = store.runWithPriceLock(async () => { entered(); await new Promise((resolve) => { finish = resolve; }); return { completed: true }; });
    await started;
    assert.deepEqual(await store.runWithPriceLock(async () => assert.fail('busy callback must not execute')), { locked: false });
    finish(); assert.deepEqual(await held, { completed: true });
    await assert.rejects(store.runWithPriceLock(async () => { throw new Error('provider failed'); }), /provider failed/u);
    assert.equal(await store.runWithPriceLock(async () => 42), 42);
  });

  test(`${backend}: blank prices can be filled while disabled tracking and zero auto-prices cannot change the catalog`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const setMaterial = (entry) => { if (data.db) data.db.state.catalog[0] = entry; else fs.writeFileSync(path.join(data.directory, 'estimate-catalog.json'), JSON.stringify([entry])); };
    const blank = { ...material, price: '' }; setMaterial(blank);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12.3456', checkedAt: runInput.startedAt, evidence };
    assert.equal((await store.applyMaterialPrice(input)).revision, 2);
    assert.equal((await store.getPriceChecks())[0].oldPrice, '');
    setMaterial({ ...blank, priceTracking: { ...material.priceTracking, enabled: false } });
    assert.equal((await store.applyMaterialPrice(input)).status, 422);
    setMaterial(blank);
    for (const price of ['0', '0.000000', '000.00']) assert.equal((await store.applyMaterialPrice({ ...input, price })).status, 422);
    assert.equal((await store.getPriceChecks()).length, 1, 'rejected writes create no successful history records');
  });

  test(`${backend}: expired and invalid optional write deadlines cannot change a material price`, async (t) => {
    const data = fixture(t); const { store } = data; const run = await store.createPriceRun(runInput);
    const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: runInput.startedAt, evidence };
    for (const notAfter of [new Date(Date.now() - 1000).toISOString(), 'invalid']) {
      assert.equal((await store.applyMaterialPrice({ ...input, notAfter })).status, 422);
    }
    assert.deepEqual(await store.getPriceChecks(), []);
    assert.equal((await store.applyMaterialPrice({ ...input, notAfter: new Date(Date.now() + 60000).toISOString() })).revision, 2);
    if (data.db) {
      assert.ok(data.db.queries.some(({ sql }) => sql === "SET LOCAL lock_timeout = '5s'"));
      assert.ok(data.db.queries.some(({ sql }) => sql === "SET LOCAL statement_timeout = '15s'"));
      assert.ok(data.db.queries.some(({ sql }) => sql.includes('clock_timestamp() < $5::timestamptz')));
    }
  });
}

test('Postgres rechecks deadline after acquiring the catalog lock and guards the final UPDATE using database time', async (t) => {
  const db = fakePostgres(); const store = createPostgresMaterialPriceStore(db); const run = await store.createPriceRun(runInput);
  let time = Date.now(); const notAfter = new Date(time + 1000).toISOString();
  t.mock.method(Date, 'now', () => time);
  const input = { runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: runInput.startedAt, evidence, notAfter };
  db.onCatalogLock = () => { time += 2000; };
  assert.equal((await store.applyMaterialPrice(input)).status, 422);
  assert.deepEqual(db.state.catalog, [material]); assert.deepEqual(db.state.checks, []);
  db.onCatalogLock = null; db.rejectCutoffUpdate = true;
  assert.equal((await store.applyMaterialPrice({ ...input, notAfter: new Date(time + 1000).toISOString() })).status, 422);
  assert.deepEqual(db.state.catalog, [material]); assert.deepEqual(db.state.checks, []);
});

test('Postgres history insert failure rolls back the catalog price and revision', async () => {
  const db = fakePostgres(); const store = createPostgresMaterialPriceStore(db); const run = await store.createPriceRun(runInput); db.failCheck = true;
  await assert.rejects(store.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: runInput.startedAt, evidence }), /injected history failure/u);
  assert.deepEqual(db.state.catalog, [material]); assert.deepEqual(db.state.checks, []);
});

test('Postgres cancellation while recording evidence rolls back price, check and unified history together', async () => {
  const db = fakePostgres(); const store = createPostgresMaterialPriceStore(db); const run = await store.createPriceRun(runInput);
  const controller = new AbortController(); db.onHistoryInsert = () => controller.abort();
  await assert.rejects(store.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1,
    price: '12', checkedAt: runInput.startedAt, evidence, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(db.state.catalog, [material]); assert.deepEqual(db.state.checks, []); assert.deepEqual(db.state.history, []);
});

test('Postgres deadline reached during evidence writes rolls back its price and history', async (t) => {
  const db = fakePostgres(); const store = createPostgresMaterialPriceStore(db); const run = await store.createPriceRun(runInput);
  let time = Date.now(); const notAfter = new Date(time + 1000).toISOString();
  t.mock.method(Date, 'now', () => time); db.onHistoryInsert = () => { time += 2000; };
  await assert.rejects(store.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1,
    price: '12', checkedAt: runInput.startedAt, evidence, notAfter }), { code: 'PRICE_WINDOW_EXPIRED' });
  assert.deepEqual(db.state.catalog, [material]); assert.deepEqual(db.state.checks, []); assert.deepEqual(db.state.history, []);
});

test('Postgres ordinary reads do not perform DDL and missing schema stays read-only', async () => {
  const db = fakePostgres({ ready: false }); const store = createPostgresMaterialPriceStore(db);
  assert.deepEqual(await store.getPriceSettings(), DEFAULT_PRICE_SETTINGS); assert.deepEqual(await store.getPriceRuns(), []); assert.deepEqual(await store.getPriceChecks(), []);
  assert.ok(!db.queries.some(({ sql }) => /^(?:CREATE|INSERT|UPDATE|DELETE)/u.test(sql)));
  await store.ensurePriceSchema(); assert.equal(db.state.ready, true); assert.ok(db.queries.some(({ sql }) => sql.startsWith('CREATE TABLE')));
});

test('JSON write-ahead recovery makes both catalog price and audit history visible after a crash', (t) => {
  const { directory, store } = tempStore(t);
  const next = { ...material, revision: 2, price: '12' }; const check = { id: 'recovered-check', runId: 'run', catalogId: material.id, status: 'updated', checkedAt: runInput.startedAt };
  fs.writeFileSync(path.join(directory, 'material-price-transaction.json'), JSON.stringify({ version: 1, catalog: [next], checks: [check] }));
  assert.equal(createFileEstimateCatalogStore(directory).getCatalogEntries()[0].price, '12');
  assert.equal(store.getPriceChecks()[0].id, 'recovered-check');
  assert.equal(fs.existsSync(path.join(directory, 'material-price-transaction.json')), false);
  fs.writeFileSync(path.join(directory, 'material-price-run.lock'), JSON.stringify({ pid: 2147483647, token: 'dead-owner' }));
  return store.runWithPriceLock(async () => 'recovered').then(async (value) => {
    assert.equal(value, 'recovered');
    const lease = path.join(directory, 'material-price-run.lock');
    fs.writeFileSync(lease, ''); fs.utimesSync(lease, new Date(0), new Date(0));
    assert.equal(await store.runWithPriceLock(async () => 'partial-lease-recovered'), 'partial-lease-recovered');
  });
});

test('catalog manual saves validate/preserve tracking and clear observations only when price changes', (t) => {
  const { directory } = tempStore(t); const catalog = createFileEstimateCatalogStore(directory);
  const observed = { ...material, priceObservation: { checkedAt: runInput.startedAt, sourceUrl: evidence.sourceUrl } };
  fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([observed]));
  assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...material, priceTracking: { enabled: true, query: 'x'.repeat(501), sourceUrls: [] } }).status, 422);
  assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...material, priceTracking: { enabled: true, query: '', sourceUrls: ['http://example.test'] } }).status, 422);
  const draft = { ...material, priceTracking: undefined, priceObservation: { forged: true }, category: 'Новая категория', description: 'Новое описание', price: '10.00' };
  assert.equal(catalog.saveCatalogEntry(material.id, 1, draft).revision, 2);
  const kept = catalog.getCatalogEntries()[0]; assert.deepEqual(kept.priceTracking, material.priceTracking); assert.deepEqual(kept.priceObservation, observed.priceObservation);
  assert.equal(catalog.saveCatalogEntry(material.id, 2, { ...kept, price: '20' }).revision, 3);
  assert.equal(catalog.getCatalogEntries()[0].priceObservation, undefined);
});

test('changing a catalog item title, unit or type clears stale price provenance at an unchanged price', (t) => {
  const { directory } = tempStore(t); const catalog = createFileEstimateCatalogStore(directory);
  fs.writeFileSync(path.join(directory, 'estimate-units.json'), JSON.stringify([{ id: 'piece', value: 'шт.' }, { id: 'package', value: 'упак.' }]));
  const observed = { ...material, priceObservation: { checkedAt: runInput.startedAt, sourceUrl: evidence.sourceUrl } };
  for (const change of [{ title: 'Другой материал' }, { unitId: 'package' }, { type: 'work' }]) {
    fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([observed]));
    assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...material, ...change }).revision, 2);
    assert.equal(catalog.getCatalogEntries()[0].priceObservation, undefined);
    assert.deepEqual(catalog.getCatalogEntries()[0].priceTracking, material.priceTracking);
  }
});

test('changing the curated price identity clears stale provenance but editing its search query preserves it', (t) => {
  const { directory } = tempStore(t); const catalog = createFileEstimateCatalogStore(directory);
  const observed = { ...material, priceTracking: { ...material.priceTracking, matchTitle: 'Крепёж 6х80' },
    priceObservation: { checkedAt: runInput.startedAt, sourceUrl: evidence.sourceUrl } };
  fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([observed]));
  assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...material, priceTracking: { query: 'Новый поиск' } }).revision, 2);
  const kept = catalog.getCatalogEntries()[0];
  assert.deepEqual(kept.priceObservation, observed.priceObservation);
  assert.equal(kept.priceTracking.matchTitle, 'Крепёж 6х80');
  assert.equal(catalog.saveCatalogEntry(material.id, 2, { ...material, priceTracking: { matchTitle: 'Крепёж 8х100' } }).revision, 3);
  assert.equal(catalog.getCatalogEntries()[0].priceObservation, undefined);
});

test('manual source or tracking changes invalidate provenance while reordered equivalent URLs preserve it', (t) => {
  const { directory } = tempStore(t); const catalog = createFileEstimateCatalogStore(directory);
  const observed = { ...material, priceTracking: { ...material.priceTracking, sourceUrls: [evidence.offers[0].url, evidence.offers[1].url] },
    priceObservation: { checkedAt: runInput.startedAt, sourceUrl: evidence.sourceUrl } };
  for (const patch of [{ enabled: false }, { sourceUrls: ['https://petrovich.ru/product/different'] }, { sourceUrls: [] }]) {
    fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([observed]));
    assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...observed, priceTracking: patch }).revision, 2);
    assert.equal(catalog.getCatalogEntries()[0].priceObservation, undefined);
  }
  fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([observed]));
  assert.equal(catalog.saveCatalogEntry(material.id, 1, { ...observed,
    priceTracking: { sourceUrls: [...observed.priceTracking.sourceUrls].reverse() } }).revision, 2);
  assert.deepEqual(catalog.getCatalogEntries()[0].priceObservation, observed.priceObservation);
  assert.deepEqual(require('../src/data/materialPriceHistory').readFileHistory(directory), []);
});
