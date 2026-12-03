const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFileEstimatesStore, titleKey } = require('../src/data/estimatesStore');
const { createPostgresEstimates } = require('../src/data/postgresEstimates');

const first = { id: 'template-1', revision: 3, title: 'Шаблон', isTemplate: true, stages: [] };
const second = { id: 'template-2', revision: 1, title: 'Другой шаблон', isTemplate: true, stages: [] };
const invalidRevisions = [undefined, null, '', '3', 0, 2, 4, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];

function tempStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'estimate-template-delete-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const fixture = {
    'estimates.json': [first, second],
    'estimate-runs.json': [{ id: 'run', template: first, entries: { 4: { price: '10' } } }],
    'estimate-archive.json': [{ ...first, revision: 1 }],
    'estimate-materials.json': [{ id: 'material', title: 'Бетон' }],
    'estimate-units.json': [{ id: 'unit', value: 'м³' }],
    'content.json': { houses: [{ id: 'house', estimateRunId: 'run' }] },
  };
  for (const [file, value] of Object.entries(fixture)) fs.writeFileSync(path.join(directory, file), JSON.stringify(value, null, 2));
  return { directory, store: createFileEstimatesStore(directory) };
}

function allFiles(directory) {
  return Object.fromEntries(fs.readdirSync(directory).sort().map((file) => [file, fs.readFileSync(path.join(directory, file), 'utf8')]));
}

function fakePostgres() {
  const db = { entries: structuredClone([first, second]), queries: [], transactions: 0, failDelete: false, rejectDeleteCas: false };
  const client = {
    query: async (sql, params = []) => {
      const query = sql.replace(/\s+/gu, ' ').trim();
      db.queries.push({ sql: query, params: structuredClone(params) });
      if (query === 'LOCK TABLE estimate_templates IN SHARE ROW EXCLUSIVE MODE') return { rows: [], rowCount: 0 };
      if (query === 'SELECT data FROM estimate_templates WHERE id = $1') {
        const found = db.entries.find((entry) => entry.id === params[0]);
        return { rows: found ? [{ data: structuredClone(found) }] : [], rowCount: found ? 1 : 0 };
      }
      if (query === 'DELETE FROM estimate_templates WHERE id = $1 AND revision = $2') {
        if (db.failDelete) throw new Error('injected delete failure');
        if (db.rejectDeleteCas) return { rows: [], rowCount: 0 };
        const index = db.entries.findIndex((entry) => entry.id === params[0] && entry.revision === params[1]);
        if (index === -1) return { rows: [], rowCount: 0 };
        db.entries.splice(index, 1);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL or access to another collection: ${query}`);
    },
  };
  db.query = () => { throw new Error('Delete must run through the transaction client.'); };
  db.transaction = async (work) => {
    db.transactions += 1;
    const before = structuredClone(db.entries);
    try { return await work(client); } catch (error) { db.entries = before; throw error; }
  };
  return db;
}

test('JSON template deletion uses revision CAS and changes only the active template collection', (t) => {
  const { directory, store } = tempStore(t);
  const before = allFiles(directory);
  assert.deepEqual(store.deleteEstimate('missing', 3), { status: 404 });
  for (const revision of invalidRevisions) assert.deepEqual(store.deleteEstimate(first.id, revision), { status: 409 });
  assert.deepEqual(allFiles(directory), before, 'failed CAS must not write any collection');
  assert.deepEqual(store.deleteEstimate(first.id, 3), { id: first.id });
  assert.deepEqual(store.getEstimates(), [second]);
  const after = allFiles(directory);
  for (const file of Object.keys(before).filter((file) => file !== 'estimates.json')) {
    assert.equal(after[file], before[file], `${file} must remain byte-for-byte unchanged`);
  }
  assert.deepEqual(Object.keys(after), Object.keys(before), 'no archive, migration, or temporary files are created');
  assert.equal(store.getEstimateRuns()[0].template.id, first.id);
  assert.deepEqual(store.deleteEstimate(first.id, 3), { status: 404 });
});

test('JSON template deletion never accepts an absent revision on a legacy record', (t) => {
  const { directory, store } = tempStore(t);
  const legacy = { id: 'legacy', title: 'Старая смета', stages: [] };
  fs.writeFileSync(path.join(directory, 'estimates.json'), JSON.stringify([legacy]));
  assert.deepEqual(store.deleteEstimate(legacy.id, undefined), { status: 409 });
  assert.deepEqual(store.getEstimates(), [legacy]);
  fs.writeFileSync(path.join(directory, 'estimates.json'), JSON.stringify([{ ...legacy, revision: 0 }]));
  assert.deepEqual(store.deleteEstimate(legacy.id, 0), { status: 409 });
});

test('Postgres template deletion locks and validates CAS inside a transaction without touching other tables', async () => {
  const db = fakePostgres();
  const store = createPostgresEstimates(db, titleKey);
  assert.deepEqual(await store.deleteEstimate('missing', 3), { status: 404 });
  for (const revision of invalidRevisions) assert.deepEqual(await store.deleteEstimate(first.id, revision), { status: 409 });
  assert.deepEqual(db.entries, [first, second]);
  assert.equal(db.queries.some(({ sql }) => sql.startsWith('DELETE')), false);
  db.queries = [];
  assert.deepEqual(await store.deleteEstimate(first.id, 3), { id: first.id });
  assert.deepEqual(db.entries, [second]);
  assert.deepEqual(db.queries, [
    { sql: 'LOCK TABLE estimate_templates IN SHARE ROW EXCLUSIVE MODE', params: [] },
    { sql: 'SELECT data FROM estimate_templates WHERE id = $1', params: [first.id] },
    { sql: 'DELETE FROM estimate_templates WHERE id = $1 AND revision = $2', params: [first.id, 3] },
  ]);
  assert.equal(db.transactions, invalidRevisions.length + 2);
  assert.deepEqual(await store.deleteEstimate(first.id, 3), { status: 404 });
});

test('Postgres template deletion handles conditional-delete conflicts and rolls back delete failures', async () => {
  const db = fakePostgres();
  const store = createPostgresEstimates(db, titleKey);
  db.rejectDeleteCas = true;
  assert.deepEqual(await store.deleteEstimate(first.id, 3), { status: 409 });
  assert.deepEqual(db.entries, [first, second]);
  db.rejectDeleteCas = false;
  db.failDelete = true;
  await assert.rejects(store.deleteEstimate(first.id, 3), /injected delete failure/u);
  assert.deepEqual(db.entries, [first, second]);
  db.entries[0].revision = 0;
  assert.deepEqual(await store.deleteEstimate(first.id, 0), { status: 409 });
});
