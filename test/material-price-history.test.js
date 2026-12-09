const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
const { createFileMaterialPriceStore } = require('../src/data/materialPriceStore');
const { createFileMaterialPriceHistoryStore, createPostgresMaterialPriceHistoryStore,
  normalizeEvent, buildPriceHistoryEvent, ROBOT_ACTOR } = require('../src/data/materialPriceHistory');

const user = { type: 'user', id: 'manager', username: 'operator', role: 'manager' };
const units = [{ id: 'piece', value: 'шт.', label: 'Штука' }, { id: 'pack', value: 'уп.', label: 'Упаковка' }];
const values = { type: 'material', title: 'Крепёж', category: 'Стены', unitId: 'piece', price: '10.123456789123456789', description: '', archived: false };
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'material-price-audit-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'material-price-audit-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const write = (filename, data) => fs.writeFileSync(path.join(directory, filename), JSON.stringify(data));
  write('estimate-units.json', units);
  return { directory, write, catalog: createFileEstimateCatalogStore(directory), prices: createFileMaterialPriceStore(directory),
    history: createFileMaterialPriceHistoryStore(directory) };
}
const importRow = (row, overrides = {}) => ({ ...values, unit: 'шт.', source: { key: `file:row:${row}`, name: 'catalog.xlsx', sheet: 'Смета', row }, ...overrides });

test('robot history preserves the truthful VAT basis without adding tax claims to manual changes', () => {
  const current = { ...values, id: 'tax-material', revision: 1 };
  const saved = { ...current, price: '20', revision: 2 };
  const input = { current, saved, actor: ROBOT_ACTOR, unitValue: 'шт.', taxStatus: 'not-stated' };
  const event = buildPriceHistoryEvent(input);
  assert.equal(event.taxStatus, 'not-stated');
  assert.equal(normalizeEvent(event).taxStatus, 'not-stated');
  assert.throws(() => buildPriceHistoryEvent({ ...input, taxStatus: 'invented' }));
  assert.equal(buildPriceHistoryEvent({ ...input, actor: user }).taxStatus, undefined);
});

test('manual history records exact prices and trusted actor, skips equivalent decimals and captures clearing', async (t) => {
  const { catalog, history } = fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { ...values, actor: { type: 'robot', id: 'forged' } }, { actor: user });
  let events = history.getPriceHistory(created.id);
  assert.equal(events.length, 1); assert.deepEqual(events[0].actor, user);
  assert.equal(events[0].oldPrice, ''); assert.equal(events[0].newPrice, values.price);
  assert.equal(events[0].unitValue, 'шт.'); assert.equal(events[0].catalogRevision, 1);
  assert.equal(catalog.saveCatalogEntry(created.id, 0, { ...values, price: '100' }, { actor: user }).status, 409);
  assert.equal(catalog.saveCatalogEntry(created.id, 1, { ...values, price: `${values.price}0`, title: 'Название изменено', unitId: 'pack' }).revision, 2);
  assert.equal(history.getPriceHistory(created.id).length, 1, 'reformat and metadata alone do not claim a price change');
  assert.equal(catalog.saveCatalogEntry(created.id, 2, { ...values, unitId: 'pack', price: '22.0001' }).revision, 3);
  events = history.getPriceHistory(created.id);
  const changed = events.find((event) => event.catalogRevision === 3);
  assert.deepEqual(changed.actor, { type: 'unknown', id: 'unknown' });
  assert.equal(changed.oldPrice, `${values.price}0`); assert.equal(changed.oldUnitValue, 'уп.');
  assert.equal(catalog.saveCatalogEntry(created.id, 3, { ...values, unitId: 'piece', price: '' }, { actor: user }).revision, 4);
  const cleared = history.getPriceHistory(created.id).find((event) => event.catalogRevision === 4);
  assert.equal(cleared.oldPrice, '22.0001'); assert.equal(cleared.newPrice, '');
  assert.equal(cleared.unitValue, 'шт.'); assert.equal(cleared.oldUnitId, 'pack'); assert.equal(cleared.oldUnitValue, 'уп.');
  assert.equal(events.find((event) => event.catalogRevision === 1).catalogTitle, values.title, 'old title snapshot is immutable');
});

test('work prices are excluded and work becoming material starts an initial material event', (t) => {
  const { catalog, history } = fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { ...values, type: 'work' });
  assert.deepEqual(history.getPriceHistory(created.id), []);
  catalog.saveCatalogEntry(created.id, 1, values, { actor: user });
  const [event] = history.getPriceHistory(created.id);
  assert.equal(event.oldPrice, ''); assert.equal(event.oldType, 'work'); assert.equal(event.newType, 'material');
  catalog.saveCatalogEntry(created.id, 2, { ...values, type: 'work', price: '90' });
  assert.equal(history.getPriceHistory(created.id).length, 1, 'conversion does not delete the previous material history');
});

test('snapshot metadata preserves existing newlines, long units and long account names', (t) => {
  const { catalog, history, write } = fixture(t);
  const unitValue = `длинная единица\n${'x'.repeat(10000)}`;
  const actor = { ...user, username: `operator\t${'y'.repeat(10000)}` };
  write('estimate-units.json', [{ ...units[0], value: unitValue }]);
  const created = catalog.saveCatalogEntry(null, null, { ...values, title: 'Крепёж\nиз каталога' }, { actor });
  const [event] = history.getPriceHistory(created.id);
  assert.equal(event.catalogTitle, 'Крепёж\nиз каталога'); assert.equal(event.unitValue, unitValue); assert.deepEqual(event.actor, actor);
});

test('import creates only initial material price events with trusted actor and is idempotent', (t) => {
  const { catalog, history, directory } = fixture(t);
  const rows = [importRow(1), importRow(2, { type: 'work' }), importRow(3, { price: '' })];
  catalog.importCatalogEntries(rows, { apply: false, actor: user });
  assert.equal(fs.existsSync(path.join(directory, 'material-price-history.json')), false);
  const result = catalog.importCatalogEntries(rows, { apply: true, actor: user });
  assert.equal(result.created, 3);
  const [event] = history.getPriceHistory(result.preview[0].id);
  assert.deepEqual(event.actor, user); assert.equal(event.reason, 'Импорт справочника');
  assert.deepEqual(history.getPriceHistory(result.preview[1].id), []);
  assert.deepEqual(history.getPriceHistory(result.preview[2].id), []);
  assert.equal(catalog.importCatalogEntries(rows, { apply: true }).created, 0);
  assert.equal(history.getPriceHistory(result.preview[0].id).length, 1);
});

test('JSON import failure before journal commit restores units and commits neither prices nor audit', (t) => {
  const { catalog, directory } = fixture(t);
  const before = fs.readFileSync(path.join(directory, 'estimate-units.json'), 'utf8');
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'material-price-transaction.json') throw new Error('injected journal failure');
    return rename(from, to);
  });
  assert.throws(() => catalog.importCatalogEntries([importRow(1, { unit: 'новая единица' })], { apply: true }), /journal failure/u);
  mocked.mock.restore();
  assert.equal(fs.readFileSync(path.join(directory, 'estimate-units.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(directory, 'estimate-catalog.json')), false);
  assert.equal(fs.existsSync(path.join(directory, 'material-price-history.json')), false);
});

test('JSON import crash after journal commit keeps new units and recovers catalog/checks/history together', (t) => {
  const { catalog, history, directory } = fixture(t);
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'material-price-history.json') throw new Error('injected recovery interruption');
    return rename(from, to);
  });
  assert.throws(() => catalog.importCatalogEntries([importRow(1, { unit: 'новая единица' })], { apply: true }), /recovery interruption/u);
  assert.equal(fs.existsSync(path.join(directory, 'material-price-transaction.json')), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'estimate-units.json'), 'utf8')).length, 3);
  mocked.mock.restore();
  const [entry] = catalog.getCatalogEntries();
  assert.equal(history.getPriceHistory(entry.id).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'material-price-checks.json'), 'utf8')), []);
  assert.equal(fs.existsSync(path.join(directory, 'material-price-transaction.json')), false);
});

test('robot writes one immutable event tied to its exact successful check and backfill does not duplicate it', (t) => {
  const { catalog, prices, history } = fixture(t);
  const created = catalog.saveCatalogEntry(null, null, values, { actor: user });
  const run = prices.createPriceRun({ slotKey: 'fixture', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  const result = prices.applyMaterialPrice({ runId: run.id, catalogId: created.id, expectedRevision: 1, price: '12.123456789123456789', checkedAt: run.startedAt,
    actor: user, evidence: { sourceUrl: 'https://strmir.ru/product/1', sourceTitle: 'Подтверждённая цена', supplier: 'Магазин', offersCount: 2,
      offers: [{ url: 'https://strmir.ru/product/1', price: '12', verified: true }, { url: 'https://elka-palka.ru/product/2', price: '13', verified: true }] } });
  assert.equal(result.revision, 2);
  const event = history.getPriceHistory(created.id).find((entry) => entry.actor.type === 'robot');
  assert.deepEqual(event.actor, ROBOT_ACTOR); assert.equal(event.originKey, `check:${result.checkId}`);
  assert.equal(event.unitValue, 'шт.'); assert.equal(event.sourceUrl, 'https://strmir.ru/product/1');
  assert.equal(event.catalogRevision, 2); assert.equal(event.newPrice, '12.123456789123456789');
  assert.equal(prices.getPriceChecks()[0].appliedAt, event.changedAt);
  assert.equal(history.migratePriceHistory({ apply: true }).inserted, 0);
  assert.equal(history.getPriceHistory(created.id).length, 2);
});

test('conversion calculations belong to robot history only and malformed metadata is rejected', () => {
  const conversion = { sourcePrice: '120', sourceUnit: 'кг', targetUnit: 'шт.', factor: '0.1', quantityPerSourceUnit: '10', formula: '120 / 10 = 12' };
  const base = { catalogId: 'material', changedAt: '2026-12-05T03:00:00.000Z', oldPrice: '10', newPrice: '12', catalogRevision: 2, conversion };
  assert.equal(normalizeEvent({ ...base, actor: user }).conversion, undefined, 'manual price edits never inherit a robot calculation');
  assert.deepEqual(normalizeEvent({ ...base, actor: ROBOT_ACTOR }).conversion,
    require('../src/utils/materialPriceConversion').normalizeMaterialPriceConversion(conversion));
  assert.throws(() => normalizeEvent({ ...base, actor: ROBOT_ACTOR, conversion: { ...conversion, factor: '0' } }), /пересчёт|пересчет/u);
});

test('file backfill only records actually updated apply checks and labels incomplete historical snapshots honestly', (t) => {
  const { write, history, directory } = fixture(t);
  write('material-price-runs.json', [{ id: 'apply', mode: 'apply' }, { id: 'preview', mode: 'dry-run' }]);
  const base = { catalogId: 'material', checkedAt: '2026-12-05T03:00:00.000Z', oldPrice: '10', newPrice: '11.1234' };
  write('material-price-checks.json', [{ ...base, id: 'actual', status: 'updated', runId: 'apply' },
    { ...base, id: 'preview', status: 'updated', runId: 'preview' },
    ...['unchanged', 'skipped', 'conflict', 'error'].map((status) => ({ ...base, id: status, status, runId: 'apply' }))]);
  assert.equal(history.migratePriceHistory().pending, 1);
  assert.equal(fs.existsSync(path.join(directory, 'material-price-history.json')), false);
  assert.equal(history.migratePriceHistory({ apply: true }).inserted, 1);
  assert.equal(history.migratePriceHistory({ apply: true }).inserted, 0);
  const [event] = history.getPriceHistory('material');
  assert.equal(event.unitValue, ''); assert.equal(event.catalogTitle, ''); assert.equal(event.catalogRevision, null);
  assert.equal(event.originKey, 'check:actual'); assert.equal(event.timeBasis, 'check-start'); assert.deepEqual(event.actor, ROBOT_ACTOR);
});

test('history cursor pages same-time events stably and rejects malformed cursors without writing', (t) => {
  const { history, write, directory } = fixture(t);
  const changedAt = '2026-12-05T03:00:00.000Z';
  write('material-price-history.json', Array.from({ length: 60 }, (_, index) => normalizeEvent({ id: String(index).padStart(3, '0'), catalogId: 'material', changedAt,
    oldPrice: '10', newPrice: '11', catalogTitle: values.title, unitId: 'piece', unitValue: 'шт.', catalogRevision: index + 1 })));
  const page = history.getPriceHistory('material', { limit: 51 });
  assert.equal(page.length, 51); assert.equal(page[0].id, '059');
  const last = page[49]; const next = history.getPriceHistory('material', { before: `${last.changedAt}|${last.id}` });
  assert.equal(next.length, 10); assert.equal(next[0].id, '009');
  const before = fs.readFileSync(path.join(directory, 'material-price-history.json'), 'utf8');
  for (const cursor of ['garbage', `${changedAt}|`, `${changedAt}|x|y`, 'x'.repeat(400)]) assert.deepEqual(history.getPriceHistory('material', { before: cursor }), []);
  assert.equal(fs.readFileSync(path.join(directory, 'material-price-history.json'), 'utf8'), before);
});

test('v2 journal cannot recover catalog/checks without its mandatory history snapshot', (t) => {
  const { catalog, write, directory } = fixture(t);
  write('material-price-transaction.json', { version: 2, catalog: [{ ...values, id: 'material', revision: 1 }], checks: [] });
  assert.throws(() => catalog.getCatalogEntries(), /журнал/u);
  assert.equal(fs.existsSync(path.join(directory, 'estimate-catalog.json')), false);
});

function historyPostgres({ ready = false } = {}) {
  const db = { state: { ready, history: [] }, queries: [], fail: false };
  const check = { id: 'old-check', runId: 'apply', catalogId: 'material', checkedAt: '2026-12-05T03:00:00.000Z', status: 'updated', oldPrice: '10', newPrice: '12' };
  db.query = async (sql, params = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim(); db.queries.push({ query, params });
    if (query.startsWith('SET ')) return { rows: [] };
    if (query.startsWith('CREATE TABLE IF NOT EXISTS material_price_history')) { db.state.ready = true; return { rows: [] }; }
    if (query.startsWith("SELECT to_regclass('top_home.material_price_history')")) return { rows: [{ ready: db.state.ready }] };
    if (query.startsWith("SELECT to_regclass('top_home.material_price_checks')")) return { rows: [{ ready: true }] };
    if (query.startsWith('SELECT c.data AS check_data')) return { rows: [{ check_data: check, run_data: { id: 'apply', mode: 'apply' } }] };
    if (query === 'SELECT origin_key FROM material_price_history WHERE origin_key IS NOT NULL') return { rows: db.state.history.map((event) => ({ origin_key: event.originKey })) };
    if (query.startsWith('INSERT INTO material_price_history')) {
      if (db.fail) throw new Error('injected audit failure');
      if (db.state.history.some((event) => event.originKey === params[3])) return { rowCount: 0 };
      db.state.history.push(structuredClone(params[4])); return { rowCount: 1 };
    }
    if (query.startsWith('SELECT data FROM material_price_history WHERE catalog_id = $1')) {
      return { rows: db.state.history.filter((event) => event.catalogId === params[0]).map((data) => ({ data })) };
    }
    throw new Error(`Unsupported audit SQL: ${query}`);
  };
  db.transaction = async (work) => { const before = structuredClone(db.state); try { return await work(db); } catch (error) { db.state = before; throw error; } };
  return db;
}

test('Postgres history reads and migration preview perform no DDL/writes; explicit backfill is idempotent and rollback-safe', async () => {
  const db = historyPostgres(); const store = createPostgresMaterialPriceHistoryStore(db);
  assert.deepEqual(await store.getPriceHistory('material'), []);
  assert.equal((await store.migratePriceHistory()).pending, 1); assert.equal(db.state.ready, false);
  assert.ok(db.queries.every(({ query }) => !/^(?:CREATE|INSERT|UPDATE|DELETE)/u.test(query)));
  db.fail = true;
  await assert.rejects(store.migratePriceHistory({ apply: true }), /audit failure/u);
  assert.equal(db.state.ready, false); assert.deepEqual(db.state.history, []);
  db.fail = false;
  assert.equal((await store.migratePriceHistory({ apply: true })).inserted, 1);
  assert.equal((await store.migratePriceHistory({ apply: true })).inserted, 0);
  assert.equal((await store.getPriceHistory('material'))[0].originKey, 'check:old-check');
  const invalid = await store.getPriceHistory('material', { before: "'::timestamp" }); assert.deepEqual(invalid, []);
});

test('history SQL prevents UPDATE, DELETE and TRUNCATE while keeping history independent of the catalog lifecycle', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../src/data/material-price-history-schema.sql'), 'utf8');
  assert.match(schema, /BEFORE UPDATE OR DELETE/u); assert.match(schema, /BEFORE TRUNCATE/u);
  assert.match(schema, /origin_key text UNIQUE/u); assert.doesNotMatch(schema, /REFERENCES estimate_catalog/u);
  assert.equal(buildPriceHistoryEvent({ current: { ...values, id: 'm', revision: 1 }, saved: { ...values, id: 'm', revision: 2, price: `${values.price}0` } }), null);
});
