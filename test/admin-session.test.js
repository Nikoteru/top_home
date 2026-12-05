const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const adminStore = require('../src/data/adminStore');
const estimatesStore = require('../src/data/estimatesStore');
const contentStore = require('../src/data/store');
const catalogStore = require('../src/data/estimateCatalogStore');
const leadsStore = require('../src/data/leadsStore');
const { createSessionStore } = require('../src/data/sessionStore');
const { createAdminSession, ADMIN_SESSION_TTL_MS, ADMIN_SESSION_COOKIE } = require('../src/middleware/adminSession');

const fixtureLoginPassword = 'integration-only-session-fixture';

function cookieFrom(response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header, 'The response should set an administrator session cookie');
  assert.ok(header.startsWith(ADMIN_SESSION_COOKIE + '='));
  return { header, token: header.split(';')[0], expires: Date.parse(header.match(/;\s*Expires=([^;]+)/i)?.[1]) };
}

function sidFrom(token) {
  const value = decodeURIComponent(token.slice(token.indexOf('=') + 1));
  assert.ok(value.startsWith('s:'));
  return value.slice(2, value.lastIndexOf('.'));
}

function storedSession(store, sid) {
  return new Promise((resolve, reject) => store.get(sid, (error, value) => error ? reject(error) : resolve(value)));
}

async function fixture(t, { credentials = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-admin-session-'));
  const servers = [];
  const secret = randomBytes(32).toString('hex');
  const routerPath = require.resolve('../src/routes/admin');
  const closeApp = async (instance) => {
    if (instance.closed) return;
    instance.closed = true;
    await new Promise((resolve) => instance.server.close(resolve));
    await instance.store.close();
  };
  t.after(async () => {
    for (const instance of servers) await closeApp(instance);
    delete require.cache[routerPath];
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-admin-session-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const isolated = estimatesStore.createFileEstimatesStore(directory);
  for (const [name, method] of Object.entries(isolated)) t.mock.method(estimatesStore, name, method);
  const usernames = { admin: 'session-admin-fixture', superadmin: 'session-super-fixture' };
  t.mock.method(adminStore, 'verifyLogin', (username, entered) => {
    if (entered !== fixtureLoginPassword) return null;
    return Object.keys(usernames).find((role) => usernames[role] === username) || null;
  });
  t.mock.method(adminStore, 'getAdmin', (role = 'admin') => ({ username: usernames[role] }));
  t.mock.method(adminStore, 'updateCredentials', (role, values) => {
    if (!credentials) throw new Error('Session tests must not update credentials');
    assert.equal(values.currentPassword, fixtureLoginPassword);
    usernames[role] = values.username.trim();
    return true;
  });
  t.mock.method(contentStore, 'getContent', () => ({ stages: [], projects: [], calculator: { blocks: [] } }));
  t.mock.method(catalogStore, 'getCatalogEntries', () => []);
  t.mock.method(leadsStore, 'getLeads', () => []);
  delete require.cache[routerPath];
  const router = require(routerPath);
  const startApp = async ({ isProduction = false } = {}) => {
    const store = createSessionStore({ database: { enabled: false }, directory });
    await store.ensureReady();
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
    if (isProduction) app.set('trust proxy', 'loopback');
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(createAdminSession({ store, secret, isProduction }));
    app.get('/fixture-ping', (req, res) => res.send('ok'));
    app.use('/admin', router);
    const server = app.listen(0, '127.0.0.1');
    const instance = { server, store, closed: false };
    servers.push(instance);
    await once(server, 'listening');
    instance.origin = `http://127.0.0.1:${server.address().port}`;
    return instance;
  };
  return { startApp, closeApp };
}

function login(instance, username, token, additionalHeaders = {}) {
  return fetch(instance.origin + '/admin/login', {
    method: 'POST', redirect: 'manual', headers: { ...(token ? { Cookie: token } : {}), ...additionalHeaders },
    body: new URLSearchParams({ username, password: fixtureLoginPassword }),
  });
}

test('administrator sessions rotate on login, slide for thirty minutes, survive app/store recreation, and are destroyed across instances on logout', async (t) => {
  assert.equal(ADMIN_SESSION_TTL_MS, 30 * 60 * 1000);
  assert.equal(ADMIN_SESSION_COOKIE, 'ladoga.sid');
  const { startApp, closeApp } = await fixture(t);
  const first = await startApp();
  for (const pathname of ['/fixture-ping', '/admin/login']) {
    const response = await fetch(first.origin + pathname, { redirect: 'manual' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null, 'A guest page must not create an initialized session');
  }
  const deniedLogin = await fetch(first.origin + '/admin/login', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'unknown-session-fixture', password: 'invalid' }),
  });
  assert.equal(deniedLogin.status, 401);
  assert.equal(deniedLogin.headers.get('set-cookie'), null);
  const destination = '/admin/estimate-runs?source=session-integration';
  const guest = await fetch(first.origin + destination, { redirect: 'manual' });
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get('location'), '/admin/login');
  const guestCookie = cookieFrom(guest);
  const authenticated = await login(first, 'session-admin-fixture', guestCookie.token);
  assert.equal(authenticated.status, 302);
  assert.equal(authenticated.headers.get('location'), destination);
  const adminCookie = cookieFrom(authenticated);
  assert.notEqual(sidFrom(adminCookie.token), sidFrom(guestCookie.token), 'Login must replace the pre-login session ID');
  assert.match(adminCookie.header, /;\s*HttpOnly(?:;|$)/i);
  assert.match(adminCookie.header, /;\s*SameSite=Lax(?:;|$)/i);
  assert.doesNotMatch(adminCookie.header, /;\s*Secure(?:;|$)/i);
  assert.ok(adminCookie.expires - Date.now() >= ADMIN_SESSION_TTL_MS - 5000);
  assert.ok(adminCookie.expires - Date.now() <= ADMIN_SESSION_TTL_MS + 2000);
  const record = await storedSession(first.store, sidFrom(adminCookie.token));
  assert.equal(record.isAdmin, true);
  assert.equal(record.adminRole, 'admin');
  assert.equal(record.adminUsername, 'session-admin-fixture');
  assert.equal(await storedSession(first.store, sidFrom(guestCookie.token)), null);
  const preLoginToken = await fetch(first.origin + '/admin/estimate-runs', { headers: { Cookie: guestCookie.token }, redirect: 'manual' });
  assert.equal(preLoginToken.status, 302);
  assert.equal(preLoginToken.headers.get('location'), '/admin/login');

  await closeApp(first);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const restarted = await startApp();
  const restored = await fetch(restarted.origin + '/admin/estimate-runs', { headers: { Cookie: adminCookie.token }, redirect: 'manual' });
  assert.equal(restored.status, 200);
  const rolledCookie = cookieFrom(restored);
  assert.equal(rolledCookie.token, adminCookie.token);
  assert.ok(rolledCookie.expires > adminCookie.expires, 'Authenticated activity must extend expiration');
  assert.ok(rolledCookie.expires - Date.now() >= ADMIN_SESSION_TTL_MS - 5000);
  assert.equal((await fetch(restarted.origin + '/admin/estimates', { headers: { Cookie: rolledCookie.token }, redirect: 'manual' })).status, 403);
  assert.equal((await fetch(restarted.origin + '/admin/login', { headers: { Cookie: rolledCookie.token }, redirect: 'manual' })).headers.get('location'), '/admin');
  const secondInstance = await startApp();
  assert.equal((await fetch(secondInstance.origin + '/admin/estimate-runs', { headers: { Cookie: rolledCookie.token }, redirect: 'manual' })).status, 200);
  const logout = await fetch(restarted.origin + '/admin/logout', { method: 'POST', headers: { Cookie: rolledCookie.token }, redirect: 'manual' });
  assert.equal(logout.status, 302);
  assert.equal(logout.headers.get('location'), '/admin/login');
  assert.equal(await storedSession(restarted.store, sidFrom(rolledCookie.token)), null);
  const afterLogout = await fetch(secondInstance.origin + '/admin/estimate-runs', { headers: { Cookie: rolledCookie.token }, redirect: 'manual' });
  assert.equal(afterLogout.status, 302);
  assert.equal(afterLogout.headers.get('location'), '/admin/login');
  assert.equal(await storedSession(secondInstance.store, sidFrom(rolledCookie.token)), null, 'A later request must not revive the logged-out session');

  const superLogin = await login(secondInstance, 'session-super-fixture', cookieFrom(afterLogout).token);
  assert.equal(superLogin.status, 302);
  const superCookie = cookieFrom(superLogin);
  assert.notEqual(sidFrom(superCookie.token), sidFrom(adminCookie.token));
  assert.equal((await storedSession(secondInstance.store, sidFrom(superCookie.token))).adminRole, 'superadmin');
  assert.equal((await storedSession(secondInstance.store, sidFrom(superCookie.token))).adminUsername, 'session-super-fixture');
  await closeApp(restarted);
  await closeApp(secondInstance);
  const superRestarted = await startApp();
  assert.equal((await fetch(superRestarted.origin + '/admin/estimates', { headers: { Cookie: superCookie.token }, redirect: 'manual' })).status, 200);
  const invalidSignature = await fetch(superRestarted.origin + '/admin/estimate-runs', {
    headers: { Cookie: ADMIN_SESSION_COOKIE + '=s%3Aattacker-fixed-session.invalid-signature' }, redirect: 'manual',
  });
  assert.equal(invalidSignature.status, 302);
  assert.notEqual(sidFrom(cookieFrom(invalidSignature).token), 'attacker-fixed-session');
});

test('changing administrator credentials updates the authenticated price author login', async (t) => {
  const { startApp } = await fixture(t, { credentials: true });
  const instance = await startApp();
  const signedIn = await login(instance, 'session-admin-fixture');
  assert.equal(signedIn.status, 302);
  const cookie = cookieFrom(signedIn);
  const renamed = await fetch(instance.origin + '/admin/settings/credentials', {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookie.token },
    body: new URLSearchParams({ currentPassword: fixtureLoginPassword, newUsername: '  renamed-admin-fixture  ' }),
  });
  assert.equal(renamed.status, 302);
  assert.equal(renamed.headers.get('location'), '/admin/settings?saved=1');
  const record = await storedSession(instance.store, sidFrom(cookie.token));
  assert.equal(record.isAdmin, true);
  assert.equal(record.adminRole, 'admin');
  assert.equal(record.adminUsername, 'renamed-admin-fixture');
  const { resolveMaterialPriceActor } = require('../src/utils/materialPriceActor');
  assert.deepEqual(await resolveMaterialPriceActor({ session: record }), {
    type: 'user', id: 'admin', role: 'admin', username: 'renamed-admin-fixture',
  });
});

test('production administrator login sets a secure thirty-minute cookie behind the trusted local HTTPS proxy', async (t) => {
  const { startApp } = await fixture(t);
  const production = await startApp({ isProduction: true });
  const response = await login(production, 'session-super-fixture', undefined, { 'X-Forwarded-Proto': 'https' });
  assert.equal(response.status, 302);
  const cookie = cookieFrom(response);
  assert.match(cookie.header, /;\s*Secure(?:;|$)/i);
  assert.match(cookie.header, /;\s*HttpOnly(?:;|$)/i);
  assert.match(cookie.header, /;\s*SameSite=Lax(?:;|$)/i);
  assert.ok(cookie.expires - Date.now() >= ADMIN_SESSION_TTL_MS - 5000);
  const protectedPage = await fetch(production.origin + '/admin/estimates', {
    headers: { Cookie: cookie.token, 'X-Forwarded-Proto': 'https' }, redirect: 'manual',
  });
  assert.equal(protectedPage.status, 200);
});
