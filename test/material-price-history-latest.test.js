const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFileMaterialPriceHistoryStore, createPostgresMaterialPriceHistoryStore, normalizeEvent, ROBOT_ACTOR } = require('../src/data/materialPriceHistory');

const time = day => `2026-12-${String(day).padStart(2, '0')}T06:00:00.000Z`;
function event(id, catalogId, day, oldPrice, newPrice, actor = { type: 'user', id: 'employee-id', username: 'manager', role: 'manager' }) {
  return normalizeEvent({ id, catalogId, changedAt: time(day), oldPrice, newPrice, actor,
    catalogTitle: 'Материал ' + catalogId, unitId: 'piece', unitValue: 'шт.', catalogRevision: day });
}
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'material-price-latest-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'material-price-latest-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return { directory, store: createFileMaterialPriceHistoryStore(directory), write: (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value)) };
}

test('JSON bulk lookup uses actual price changes, deterministic time/id order and stored actor snapshots', t => {
  const { store, write } = fixture(t);
  const older = event('older', 'first', 1, '10', '12');
  const changed = event('b', 'first', 2, '12', '13', ROBOT_ACTOR);
  const sameTimeLesserId = event('a', 'first', 2, '12', '14');
  const noOp = event('later-no-op', 'first', 3, '013,000', '13.0');
  const highPrecision = event('precise', 'second', 2, '10000000000000001.1', '10000000000000001.10000000000000001');
  const other = event('unrequested', 'other', 8, '', '999');
  write('material-price-history.json', [noOp, older, sameTimeLesserId, other, highPrecision, changed]);
  assert.deepEqual(store.getLatestPriceChanges(['first', 'second', 'first', 'missing']), [changed, highPrecision]);
  assert.deepEqual(store.getLatestPriceChanges(['second', 'first']), [highPrecision, changed]);
  assert.deepEqual(store.getLatestPriceChanges(['first'])[0].actor, ROBOT_ACTOR);
  assert.deepEqual(store.getLatestPriceChanges(['second'])[0].actor, highPrecision.actor, 'An immutable saved user snapshot is returned, without consulting the current account');
});

test('JSON initial numeric price and clearing count as changes while blank/equivalent/invalid snapshots do not mask them', t => {
  const { store, write } = fixture(t);
  const created = event('created', 'new', 1, '', '0');
  const cleared = event('cleared', 'cleared', 2, '18', '');
  const first = event('first-change', 'same', 1, '', '12.30');
  write('material-price-history.json', [created, cleared, first,
    event('no-price', 'empty', 3, '', ''), event('formatting', 'same', 3, '00012,300', '12.3'),
    { ...event('invalid', 'same', 4, '1', '2'), oldPrice: 'not-a-price' }]);
  assert.deepEqual(store.getLatestPriceChanges(['new', 'cleared', 'same', 'empty']), [created, cleared, first]);
});

test('JSON latest price lookup reads the committed pending history journal and uses existing recovery semantics', t => {
  const { store, write, directory } = fixture(t);
  const previous = event('old', 'material', 1, '', '10');
  const committed = event('new', 'material', 2, '10', '11', ROBOT_ACTOR);
  write('material-price-history.json', [previous]);
  write('material-price-transaction.json', { version: 2, catalog: [], checks: [], history: [committed, previous] });
  assert.deepEqual(store.getLatestPriceChanges(['material']), [committed]);
  assert.equal(fs.existsSync(path.join(directory, 'material-price-transaction.json')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'material-price-history.json'), 'utf8')), [committed, previous]);
});

test('missing JSON history and empty/invalid bulk selections return no invented history', t => {
  const { store } = fixture(t);
  for (const ids of [[], undefined, null, 'material', [null, 1, '', '\n']]) assert.deepEqual(store.getLatestPriceChanges(ids), []);
  assert.deepEqual(store.getLatestPriceChanges(['missing']), []);
});

test('Postgres lookup makes one parameterized bulk history query, filters exact numeric no-ops before latest-per-ID selection and preserves snapshots', async () => {
  const first = event('first', 'first', 2, '10', '11', ROBOT_ACTOR);
  const second = event('second', 'second', 2, '', '12');
  const queries = [], injected = "material'; DROP TABLE material_price_history; --";
  const db = { query: async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes('to_regclass')) return { rows: [{ ready: true }] };
    assert.deepEqual(params, [['second', 'first', injected, 'missing']]);
    assert.match(sql, /SELECT DISTINCT ON \(catalog_id\)/u);
    assert.match(sql, /catalog_id = ANY\(\$1::text\[\]\)/u);
    assert.match(sql, /CASE WHEN[\s\S]+jsonb_typeof[\s\S]+THEN[\s\S]+::numeric[\s\S]+IS DISTINCT FROM[\s\S]+::numeric[\s\S]+ELSE false END/u);
    assert.match(sql, /ORDER BY catalog_id, changed_at DESC, id DESC/u);
    assert.ok(!sql.includes(injected));
    return { rows: [{ catalog_id: 'first', data: first }, { catalog_id: 'second', data: second }] };
  } };
  const store = createPostgresMaterialPriceHistoryStore(db);
  assert.deepEqual(await store.getLatestPriceChanges(['second', 'first', 'second', injected, 'missing']), [second, first]);
  assert.equal(queries.length, 2, 'One schema existence read and one bulk selection regardless of ID count');
  assert.ok(queries.every(({ sql }) => !/^(?:CREATE|INSERT|UPDATE|DELETE|ALTER)/u.test(sql.trim())));
});

test('Postgres empty IDs make no database calls and missing history schema stays read-only', async () => {
  let calls = 0;
  const store = createPostgresMaterialPriceHistoryStore({ query: async sql => {
    calls++;
    assert.match(sql, /^SELECT to_regclass/u);
    return { rows: [{ ready: false }] };
  } });
  for (const ids of [[], undefined, null, 'material', [null, 1, '', '\n']]) assert.deepEqual(await store.getLatestPriceChanges(ids), []);
  assert.equal(calls, 0);
  assert.deepEqual(await store.getLatestPriceChanges(['material', 'material']), []);
  assert.equal(calls, 1);
});
