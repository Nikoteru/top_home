const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFileEstimateCatalogStore, createPostgresEstimateCatalogStore } = require('../src/data/estimateCatalogStore');

const unit = { id: '1', value: 'шт.', label: 'Штука' };
const values = { type: 'material', title: 'Крепёж', category: 'Стены', unitId: '1', price: '12.3456', description: '', archived: false };
const sourceRow = (row, overrides = {}) => ({
  type: 'material', title: 'Повторное название', category: 'Стены', unit: 'шт.', price: '12.3456',
  source: { key: `reference:sheet:${row}`, name: 'estimate.xlsx', sheet: 'Смета', row }, ...overrides,
});

function fileStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'estimate-catalog-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'estimate-catalog-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.writeFileSync(path.join(directory, 'estimate-units.json'), JSON.stringify([unit]));
  return { directory, store: createFileEstimateCatalogStore(directory) };
}

// Models transaction rollback, unique provenance, FK rejection and conditional revision
// updates. Unsupported SQL fails immediately so tests cannot silently skip a write.
function fakePostgres({ ready = true } = {}) {
  const db = { state: { ready, units: [unit], entries: [], history: [] }, queries: [], transactions: 0, failCatalogInsert: 0, failAudit: false };
  db.query = async (sql, params = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim();
    db.queries.push({ sql: query, params: structuredClone(params) });
    if (query.startsWith('SELECT to_regclass(')) return { rows: [{ ready: db.state.ready }], rowCount: 1 };
    if (query.startsWith('CREATE TABLE IF NOT EXISTS estimate_catalog')) {
      assert.match(query, /unit_id text GENERATED ALWAYS AS .* STORED NOT NULL REFERENCES estimate_units \(id\)/u);
      assert.match(query, /source_key text GENERATED ALWAYS AS .* STORED UNIQUE/u);
      db.state.ready = true;
      return { rows: [], rowCount: 0 };
    }
    if (query.startsWith('CREATE TABLE IF NOT EXISTS material_price_history')) return { rows: [], rowCount: 0 };
    if (query.startsWith('INSERT INTO material_price_history ')) {
      if (db.failAudit) throw new Error('injected unified audit failure');
      if (db.state.history.some((entry) => entry.originKey === params[3])) return { rowCount: 0 };
      db.state.history.push(structuredClone(params[4])); return { rowCount: 1 };
    }
    if (query.startsWith('LOCK TABLE ')) return { rows: [], rowCount: 0 };
    if (query === 'SELECT data FROM estimate_units ORDER BY position DESC, id') {
      return { rows: db.state.units.map((data) => ({ data: structuredClone(data) })), rowCount: db.state.units.length };
    }
    if (query === 'SELECT data FROM estimate_catalog ORDER BY position, id') {
      assert.equal(db.state.ready, true);
      return { rows: db.state.entries.map((data) => ({ data: structuredClone(data) })), rowCount: db.state.entries.length };
    }
    if (query.startsWith('INSERT INTO estimate_units ')) {
      db.state.units.push(structuredClone(params[1]));
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith('INSERT INTO estimate_catalog ')) {
      if (db.failCatalogInsert && --db.failCatalogInsert === 0) throw new Error('injected catalog failure');
      const entry = params[1];
      if (!db.state.units.some(({ id }) => id === entry.unitId)) throw Object.assign(new Error('FK'), { code: '23503' });
      if (entry.source && db.state.entries.some(({ source }) => source?.key === entry.source.key)) {
        throw Object.assign(new Error('source unique'), { code: '23505' });
      }
      db.state.entries.push(structuredClone(entry));
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith('UPDATE estimate_catalog ')) {
      assert.match(query, /WHERE id = \$1 AND revision = \$4$/u);
      const index = db.state.entries.findIndex((entry) => entry.id === params[0] && entry.revision === params[3]);
      if (index === -1) return { rows: [], rowCount: 0 };
      if (!db.state.units.some(({ id }) => id === params[1].unitId)) throw Object.assign(new Error('FK'), { code: '23503' });
      db.state.entries[index] = structuredClone(params[1]);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unsupported fake query: ${query}`);
  };
  db.transaction = async (work) => {
    db.transactions += 1;
    const previous = structuredClone(db.state);
    try { return await work(db); } catch (error) { db.state = previous; throw error; }
  };
  return db;
}

for (const backend of ['json', 'postgres']) {
  test(`${backend}: a physical roll keeps its area restriction through saving and legacy editing`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres() : null;
    const { store } = db ? { store: createPostgresEstimateCatalogStore(db) } : fileStore(t);
    const created = await store.saveCatalogEntry(null, null, { ...values,
      priceTracking: { enabled: true, sourceUrls: [], packageSizeValue: '70', packageSizeUnits: ['кв. м'] } });
    assert.equal(created.revision, 1);
    assert.deepEqual((await store.getCatalogEntries())[0].priceTracking.packageSizeUnits, ['м²']);
    assert.equal((await store.saveCatalogEntry(created.id, 1, { ...values })).revision, 2);
    const current = (await store.getCatalogEntries())[0];
    assert.equal(current.unitId, '1'); assert.equal(current.price, values.price);
    assert.equal(current.priceTracking.packageSizeValue, '70');
    for (const packageSizeUnits of [['м²', 'м2'], ['м3'], ['рулон'], ['м²', null]]) {
      const rejected = await store.saveCatalogEntry(created.id, 2, { ...values,
        priceTracking: { packageSizeValue: '70', packageSizeUnits } });
      assert.equal(rejected.status, 422);
      assert.deepEqual((await store.getCatalogEntries())[0], current);
    }
  });

  test(`${backend}: package quantity is canonical, optional and preserved by legacy forms`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres() : null;
    const data = db ? { store: createPostgresEstimateCatalogStore(db) } : fileStore(t);
    const { store } = data;
    const created = await store.saveCatalogEntry(null, null, { ...values,
      priceTracking: { enabled: true, packageQuantity: ' 000006 ', sourceUrls: [] } });
    assert.equal(created.revision, 1);
    let current = (await store.getCatalogEntries())[0];
    assert.equal(current.priceTracking.packageQuantity, '6');
    current.priceObservation = { sourceUrl: 'https://supplier.ru/product', checkedAt: '2026-12-07T06:00:00.000Z' };
    if (db) db.state.entries[0] = structuredClone(current);
    else fs.writeFileSync(path.join(data.directory, 'estimate-catalog.json'), JSON.stringify([current]));
    assert.equal((await store.saveCatalogEntry(created.id, 1, { ...values, priceTracking: { query: 'legacy search' } })).revision, 2);
    current = (await store.getCatalogEntries())[0];
    assert.equal(current.priceTracking.packageQuantity, '6'); assert.ok(current.priceObservation);
    for (const packageQuantity of ['0', '-1', '1.5', '1000001', '1e3', true, null, {}, ['6'], '<script>quantity()</script>']) {
      assert.equal((await store.saveCatalogEntry(created.id, 2, { ...values, priceTracking: { packageQuantity } })).status, 422, JSON.stringify(packageQuantity));
    }
    assert.equal((await store.saveCatalogEntry(created.id, 2, { ...values, priceTracking: { packageQuantity: 12 } })).revision, 3);
    current = (await store.getCatalogEntries())[0];
    assert.equal(current.priceTracking.packageQuantity, '12');
    assert.equal(current.priceObservation, undefined, 'changed package basis invalidates prior source provenance');
    assert.equal((await store.saveCatalogEntry(created.id, 3, { ...values, priceTracking: { packageQuantity: '' } })).revision, 4);
    assert.equal((await store.getCatalogEntries())[0].priceTracking.packageQuantity, undefined);
  });

  test(`${backend}: curated price identity validates and survives legacy or partial tracking edits`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres() : null;
    const store = db ? createPostgresEstimateCatalogStore(db) : fileStore(t).store;
    const priceTracking = { enabled: true, matchTitle: '  Брус 200х150х6000 сорт 1  ', query: 'Брус купить', sourceUrls: ['https://shop.ru/timber'] };
    const created = await store.saveCatalogEntry(null, null, { ...values, priceTracking });
    assert.equal(created.revision, 1);
    const tracking = { ...priceTracking, matchTitle: priceTracking.matchTitle.trim() };
    assert.deepEqual((await store.getCatalogEntries())[0].priceTracking, tracking);
    assert.equal((await store.saveCatalogEntry(created.id, 1, { ...values, category: 'Кровля' })).revision, 2);
    assert.deepEqual((await store.getCatalogEntries())[0].priceTracking, tracking);
    assert.equal((await store.saveCatalogEntry(created.id, 2, { ...values, priceTracking: { query: 'Новый поиск' } })).revision, 3);
    assert.deepEqual((await store.getCatalogEntries())[0].priceTracking, { ...tracking, query: 'Новый поиск' });
    for (const matchTitle of ['x'.repeat(501), { title: 'Поддельный товар' }, 12, null, 'Брус\u0001']) {
      assert.equal((await store.saveCatalogEntry(created.id, 3, { ...values, priceTracking: { matchTitle } })).status, 422);
    }
    assert.equal((await store.getCatalogEntries())[0].revision, 3);
    assert.equal((await store.saveCatalogEntry(created.id, 3, { ...values, priceTracking: { matchTitle: '' } })).revision, 4);
    assert.equal((await store.getCatalogEntries())[0].priceTracking.matchTitle, '');
  });

  test(`${backend}: required unit FK, decimal precision, revision conflict and archive`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres() : null;
    const store = db ? createPostgresEstimateCatalogStore(db) : fileStore(t).store;
    assert.equal((await store.saveCatalogEntry(null, null, { ...values, unitId: '' })).status, 422);
    assert.equal((await store.saveCatalogEntry(null, null, { ...values, unitId: 'missing' })).status, 422);
    assert.equal((await store.saveCatalogEntry(null, null, { ...values, type: 'other' })).status, 422);
    assert.equal((await store.saveCatalogEntry(null, null, { ...values, price: 'NaN' })).status, 422);
    assert.equal((await store.saveCatalogEntry('missing', 1, values)).status, 404);
    assert.deepEqual(await store.getCatalogEntries(), []);
    const created = await store.saveCatalogEntry(null, null, values);
    assert.ok(created.id);
    assert.equal(created.revision, 1);
    assert.equal((await store.getCatalogEntries())[0].price, '12.3456');
    const duplicateTitle = await store.saveCatalogEntry(null, null, { ...values, category: 'Кровля', price: '20' });
    assert.ok(duplicateTitle.id, 'same title is valid in a different category/price');
    assert.equal((await store.saveCatalogEntry(created.id, 0, { ...values, title: 'Stale' })).status, 409);
    const archived = await store.saveCatalogEntry(created.id, 1, { ...values, archived: true });
    assert.deepEqual(archived, { id: created.id, revision: 2 });
    assert.equal((await store.saveCatalogEntry(created.id, 1, values)).status, 409);
    const entries = await store.getCatalogEntries();
    assert.equal(entries.length, 2);
    assert.equal(entries.find(({ id }) => id === created.id).archived, true);
    if (db) assert.ok(db.queries.some(({ sql }) => sql.includes('WHERE id = $1 AND revision = $4')));
  });

  test(`${backend}: dry-run and import keep duplicate names and separate package/transport units`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres({ ready: false }) : null;
    const fixture = db ? null : fileStore(t);
    const store = db ? createPostgresEstimateCatalogStore(db) : fixture.store;
    const rows = [sourceRow(4), sourceRow(5, { category: 'Кровля', price: '25', unit: '10л.' }), sourceRow(6, { type: 'work', unit: 'рейс' })];
    const dryRun = await store.importCatalogEntries(rows, { sourceName: 'estimate.xlsx' });
    assert.deepEqual(dryRun.counts, { total: 3, created: 3, skipped: 0, unitsCreated: 2 });
    assert.equal(dryRun.applied, false);
    assert.equal(dryRun.preview.length, 3);
    assert.deepEqual(await store.getCatalogEntries(), []);
    if (db) {
      assert.equal(db.state.ready, false);
      assert.ok(!db.queries.some(({ sql }) => /^(?:CREATE|INSERT|UPDATE|DELETE|LOCK)/u.test(sql)));
    } else {
      assert.deepEqual(fs.readdirSync(fixture.directory), ['estimate-units.json']);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.directory, 'estimate-units.json'))), [unit]);
    }
    const imported = await store.importCatalogEntries(rows, { apply: true });
    assert.equal(imported.created, 3);
    assert.equal(imported.applied, true);
    const entries = await store.getCatalogEntries();
    assert.equal(entries.length, 3);
    assert.equal(entries[0].price, '12.3456');
    const units = db ? db.state.units : JSON.parse(fs.readFileSync(path.join(fixture.directory, 'estimate-units.json')));
    assert.deepEqual(units.map(({ value }) => value), ['шт.', '10л.', 'рейс']);
    assert.equal(entries[1].unitId, units[1].id);
    assert.equal(entries[2].unitId, units[2].id);
    await store.saveCatalogEntry(entries[0].id, 1, { ...entries[0], price: '99.00001', title: 'Ручная правка', archived: true, source: undefined });
    const repeated = await store.importCatalogEntries(rows, { apply: true });
    assert.equal(repeated.created, 0);
    assert.equal(repeated.skipped, 3);
    const edited = (await store.getCatalogEntries()).find(({ id }) => id === entries[0].id);
    assert.equal(edited.title, 'Ручная правка');
    assert.equal(edited.price, '99.00001');
    assert.equal(edited.revision, 2);
    assert.equal(edited.archived, true);
    assert.equal(edited.source.key, rows[0].source.key);
  });

  test(`${backend}: a bad row cancels the entire import before units, catalog or DDL`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres({ ready: false }) : null;
    const fixture = db ? null : fileStore(t);
    const store = db ? createPostgresEstimateCatalogStore(db) : fixture.store;
    const result = await store.importCatalogEntries([
      sourceRow(4, { unit: 'Новая единица' }), sourceRow(5, { price: '-1' }),
    ], { apply: true });
    assert.equal(result.status, 422);
    assert.equal(result.errors[0].row, 5);
    if (db) {
      assert.equal(db.queries.length, 0);
      assert.equal(db.transactions, 0);
      assert.equal(db.state.ready, false);
      assert.deepEqual(db.state.units, [unit]);
    } else {
      assert.deepEqual(fs.readdirSync(fixture.directory), ['estimate-units.json']);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.directory, 'estimate-units.json'))), [unit]);
    }
  });

  test(`${backend}: 104 source rows survive unchanged and reimport is idempotent`, async (t) => {
    const db = backend === 'postgres' ? fakePostgres() : null;
    const store = db ? createPostgresEstimateCatalogStore(db) : fileStore(t).store;
    const rows = Array.from({ length: 104 }, (_, index) => sourceRow(index + 4, {
      type: index % 2 ? 'work' : 'material', category: `Этап ${Math.floor(index / 15)}`, price: `${index}.1234`,
    }));
    assert.equal((await store.importCatalogEntries(rows, { apply: true })).created, 104);
    const before = await store.getCatalogEntries();
    assert.equal(before.length, 104);
    assert.equal((await store.importCatalogEntries(rows, { apply: true })).skipped, 104);
    assert.deepEqual(await store.getCatalogEntries(), before);
  });
}

test('postgres: a failed second insert rolls back both units and the first catalog insert', async () => {
  const db = fakePostgres({ ready: false });
  db.failCatalogInsert = 2;
  const store = createPostgresEstimateCatalogStore(db);
  await assert.rejects(store.importCatalogEntries([
    sourceRow(4, { unit: 'Новая единица' }), sourceRow(5),
  ], { apply: true }), /injected catalog failure/u);
  assert.equal(db.state.ready, false);
  assert.deepEqual(db.state.units, [unit]);
  assert.deepEqual(db.state.entries, []);
});

test('postgres: ordinary listing and save never create the schema', async () => {
  const db = fakePostgres({ ready: false });
  const store = createPostgresEstimateCatalogStore(db);
  assert.deepEqual(await store.getCatalogEntries(), []);
  assert.equal((await store.saveCatalogEntry(null, null, values)).status, 422);
  assert.ok(!db.queries.some(({ sql }) => sql.startsWith('CREATE')));
  await store.ensureCatalogSchema();
  assert.equal(db.state.ready, true);
  assert.equal((await store.saveCatalogEntry(null, null, values)).revision, 1);
});

test('JSON import restores units when committing the catalog fails', async (t) => {
  const { directory, store } = fileStore(t);
  // Renaming a file over an existing directory fails on both Windows and POSIX.
  fs.mkdirSync(path.join(directory, 'estimate-catalog.json.tmp'));
  const before = fs.readFileSync(path.join(directory, 'estimate-units.json'), 'utf8');
  assert.throws(() => store.importCatalogEntries([sourceRow(4, { unit: 'Новая единица', type: 'work' })], { apply: true }));
  assert.equal(fs.readFileSync(path.join(directory, 'estimate-units.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(directory, 'estimate-catalog.json')), false);
});

test('Postgres manual/import audit failures roll back prices, revisions and newly created units', async () => {
  const db = fakePostgres(); const store = createPostgresEstimateCatalogStore(db);
  const created = await store.saveCatalogEntry(null, null, values);
  const before = structuredClone(db.state);
  db.failAudit = true;
  await assert.rejects(store.saveCatalogEntry(created.id, 1, { ...values, price: '19.123456789123456789' }), /unified audit failure/u);
  assert.deepEqual(db.state, before);
  await assert.rejects(store.importCatalogEntries([sourceRow(8, { unit: 'new unit' })], { apply: true }), /unified audit failure/u);
  assert.deepEqual(db.state, before);
});

test('additive schema matches new-install schema and declares a real units foreign key', () => {
  const additive = fs.readFileSync(path.join(__dirname, '../src/data/estimate-catalog-schema.sql'), 'utf8').trim();
  const initial = fs.readFileSync(path.join(__dirname, '../src/data/postgres-schema.sql'), 'utf8');
  assert.ok(initial.replace(/\r\n/gu, '\n').includes(additive.replace(/\r\n/gu, '\n')));
  assert.match(additive, /data->>'type' IS NOT NULL/u);
  assert.match(additive, /data->>'title' IS NOT NULL/u);
  assert.match(additive, /REFERENCES estimate_units \(id\) ON UPDATE RESTRICT ON DELETE RESTRICT/u);
});
