const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Store } = require('express-session');
const test = require('node:test');
const { createSessionStore } = require('../src/data/sessionStore');

const ttlMs = 1800000;
const initialTime = 1730000000000;
const invoke = (store, method, ...args) => new Promise((resolve, reject) => store[method](...args,
  (error, value) => error ? reject(error) : resolve(value)));
const session = (time, extra = {}) => ({ cookie: { expires: new Date(time + ttlMs), originalMaxAge: ttlMs },
  isAdmin: true, adminRole: 'admin', ...extra });

function fakePostgres() {
  const db = { enabled: true, records: new Map(), queries: [], failQuery: false };
  db.query = async (sql, values = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim();
    db.queries.push({ sql: query, values: structuredClone(values) });
    if (db.failQuery) throw new Error('injected database error');
    if (query.startsWith('CREATE TABLE IF NOT EXISTS admin_sessions')) {
      assert.match(query, /CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx/u);
      return { rows: [], rowCount: 0 };
    }
    if (query === 'DELETE FROM admin_sessions WHERE expires_at <= $1') {
      let removed = 0;
      for (const [key, entry] of db.records) {
        if (entry.expires_at <= values[0]) { db.records.delete(key); removed += 1; }
      }
      return { rows: [], rowCount: removed };
    }
    assert.match(values[0], /^[0-9a-f]{64}$/u, 'only hashed SIDs may reach SQL');
    const current = db.records.get(values[0]);
    if (query === 'SELECT data, expires_at FROM admin_sessions WHERE sid = $1') {
      return { rows: current ? [structuredClone(current)] : [], rowCount: current ? 1 : 0 };
    }
    if (query.startsWith('INSERT INTO admin_sessions (sid, data, expires_at)')) {
      assert.match(query, /ON CONFLICT \(sid\) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at/u);
      db.records.set(values[0], { data: structuredClone(values[1]), expires_at: new Date(values[2]) });
      return { rows: [], rowCount: 1 };
    }
    if (query === 'DELETE FROM admin_sessions WHERE sid = $1') {
      return { rows: [], rowCount: db.records.delete(values[0]) ? 1 : 0 };
    }
    if (query === 'DELETE FROM admin_sessions WHERE sid = $1 AND expires_at <= $2') {
      const removable = current && current.expires_at <= values[1];
      if (removable) db.records.delete(values[0]);
      return { rows: [], rowCount: removable ? 1 : 0 };
    }
    if (query === 'UPDATE admin_sessions SET expires_at = $2 WHERE sid = $1 AND expires_at > $3') {
      if (!current || current.expires_at <= values[2]) return { rows: [], rowCount: 0 };
      current.expires_at = new Date(values[1]);
      return { rows: [], rowCount: 1 };
    }
    throw new Error('Unexpected SQL or access to another table.');
  };
  return db;
}

function fixture(t, backend) {
  let time = initialTime;
  const database = backend === 'postgres' ? fakePostgres() : { enabled: false };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-session-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'persistent-session-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const stores = [];
  const create = () => {
    const store = createSessionStore({ database, directory, ttlMs, now: () => time });
    stores.push(store);
    return store;
  };
  t.after(() => stores.forEach((store) => store.close()));
  return { create, database, directory, now: () => time, advance: (ms) => { time += ms; } };
}

for (const backend of ['json', 'postgres']) {
  test(`${backend}: sessions survive store recreation and expire without deleting another session`, async (t) => {
    const data = fixture(t, backend);
    const first = data.create();
    assert.ok(first instanceof Store);
    await first.ensureReady();
    await first.ensureReady();
    await invoke(first, 'set', 'restart-session', session(data.now()));
    const recreated = data.create();
    await recreated.ensureReady();
    assert.equal((await invoke(recreated, 'get', 'restart-session')).isAdmin, true);
    data.advance(ttlMs - 1);
    assert.equal((await invoke(recreated, 'get', 'restart-session')).adminRole, 'admin');
    await invoke(recreated, 'set', 'another-session', session(data.now()));
    data.advance(1);
    assert.equal(await invoke(recreated, 'get', 'restart-session'), null);
    assert.equal((await invoke(recreated, 'get', 'another-session')).isAdmin, true);
    if (backend === 'json') {
      const file = path.join(data.directory, 'admin-sessions.json');
      const serialized = fs.readFileSync(file, 'utf8');
      assert.equal(serialized.includes('restart-session'), false);
      assert.equal(serialized.includes('another-session'), false);
      assert.equal(Object.keys(JSON.parse(serialized)).length, 1);
      assert.deepEqual(fs.readdirSync(data.directory), ['admin-sessions.json']);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  });

  test(`${backend}: touch extends activity without replacing authorization data or resurrecting logout`, async (t) => {
    const data = fixture(t, backend);
    const store = data.create();
    await store.ensureReady();
    await invoke(store, 'set', 'rolling-session', session(data.now()));
    data.advance(ttlMs / 2);
    await invoke(store, 'touch', 'rolling-session', session(data.now(), { adminRole: 'superadmin' }));
    data.advance(ttlMs / 2 + 1);
    assert.equal((await invoke(store, 'get', 'rolling-session')).adminRole, 'admin');
    await invoke(store, 'destroy', 'rolling-session');
    await invoke(store, 'touch', 'rolling-session', session(data.now()));
    assert.equal(await invoke(store, 'get', 'rolling-session'), null);
    await invoke(store, 'set', 'expired-session', session(data.now()));
    data.advance(ttlMs + 1);
    await invoke(store, 'touch', 'expired-session', session(data.now()));
    assert.equal(await invoke(store, 'get', 'expired-session'), null);
  });

  test(`${backend}: cookie expiry is capped by server TTL and earlier valid expiries are respected`, async (t) => {
    const data = fixture(t, backend);
    const store = data.create();
    await store.ensureReady();
    await invoke(store, 'set', 'long-cookie', session(data.now(), { cookie: { expires: new Date(data.now() + 8 * ttlMs) } }));
    await invoke(store, 'set', 'short-cookie', session(data.now(), { cookie: { expires: new Date(data.now() + 1000).toISOString() } }));
    await invoke(store, 'set', 'invalid-cookie', session(data.now(), { cookie: { expires: 'invalid' } }));
    data.advance(1000);
    assert.equal(await invoke(store, 'get', 'short-cookie'), null);
    assert.equal((await invoke(store, 'get', 'long-cookie')).isAdmin, true);
    data.advance(ttlMs - 1000);
    assert.equal(await invoke(store, 'get', 'long-cookie'), null);
    assert.equal(await invoke(store, 'get', 'invalid-cookie'), null);
  });
}

test('Postgres operations use parameterized hashed SIDs and perform DDL only during explicit startup', async () => {
  const database = fakePostgres();
  const store = createSessionStore({ database, now: () => initialTime });
  const sid = 'session-with-quote-\'-$1';
  await invoke(store, 'set', sid, session(initialTime));
  assert.equal(database.queries.some(({ sql }) => sql.startsWith('CREATE')), false);
  assert.equal(database.queries.find(({ sql }) => sql.startsWith('INSERT')).values[0], createHash('sha256').update(sid).digest('hex'));
  assert.ok(database.queries.every(({ sql }) => !sql.includes(sid)));
  await store.ensureReady();
  await store.ensureReady();
  assert.equal(database.queries.filter(({ sql }) => sql.startsWith('CREATE')).length, 1);
  database.failQuery = true;
  await assert.rejects(invoke(store, 'get', sid), /injected database error/u);
  await assert.rejects(invoke(store, 'set', '', session(initialTime)), /Invalid session identifier/u);
});

for (const backend of ['json', 'postgres']) {
  test(`${backend}: startup and later writes purge unreferenced expired sessions and preserve active sessions`, async (t) => {
    const data = fixture(t, backend);
    const store = data.create();
    await store.ensureReady();
    await invoke(store, 'set', 'never-returning-cookie', session(data.now(), { cookie: { expires: new Date(data.now() + 1000) } }));
    await invoke(store, 'set', 'active-cookie', session(data.now()));
    data.advance(1001);
    const recreated = data.create();
    await recreated.ensureReady();
    const expiryKey = createHash('sha256').update('never-returning-cookie').digest('hex');
    if (backend === 'postgres') assert.equal(data.database.records.has(expiryKey), false);
    else assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(data.directory, 'admin-sessions.json'))), expiryKey), false);
    assert.equal((await invoke(recreated, 'get', 'active-cookie')).isAdmin, true);
    await invoke(recreated, 'set', 'expires-before-next-login', session(data.now(), { cookie: { expires: new Date(data.now() + 1000) } }));
    data.advance(300001);
    await invoke(recreated, 'set', 'new-login', session(data.now()));
    const secondKey = createHash('sha256').update('expires-before-next-login').digest('hex');
    if (backend === 'postgres') assert.equal(data.database.records.has(secondKey), false);
    else assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(data.directory, 'admin-sessions.json'))), secondKey), false);
    assert.equal((await invoke(recreated, 'get', 'active-cookie')).isAdmin, true);
  });
}

test('Postgres cleanup is throttled and a failed cleanup is retried rather than marking success', async (t) => {
  const data = fixture(t, 'postgres');
  const store = data.create();
  const cleanups = () => data.database.queries.filter(({ sql }) => sql === 'DELETE FROM admin_sessions WHERE expires_at <= $1').length;
  await store.ensureReady();
  await invoke(store, 'set', 'first-login', session(data.now()));
  await invoke(store, 'set', 'second-login', session(data.now()));
  assert.equal(cleanups(), 1);
  data.advance(300000);
  data.database.failQuery = true;
  await assert.rejects(invoke(store, 'set', 'failed-login', session(data.now())), /injected database error/u);
  data.database.failQuery = false;
  await invoke(store, 'set', 'successful-login', session(data.now()));
  assert.equal(cleanups(), 3, 'startup, failed cleanup, then successful retry');
});

test('additive session schema matches the new-install schema with hashed SID and expiry index', () => {
  const additive = fs.readFileSync(path.join(__dirname, '../src/data/session-schema.sql'), 'utf8').replace(/\r\n/gu, '\n').trim();
  const initial = fs.readFileSync(path.join(__dirname, '../src/data/postgres-schema.sql'), 'utf8').replace(/\r\n/gu, '\n');
  assert.ok(initial.includes(additive));
  assert.match(additive, /sid text PRIMARY KEY CHECK/u);
  assert.match(additive, /CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx/u);
});
