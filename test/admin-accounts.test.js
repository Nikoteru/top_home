const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createAdminStore } = require('../src/data/adminStore');
const { main: createManager } = require('../scripts/create-manager-account');
const { main: migrateRoles } = require('../scripts/migrate-admin-roles');

const roles = ['admin', 'superadmin', 'manager'];
const passwords = { admin: 'fixture-admin-password', superadmin: 'fixture-super-password', manager: 'fixture-manager-password' };
function hashed(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
const accountData = Object.fromEntries(roles.map((role) => [role, {
  username: `${role}-fixture`, passwordHash: hashed(passwords[role]), createdBy: 'preserve-fixture-metadata',
}]));

function fakePostgres(initial) {
  const database = { enabled: true, accounts: new Map(initial.map(({ id, data }) => [id, structuredClone(data)])), queries: [] };
  let tail = Promise.resolve();
  database.query = async (sql, values = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim();
    database.queries.push({ sql: query, values: structuredClone(values) });
    const rows = [...database.accounts].map(([id, data]) => ({ id, data: structuredClone(data) })).sort((a, b) => a.id.localeCompare(b.id));
    if (query === 'SELECT data FROM admin_accounts WHERE id = $1') return { rows: rows.filter(({ id }) => id === values[0]).map(({ data }) => ({ data })) };
    if (query.includes("WHERE data->>'username' = $1 ORDER BY id")) return { rows: rows.filter(({ data }) => data.username === values[0]) };
    if (query === 'SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE') return { rows };
    if (query === 'LOCK TABLE admin_accounts IN EXCLUSIVE MODE') return { rows: [] };
    if (query === 'UPDATE admin_accounts SET data = $2::jsonb WHERE id = $1') {
      assert.ok(database.accounts.has(values[0]));
      database.accounts.set(values[0], structuredClone(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (query === 'INSERT INTO admin_accounts (id, data) VALUES ($1, $2::jsonb)') {
      if (database.accounts.has(values[0]) || rows.some(({ data }) => data.username === values[1].username)) {
        const error = new Error('conflict'); error.code = '23505'; throw error;
      }
      database.accounts.set(values[0], structuredClone(values[1]));
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected account SQL: ${query}`);
  };
  database.transaction = (work) => {
    const result = tail.then(async () => {
      const before = structuredClone(database.accounts);
      try { return await work({ query: database.query }); } catch (error) { database.accounts = before; throw error; }
    });
    tail = result.catch(() => {});
    return result;
  };
  return database;
}

function fixture(t, backend, { manager = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-admin-accounts-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-admin-accounts-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const initial = roles.filter((role) => manager || role !== 'manager').map((id) => ({ id, data: structuredClone(accountData[id]) }));
  const file = path.join(directory, 'admin.json');
  const json = { ...accountData.admin, superadmin: accountData.superadmin, ...(manager ? { manager: accountData.manager } : {}) };
  fs.writeFileSync(file, JSON.stringify(json));
  const database = backend === 'postgres' ? fakePostgres(initial) : { enabled: false };
  const create = () => createAdminStore({ database, directory });
  const snapshot = () => backend === 'postgres' ? [...database.accounts].map(([id, data]) => ({ id, data: structuredClone(data) }))
    : create().getAdminAccountsForImport();
  return { store: create(), create, file, database, snapshot };
}

for (const backend of ['json', 'postgres']) {
  test(`${backend}: all three accounts authenticate only their own exact credentials`, async (t) => {
    const { store } = fixture(t, backend);
    for (const role of roles) {
      assert.deepEqual(await store.getAdmin(role), { username: accountData[role].username });
      for (const passwordRole of roles) assert.equal(await store.verifyLogin(accountData[role].username, passwords[passwordRole]), passwordRole === role ? role : null);
    }
    assert.deepEqual(await store.getAdmin(), { username: accountData.admin.username });
    assert.equal(await store.verifyLogin('manager', passwords.manager), null);
    assert.equal(await store.verifyLogin(accountData.manager.username + ' ', passwords.manager), null);
    assert.equal(await store.verifyLogin(null, passwords.manager), null);
  });

  test(`${backend}: unknown explicit roles never read or overwrite admin`, async (t) => {
    const { store, snapshot, database } = fixture(t, backend);
    const before = snapshot();
    for (const role of ['owner', '', null, {}, ['admin']]) {
      assert.equal(await store.getAdmin(role), null);
      assert.equal(await store.updateCredentials(role, { username: 'replacement', password: 'replacement-pass', currentPassword: passwords.admin }), false);
      assert.equal((await store.updateProfile(role, { displayName: 'Replacement' })).status, 404);
    }
    assert.deepEqual(snapshot(), before);
    if (backend === 'postgres') assert.equal(database.queries.length, 0);
  });

  test(`${backend}: each profile changes only its own display name and preserves credentials and other accounts`, async (t) => {
    const data = fixture(t, backend);
    for (const role of roles) {
      const before = data.snapshot();
      const displayName = `Сотрудник ${role} é`;
      assert.deepEqual(await data.store.updateProfile(role, {
        displayName: `  Сотрудник ${role} e\u0301  `,
        username: 'attempted-login-change', passwordHash: 'attempted-hash-change', password: 'attempted-password-change',
        role: roles.find((candidate) => candidate !== role), createdBy: 'attempted-metadata-change', manager: { username: 'replacement' },
      }), { username: accountData[role].username, displayName });
      const after = data.snapshot();
      assert.deepEqual(after, before.map((entry) => entry.id === role ? { ...entry, data: { ...entry.data, displayName } } : entry));
      assert.deepEqual(await data.create().getAdmin(role), { username: accountData[role].username, displayName });
      assert.equal(await data.store.verifyLogin(accountData[role].username, passwords[role]), role);
      assert.equal(await data.store.verifyLogin(displayName, passwords[role]), null);
    }
    if (backend === 'postgres') {
      assert.equal(data.database.queries.filter(({ sql }) => sql.includes('FOR UPDATE')).length, roles.length);
      assert.ok(data.database.queries.filter(({ sql }) => sql.includes('FOR UPDATE'))
        .every(({ sql }) => sql === 'SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE'));
    }
  });

  test(`${backend}: matching display names are allowed across accounts and do not change authentication`, async (t) => {
    const { store, snapshot } = fixture(t, backend);
    for (const role of roles) {
      assert.deepEqual(await store.updateProfile(role, { displayName: accountData.admin.username }), {
        username: accountData[role].username, displayName: accountData.admin.username,
      });
    }
    assert.ok(snapshot().every(({ data }) => data.displayName === accountData.admin.username));
    for (const role of roles) assert.equal(await store.verifyLogin(accountData[role].username, passwords[role]), role);
    assert.equal(await store.verifyLogin(accountData.admin.username, passwords.manager), null);
  });

  test(`${backend}: clearing a display name restores the legacy public account shape`, async (t) => {
    const { store, snapshot } = fixture(t, backend);
    const before = snapshot();
    for (const role of roles) {
      await store.updateProfile(role, { displayName: 'Имя сотрудника' });
      assert.deepEqual(await store.updateProfile(role, { displayName: role === 'admin' ? '' : '   ' }), {
        username: accountData[role].username, displayName: '',
      });
      assert.deepEqual(await store.getAdmin(role), { username: accountData[role].username });
    }
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await store.updateProfile(undefined, { displayName: 'Legacy admin' }), {
      username: accountData.admin.username, displayName: 'Legacy admin',
    });
    assert.deepEqual(await store.getAdmin(), { username: accountData.admin.username, displayName: 'Legacy admin' });
  });

  test(`${backend}: invalid profile values never write or expose account secrets`, async (t) => {
    const { store, snapshot, database } = fixture(t, backend);
    const before = snapshot();
    const invalidProfiles = [undefined, null, false, 'name', [], {}, { displayName: undefined }, { displayName: null },
      { displayName: 123 }, { displayName: false }, { displayName: {} }, { displayName: ['name'] }, { displayName: 'x'.repeat(121) }];
    const controls = Array.from({ length: 32 }, (_, index) => index)
      .concat(Array.from({ length: 33 }, (_, index) => 0x7f + index), [0x2028, 0x2029]);
    for (const codePoint of controls) invalidProfiles.push({ displayName: `Name${String.fromCodePoint(codePoint)}` });
    for (const profile of invalidProfiles) {
      const result = await store.updateProfile('manager', profile);
      assert.equal(result.status, 422);
      assert.equal(typeof result.error, 'string');
      assert.deepEqual(Object.keys(result).sort(), ['error', 'status']);
    }
    assert.deepEqual(snapshot(), before);
    if (backend === 'postgres') assert.equal(database.queries.length, 0);
    const displayName = 'é'.repeat(120);
    assert.deepEqual(await store.updateProfile('manager', { displayName: ` ${'e\u0301'.repeat(120)} ` }), {
      username: accountData.manager.username, displayName,
    });
  });

  test(`${backend}: a missing account cannot be created through profile changes`, async (t) => {
    const { store, snapshot } = fixture(t, backend, { manager: false });
    const before = snapshot();
    assert.equal((await store.updateProfile('manager', { displayName: 'New manager' })).status, 404);
    assert.equal(await store.getAdmin('manager'), null);
    assert.deepEqual(snapshot(), before);
  });

  test(`${backend}: concurrent profile and credential changes preserve both updates`, async (t) => {
    const data = fixture(t, backend);
    const before = data.snapshot();
    for (const role of roles) {
      const displayName = `Сотрудник ${role}`;
      const renamed = `${role}-new-login`;
      const nextPassword = `${role}-new-password`;
      const profile = () => data.store.updateProfile(role, { displayName });
      const credentials = () => data.store.updateCredentials(role, { username: renamed, password: nextPassword, currentPassword: passwords[role] });
      // Exercise both request orders; each must start from the current row data.
      const results = await Promise.all(role === 'superadmin' ? [credentials(), profile()] : [profile(), credentials()]);
      assert.ok(results.includes(true));
      assert.equal(results.find((result) => result !== true).displayName, displayName);
      assert.deepEqual(await data.create().getAdmin(role), { username: renamed, displayName });
      assert.equal(await data.store.verifyLogin(renamed, nextPassword), role);
      assert.equal(await data.store.verifyLogin(accountData[role].username, passwords[role]), null);
      assert.equal(data.snapshot().find(({ id }) => id === role).data.createdBy,
        before.find(({ id }) => id === role).data.createdBy);
    }
  });

  test(`${backend}: renames reject both other usernames for every role and preserve all account data`, async (t) => {
    const { store, snapshot } = fixture(t, backend);
    const before = snapshot();
    for (const role of roles) for (const other of roles.filter((candidate) => candidate !== role)) {
      assert.equal(await store.updateCredentials(role, { username: ` ${accountData[other].username} `, currentPassword: passwords[role] }), false);
    }
    assert.deepEqual(snapshot(), before);
  });

  test(`${backend}: manager password rotation checks current password again and leaves admin/superadmin unchanged`, async (t) => {
    const data = fixture(t, backend);
    const previous = data.snapshot();
    assert.equal(await data.store.updateCredentials('manager', { username: 'renamed-manager', password: 'changed-fixture-password', currentPassword: 'wrong-password' }), 'invalid-current-password');
    assert.deepEqual(data.snapshot(), previous);
    assert.equal(await data.store.updateCredentials('manager', { username: ' renamed-manager ', password: 'changed-fixture-password', currentPassword: passwords.manager }), true);
    assert.equal(await data.store.updateCredentials('manager', { username: 'stale-overwrite', currentPassword: passwords.manager }), 'invalid-current-password');
    assert.equal(await data.create().verifyLogin('renamed-manager', 'changed-fixture-password'), 'manager');
    assert.equal(await data.store.verifyLogin('renamed-manager', passwords.manager), null);
    const now = data.snapshot();
    for (const role of ['admin', 'superadmin']) assert.deepEqual(now.find(({ id }) => id === role), previous.find(({ id }) => id === role));
    assert.equal(now.find(({ id }) => id === 'manager').data.createdBy, 'preserve-fixture-metadata');
    if (backend === 'postgres') assert.ok(data.database.queries.filter(({ sql }) => sql.includes('FOR UPDATE')).every(({ sql }) => sql === 'SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE'));
  });

  test(`${backend}: creation adds one salted manager account without changing existing credentials`, async (t) => {
    const data = fixture(t, backend, { manager: false });
    const previous = data.snapshot();
    assert.deepEqual(await data.store.createManagerAccount({ username: ' manager ', password: 'new-manager-fixture' }), { id: 'manager', username: 'manager' });
    const now = data.snapshot();
    assert.equal(now.length, 3);
    for (const entry of previous) assert.deepEqual(now.find(({ id }) => id === entry.id), entry);
    const created = now.find(({ id }) => id === 'manager').data;
    assert.deepEqual(Object.keys(created).sort(), ['passwordHash', 'username']);
    assert.match(created.passwordHash, /^[a-f0-9]{32}:[a-f0-9]{128}$/u);
    assert.equal(JSON.stringify(created).includes('new-manager-fixture'), false);
    assert.equal(await data.create().verifyLogin('manager', 'new-manager-fixture'), 'manager');
    assert.equal(await data.store.verifyLogin('manager', passwords.admin), null);
    assert.equal((await data.store.createManagerAccount({ username: 'replacement', password: 'replacement-fixture' })).status, 409);
    assert.deepEqual(data.snapshot(), now);
  });

  test(`${backend}: manager creation rejects occupied usernames and invalid input without writes`, async (t) => {
    const data = fixture(t, backend, { manager: false });
    const previous = data.snapshot();
    for (const role of ['admin', 'superadmin']) assert.equal((await data.store.createManagerAccount({ username: ` ${accountData[role].username} `, password: 'new-manager-fixture' })).status, 409);
    for (const credentials of [undefined, {}, { username: '', password: '12345678' }, { username: 'x'.repeat(121), password: '12345678' },
      { username: 'manager\n', password: '12345678' }, { username: 'manager', password: '1234567' }, { username: 'manager', password: 'x'.repeat(1025) }, { username: 'manager', password: 12345678 }]) {
      assert.equal((await data.store.createManagerAccount(credentials)).status, 422);
    }
    assert.deepEqual(data.snapshot(), previous);
  });

  test(`${backend}: concurrent manager creation never overwrites the winning account`, async (t) => {
    const { store } = fixture(t, backend, { manager: false });
    const results = await Promise.all([
      store.createManagerAccount({ username: 'first-manager', password: 'first-manager-fixture' }),
      store.createManagerAccount({ username: 'second-manager', password: 'second-manager-fixture' }),
    ]);
    assert.equal(results.filter((result) => result.id === 'manager').length, 1);
    assert.equal(results.filter((result) => result.status === 409).length, 1);
    assert.equal(await store.verifyLogin('first-manager', 'first-manager-fixture'), 'manager');
    assert.equal(await store.verifyLogin('second-manager', 'second-manager-fixture'), null);
  });

  test(`${backend}: existing long credentials retain login compatibility`, async (t) => {
    const data = fixture(t, backend);
    const username = 'legacy-name-'.repeat(12);
    const password = 'legacy-password-'.repeat(80);
    assert.equal(await data.store.updateCredentials('admin', { username, password, currentPassword: passwords.admin }), true);
    assert.equal(await data.store.verifyLogin(username, password), 'admin');
  });
}

test('JSON import separates nested accounts and preserves legacy admin fields', (t) => {
  const { store } = fixture(t, 'json');
  const imported = store.getAdminAccountsForImport();
  assert.deepEqual(imported.map(({ id }) => id), roles);
  for (const role of roles) assert.deepEqual(imported.find(({ id }) => id === role).data, accountData[role]);
  assert.equal('manager' in imported[0].data, false);
  assert.equal('superadmin' in imported[0].data, false);
});

test('manager CLI receives secrets through stdin and emits only the public account', async (t) => {
  const { store } = fixture(t, 'json', { manager: false });
  const output = [];
  const input = Readable.from([JSON.stringify({ username: 'manager', password: 'stdin-manager-fixture' }) + '\n']);
  const result = await createManager(['--stdin'], { store, input, output: (line) => output.push(line) });
  assert.deepEqual(result, { id: 'manager', username: 'manager' });
  assert.deepEqual(output.map(JSON.parse), [result]);
  assert.equal(output.join('').includes('stdin-manager-fixture'), false);
  assert.equal(await store.verifyLogin('manager', 'stdin-manager-fixture'), 'manager');
});

test('manager CLI requires explicit credentials and rejects password arguments without output', async () => {
  let called = false;
  const dependencies = { store: { createManagerAccount() { called = true; } }, environment: {}, output() { throw new Error('Unexpected output'); } };
  await assert.rejects(createManager([], dependencies));
  await assert.rejects(createManager(['--password', 'secret-must-not-be-accepted'], dependencies));
  await assert.rejects(createManager(['--stdin'], { ...dependencies, input: Readable.from(['invalid-json\n']) }));
  assert.equal(called, false);
});

test('manager CLI accepts explicit environment values and reports conflicts safely', async (t) => {
  const { store } = fixture(t, 'json');
  const output = [];
  const result = await createManager([], { store, environment: { MANAGER_USERNAME: 'manager', MANAGER_PASSWORD: 'environment-manager-fixture' }, output: (line) => output.push(line) });
  assert.equal(result.status, 409);
  assert.equal(output.join('').includes('environment-manager-fixture'), false);
  assert.equal(output.join('').includes('passwordHash'), false);
});

test('role migration dry run reads only schema metadata and role counts', async () => {
  const queries = [];
  const database = {
    enabled: true,
    async query(sql) {
      queries.push(sql);
      if (sql.includes('to_regclass')) return { rows: [{ ready: true }] };
      if (sql.includes('GROUP BY id')) return { rows: [{ id: 'admin', count: 1 }, { id: 'superadmin', count: 1 }] };
      if (sql.includes('FROM pg_constraint')) return { rows: [{ name: 'admin_accounts_id_check', definition: 'old role check', validated: true }] };
      throw new Error('Unexpected migration query');
    },
    async transaction() { throw new Error('Dry run must not mutate schema'); },
  };
  const output = [];
  const result = await migrateRoles(['--dry-run'], { database, output: (line) => output.push(line) });
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.before.accounts.length, 2);
  assert.equal(queries.length, 3);
  assert.equal(queries.some((sql) => /SELECT\s+(?:\*|data)\b/iu.test(sql)), false);
  assert.equal(output.join('').includes('passwordHash'), false);
  await assert.rejects(migrateRoles(['--apply', '--dry-run'], { database }));
});
