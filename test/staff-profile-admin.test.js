const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const session = require('express-session');
const adminStore = require('../src/data/adminStore');
const supportChatStore = require('../src/data/supportChatStore');
const { createAdminSession } = require('../src/middleware/adminSession');

const roles = ['admin', 'superadmin', 'manager'];
const stores = {
  adminStore,
  supportChatStore,
  leadsStore: require('../src/data/leadsStore'),
  contentStore: require('../src/data/store'),
  estimatesStore: require('../src/data/estimatesStore'),
  catalogStore: require('../src/data/estimateCatalogStore'),
  pricesStore: require('../src/data/materialPriceStore'),
  historyStore: require('../src/data/materialPriceHistory'),
  expensesStore: require('../src/data/expensesStore'),
  contractFiles: require('../src/services/contractFiles'),
};

async function fixture(t, { unnamed = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-staff-profile-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-staff-profile-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const accounts = Object.fromEntries(roles.map((role) => [role, {
    username: `fixture-${role}`,
    passwordHash: `fixture-unused-password-hash-${role}`,
    marker: `preserve-${role}`,
    ...(unnamed ? {} : { displayName: `Original ${role}` }),
  }]));
  fs.writeFileSync(path.join(directory, 'admin.json'), JSON.stringify({
    ...accounts.admin, superadmin: accounts.superadmin, manager: accounts.manager,
  }));
  const profiles = adminStore.createAdminStore({ database: { enabled: false }, directory });
  const chat = supportChatStore.createFileSupportChatStore(directory);
  const calls = [];
  const rendered = [];
  // Replace every storage boundary before loading the router, including its
  // destructured imports. Only the two temporary stores above may write files.
  for (const [moduleName, module] of Object.entries(stores)) {
    for (const [method, value] of Object.entries(module)) {
      if (typeof value !== 'function' || /^[A-Z]|^create|^withFile/u.test(method)) continue;
      t.mock.method(module, method, async (...args) => {
        const key = `${moduleName}.${method}`;
        calls.push({ key, args: structuredClone(args) });
        if (moduleName === 'adminStore' && ['getAdmin', 'updateProfile'].includes(method)) return profiles[method](...args);
        if (moduleName === 'supportChatStore' && typeof chat[method] === 'function') return chat[method](...args);
        if (key === 'leadsStore.getLeads') return [];
        throw new Error(`Unexpected storage operation in staff profile fixture: ${key}`);
      });
    }
  }
  const routerPaths = ['../src/routes/admin', '../src/routes/estimateCatalogAdmin', '../src/routes/expensesAdmin', '../src/routes/supportChat']
    .map((file) => require.resolve(file));
  for (const file of routerPaths) delete require.cache[file];
  const app = express();
  const sessions = new session.MemoryStore();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use(createAdminSession({ store: sessions, secret: randomBytes(32).toString('hex') }));
  app.use((req, res, next) => {
    const role = req.get('x-fixture-role');
    if (role) {
      req.session.isAdmin = true;
      req.session.adminRole = role;
      req.session.adminUsername = accounts[role]?.username || 'unknown-fixture';
      req.session.displayName = 'Untrusted stale session name';
    }
    const render = res.render;
    res.render = function (view, values, ...args) {
      rendered.push({ view, values: structuredClone(values) });
      return render.call(this, view, values, ...args);
    };
    next();
  });
  app.get('/fixture-session', (req, res) => res.json({
    role: req.session.adminRole, username: req.session.adminUsername,
  }));
  app.use('/admin', require(routerPaths[0]));
  app.use((error, req, res, next) => res.status(500).send(error.message));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    sessions.clear();
    for (const file of routerPaths) delete require.cache[file];
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init = {}) => fetch(origin + url, { redirect: 'manual', ...init });
  const post = (url, values, cookie, headers = {}) => request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: JSON.stringify(values),
  });
  const settings = async (role) => {
    const response = await request('/admin/settings', { headers: { 'x-fixture-role': role } });
    const html = await response.text();
    assert.equal(response.status, 200, html);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie, 'Settings persist the authenticated session');
    const form = html.match(/<form\b[^>]*action="\/admin\/settings\/profile"[^>]*>[\s\S]*?<\/form>/u)?.[0];
    assert.ok(form, 'Every staff role receives its own profile form');
    const csrfToken = form.match(/<input\b(?=[^>]*\bname="csrfToken")(?=[^>]*\bvalue="([^"]+)")[^>]*>/u)?.[1];
    assert.ok(csrfToken, 'The profile form includes a CSRF token');
    return { html, form, cookie, csrfToken };
  };
  return { request, post, settings, profiles, chat, calls, rendered, origin, directory };
}

for (const role of roles) {
  test(`${role} can change only its own display name without changing credentials or another account`, async (t) => {
    const { request, post, settings, profiles, calls, rendered } = await fixture(t);
    const before = profiles.getAdminAccountsForImport();
    const user = await settings(role);
    assert.match(user.form, /name="displayName"/u);
    assert.ok(user.form.includes(`Original ${role}`));
    assert.match(user.html, /href="\/admin\/settings"/u);
    if (role === 'manager') assert.doesNotMatch(user.html, /action="\/admin\/settings\/credentials"/u);
    else assert.match(user.html, /action="\/admin\/settings\/credentials"/u);
    const response = await post('/admin/settings/profile', {
      csrfToken: user.csrfToken, displayName: '  Анна — поддержка  ',
      role: role === 'admin' ? 'superadmin' : 'admin', adminRole: 'superadmin', id: 'superadmin',
      username: 'forged-login', newUsername: 'forged-login', password: 'forged-password',
      currentPassword: 'forged-password', newPassword: 'forged-password',
    }, user.cookie);
    assert.equal(response.status, 303, await response.text());
    assert.equal(response.headers.get('location'), '/admin/settings?profileSaved=1');
    assert.deepEqual(calls.filter(({ key }) => key === 'adminStore.updateProfile').map(({ args }) => args), [
      [role, { displayName: '  Анна — поддержка  ' }],
    ]);
    const after = profiles.getAdminAccountsForImport();
    for (const entry of before) {
      const expected = structuredClone(entry);
      if (entry.id === role) expected.data.displayName = 'Анна — поддержка';
      assert.deepEqual(after.find(({ id }) => id === entry.id), expected);
    }
    const saved = await request('/admin/settings?profileSaved=1', { headers: { Cookie: user.cookie } });
    assert.equal(saved.status, 200, await saved.text());
    const savedValues = rendered.at(-1).values;
    assert.equal(savedValues.profileSaved, true);
    assert.equal(savedValues.displayName, 'Анна — поддержка');
    assert.equal(savedValues.username, `fixture-${role}`);
    assert.equal(savedValues.profileCsrfToken, user.csrfToken, 'A saved profile keeps the active session token');
    const identity = await (await request('/fixture-session', { headers: { Cookie: user.cookie } })).json();
    assert.deepEqual(identity, { role, username: `fixture-${role}` });
    assert.ok(calls.every(({ key }) => ['adminStore.getAdmin', 'adminStore.updateProfile', 'leadsStore.getLeads'].includes(key)));
  });
}

test('legacy accounts can set and clear a name, and profile values are escaped when rendered', async (t) => {
  const { request, post, settings, profiles, rendered } = await fixture(t, { unnamed: true });
  const user = await settings('manager');
  assert.equal(rendered.at(-1).values.displayName, '');
  const label = '<script>alert("profile")</script>';
  const submitted = await request('/admin/settings/profile', {
    method: 'POST', headers: { Cookie: user.cookie },
    body: new URLSearchParams({ csrfToken: user.csrfToken, displayName: label }),
  });
  assert.equal(submitted.status, 303, await submitted.text());
  const page = await request('/admin/settings', { headers: { Cookie: user.cookie } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes(label));
  assert.equal((await post('/admin/settings/profile', { csrfToken: user.csrfToken, displayName: '   ' }, user.cookie)).status, 303);
  assert.deepEqual(await profiles.getAdmin('manager'), { username: 'fixture-manager' });
});

test('invalid profile values return validation errors without changing any account', async (t) => {
  const { post, settings, profiles, rendered } = await fixture(t);
  const user = await settings('manager');
  const before = profiles.getAdminAccountsForImport();
  for (const displayName of [undefined, null, {}, [], 17, 'First\nLast', 'First\tLast', 'Name\u0000', 'Name\u007f', 'x'.repeat(121)]) {
    const response = await post('/admin/settings/profile', { csrfToken: user.csrfToken, displayName }, user.cookie);
    assert.equal(response.status, 422, `${JSON.stringify(displayName)}: ${await response.text()}`);
    assert.equal(rendered.at(-1).view, 'admin/settings');
    assert.ok(rendered.at(-1).values.profileError);
    assert.equal(rendered.at(-1).values.profileCsrfToken, user.csrfToken);
    assert.deepEqual(profiles.getAdminAccountsForImport(), before);
  }
});

test('a removed account cannot be recreated through its existing profile session', async (t) => {
  const { directory, post, settings, profiles } = await fixture(t);
  const user = await settings('manager');
  const file = path.join(directory, 'admin.json');
  const accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete accounts.manager;
  fs.writeFileSync(file, JSON.stringify(accounts));
  const before = fs.readFileSync(file, 'utf8');
  const response = await post('/admin/settings/profile', { csrfToken: user.csrfToken, displayName: 'Missing manager' }, user.cookie);
  assert.equal(response.status, 404, await response.text());
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(await profiles.getAdmin('manager'), null);
});

test('profile writes require authentication, session-bound CSRF and same origin', async (t) => {
  const { request, post, settings, profiles, calls, origin } = await fixture(t);
  const before = profiles.getAdminAccountsForImport();
  for (const response of [await request('/admin/settings'), await post('/admin/settings/profile', { displayName: 'Guest' })]) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/login');
  }
  assert.deepEqual(calls, [], 'Guests never reach account storage');
  for (const role of ['owner', 'MANAGER']) {
    assert.equal((await request('/admin/settings', { headers: { 'x-fixture-role': role } })).status, 403);
    assert.equal((await post('/admin/settings/profile', { displayName: 'Forged' }, undefined, { 'x-fixture-role': role })).status, 403);
  }
  assert.deepEqual(calls, [], 'Unknown authenticated roles never reach account storage');
  const first = await settings('manager');
  const second = await settings('manager');
  assert.notEqual(first.csrfToken, second.csrfToken);
  calls.length = 0;
  for (const csrfToken of [undefined, '', second.csrfToken, 'я'.repeat(43), {}, [first.csrfToken]]) {
    const response = await post('/admin/settings/profile', { csrfToken, displayName: 'Rejected' }, first.cookie);
    assert.equal(response.status, 403, await response.text());
  }
  const foreign = await post('/admin/settings/profile', { csrfToken: first.csrfToken, displayName: 'Rejected' }, first.cookie, { Origin: 'https://other.example' });
  assert.equal(foreign.status, 403, await foreign.text());
  assert.deepEqual(calls, [], 'CSRF and origin rejection precede all profile reads and writes');
  assert.deepEqual(profiles.getAdminAccountsForImport(), before);
  const valid = await post('/admin/settings/profile', { csrfToken: first.csrfToken, displayName: 'Accepted' }, first.cookie, { Origin: origin });
  assert.equal(valid.status, 303, await valid.text());
});

test('manager profile access does not permit credential or business settings changes', async (t) => {
  const { request, post, settings, calls } = await fixture(t);
  const user = await settings('manager');
  assert.equal((await request('/admin/settings', { method: 'HEAD', headers: { Cookie: user.cookie } })).status, 200);
  calls.length = 0;
  for (const url of ['/admin/settings/credentials', '/admin/settings', '/admin/calculator/settings', '/admin/home/headings', '/admin/contacts']) {
    const response = await post(url, { csrfToken: user.csrfToken, displayName: 'Forbidden', newUsername: 'forged', currentPassword: 'forged' }, user.cookie);
    assert.equal(response.status, 403, `${url}: ${await response.text()}`);
  }
  assert.deepEqual(calls, [], 'The manager gate rejects other settings before storage access');
});

for (const role of ['manager', 'superadmin']) {
  test(`${role} chat replies immediately use the current profile and keep historical sender snapshots`, async (t) => {
    const { request, post, settings, profiles, chat } = await fixture(t);
    const user = await settings(role);
    const visitor = await chat.sendVisitorMessage(randomBytes(32).toString('hex'), {
      body: 'Please help', visitorName: 'Named visitor', clientMessageId: randomUUID(),
    });
    assert.ok(visitor.message);
    const conversationId = visitor.conversation.id;
    const inboxResponse = await request('/admin/support-chat/conversations', { headers: { Cookie: user.cookie } });
    assert.equal(inboxResponse.status, 200, await inboxResponse.clone().text());
    const inbox = await inboxResponse.json();
    const reply = async (body) => {
      const response = await post(`/admin/support-chat/conversations/${conversationId}/messages`, {
        csrfToken: inbox.csrfToken, body, clientMessageId: randomUUID(),
        senderId: 'admin', senderName: 'Forged sender', username: 'forged-login', displayName: 'Forged profile', role: 'admin',
      }, user.cookie);
      assert.equal(response.status, 201, await response.clone().text());
      return (await response.json()).message;
    };
    const original = await reply('Original reply');
    assert.equal(original.senderId, role);
    assert.equal(original.senderName, `Original ${role}`);
    assert.equal((await post('/admin/settings/profile', { csrfToken: user.csrfToken, displayName: '  Екатерина  ' }, user.cookie)).status, 303);
    const renamed = await reply('Reply after rename without logging in');
    assert.equal(renamed.senderId, role);
    assert.equal(renamed.senderName, 'Екатерина');
    assert.equal((await post('/admin/settings/profile', { csrfToken: user.csrfToken, displayName: '' }, user.cookie)).status, 303);
    const cleared = await reply('Reply after clearing name');
    assert.equal(cleared.senderId, role);
    assert.equal(cleared.senderName, `fixture-${role}`);
    const history = await chat.listMessages(conversationId);
    assert.deepEqual(history.messages.filter(({ senderType }) => senderType === 'staff'), [original, renamed, cleared]);
    assert.deepEqual(await profiles.getAdmin(role), { username: `fixture-${role}` });
  });
}

test('chat actor resolution reads the current server profile while preserving the login and role', async () => {
  const { resolveSupportChatActor } = require('../src/utils/resolveSupportChatActor');
  const { normalizeChatActor } = require('../src/utils/supportChat');
  const reads = [];
  let account = { username: 'current-login', displayName: '  Татьяна  ' };
  const getAdmin = async (role) => { reads.push(role); return account; };
  const req = { session: { isAdmin: true, adminRole: 'manager', adminUsername: 'old-login', displayName: 'Old name' } };
  const actor = await resolveSupportChatActor(req, { getAdmin });
  assert.deepEqual(actor, { type: 'user', id: 'manager', role: 'manager', username: 'current-login', displayName: 'Татьяна' });
  assert.deepEqual(normalizeChatActor(actor), { id: 'manager', role: 'manager', username: 'Татьяна' });
  account = { username: 'current-login', displayName: '' };
  const fallback = await resolveSupportChatActor(req, { getAdmin });
  assert.equal(fallback.username, 'current-login');
  assert.deepEqual(normalizeChatActor(fallback), { id: 'manager', role: 'manager', username: 'current-login' });
  assert.deepEqual(reads, ['manager', 'manager']);
  assert.deepEqual(normalizeChatActor({ id: 'manager', role: 'manager', username: 'legacy-login' }), {
    id: 'manager', role: 'manager', username: 'legacy-login',
  });
});
