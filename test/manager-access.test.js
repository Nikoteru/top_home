const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const ExcelJS = require('exceljs');
const adminStore = require('../src/data/adminStore');
const leadsStore = require('../src/data/leadsStore');
const contentStore = require('../src/data/store');
const estimatesStore = require('../src/data/estimatesStore');
const catalogStore = require('../src/data/estimateCatalogStore');
const pricesStore = require('../src/data/materialPriceStore');
const historyStore = require('../src/data/materialPriceHistory');
const expensesStore = require('../src/data/expensesStore');
const contractFiles = require('../src/services/contractFiles');
const { createAdminSession } = require('../src/middleware/adminSession');

const fixturePassword = 'manager-access-fixture-only';
const usernames = { manager: 'manager', admin: 'fixture-admin', superadmin: 'fixture-superadmin' };
const validLead = { name: 'Offline manager client', phone: '+7 (999) 123-45-67', email: '', details: 'Phone enquiry', comment: 'Call tomorrow' };
const storeModules = { adminStore, leadsStore, contentStore, estimatesStore, catalogStore, pricesStore, historyStore, expensesStore, contractFiles };

async function fixture(t, { verifyLogin } = {}) {
  const calls = [];
  const uploads = [];
  const rendered = [];
  const leads = [];
  const implementations = {
    'adminStore.verifyLogin': verifyLogin || ((username, password) => password === fixturePassword
      ? Object.keys(usernames).find((role) => usernames[role] === username) || null : null),
    'adminStore.getAdmin': (role = 'admin') => ({ username: usernames[role] }),
    'contentStore.getContent': () => ({ houses: [], projects: [], stages: [], advantages: [], calculator: { blocks: [] } }),
    'leadsStore.getLeads': () => structuredClone(leads),
    'leadsStore.addLead': (values, context) => {
      const lead = { ...structuredClone(values), id: randomUUID(), status: 'new', createdAt: new Date().toISOString(),
        source: context.source, createdBy: structuredClone(context.actor) };
      leads.unshift(lead);
      return structuredClone(lead);
    },
    'leadsStore.updateLeadStatus': (id, status) => { leads.find((lead) => lead.id === id).status = status; },
    'leadsStore.updateLeadComment': (id, comment) => { leads.find((lead) => lead.id === id).comment = comment; },
    'leadsStore.deleteLead': (id) => { leads.splice(leads.findIndex((lead) => lead.id === id), 1); },
  };
  // Capture destructured imports too: every storage method is replaced before loading any router.
  for (const [moduleName, module] of Object.entries(storeModules)) {
    for (const [method, value] of Object.entries(module)) {
      if (typeof value !== 'function' || /^[A-Z]/u.test(method)) continue;
      const key = `${moduleName}.${method}`;
      t.mock.method(module, method, async (...args) => {
        calls.push({ key, args: structuredClone(args) });
        if (implementations[key]) return implementations[key](...args);
        if (/^get/u.test(method)) return [];
        throw new Error(`Unexpected storage operation in manager fixture: ${key}`);
      });
    }
  }
  // Never write a real file if an authorization regression reaches Multer.
  for (const method of ['diskStorage', 'memoryStorage']) {
    t.mock.method(multer, method, () => ({
      _handleFile(req, file, callback) {
        uploads.push({ method, field: file.fieldname });
        file.stream.resume();
        callback(new Error('The manager gate must reject uploads before Multer'));
      },
      _removeFile(req, file, callback) { callback(null); },
    }));
  }
  const routerPaths = ['../src/routes/admin', '../src/routes/estimateCatalogAdmin', '../src/routes/expensesAdmin']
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
      if (role === 'legacy') delete req.session.adminRole;
      else req.session.adminRole = role === 'null' ? null : role === 'empty' ? '' : role;
      req.session.adminUsername = usernames[role] || 'fixture-user';
    }
    if (req.get('x-fixture-redirect')) req.session.redirectTo = req.get('x-fixture-redirect');
    const render = res.render;
    res.render = function (view, ...args) {
      rendered.push({ view, isRequestsManager: res.locals.isRequestsManager, isSuperadmin: res.locals.isSuperadmin });
      return render.call(this, view, ...args);
    };
    next();
  });
  app.get('/fixture-session', (req, res) => res.json({
    isAdmin: req.session.isAdmin, adminRole: req.session.adminRole,
    adminUsername: req.session.adminUsername, redirectTo: req.session.redirectTo,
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
  const request = (url, init = {}, role = 'manager') => fetch(origin + url, {
    redirect: 'manual', ...init, headers: { ...(role ? { 'x-fixture-role': role } : {}), ...init.headers },
  });
  const post = (url, values, role = 'manager', headers = {}) => request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(values),
  }, role);
  return { request, post, calls, uploads, rendered, leads };
}

function cookieFrom(response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header, 'The fixture response saves a session cookie');
  return header.split(';')[0];
}

function assertManagerHeader(html) {
  const header = html.match(/<header\b[^>]*class="admin-header"[^>]*>[\s\S]*?<\/header>/u)?.[0];
  assert.ok(header);
  const nav = header.match(/<nav\b[^>]*class="admin-nav"[^>]*>[\s\S]*?<\/nav>/u)?.[0];
  assert.ok(nav);
  assert.deepEqual([...nav.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]), ['/admin/support-chat', '/admin/requests']);
  assert.match(header, /href="\/admin\/requests"[^>]*class="logo logo--admin"/u);
  assert.match(header, /action="\/admin\/logout"/u);
  assert.doesNotMatch(header, /href="\/(?:"|admin\/(?:houses|home|portfolio|stages|contacts|calculator|estimates|estimate-runs|estimate-catalog|expenses|settings))/u);
  assert.doesNotMatch(header, /admin-nav-(?:site|projects|estimates)/u);
}

test('manager sees only enquiries and support chat, and root/login resolve directly to enquiries', async (t) => {
  const { request, calls, rendered } = await fixture(t);
  for (const url of ['/admin', '/admin/', '/admin/login']) {
    const response = await request(url);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/requests');
  }
  for (const url of ['/admin/requests', '/admin/requests/', '/admin/requests/new']) {
    const response = await request(url);
    const html = await response.text();
    assert.equal(response.status, 200, html);
    assertManagerHeader(html);
  }
  const head = await request('/admin/requests', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.ok(rendered.length >= 3);
  assert.ok(rendered.every((locals) => locals.isRequestsManager === true && locals.isSuperadmin === false));
  assert.ok(calls.every(({ key }) => key === 'leadsStore.getLeads'), 'Manager pages only read enquiries');
});

test('manager creates, reads, changes status, comments, exports and deletes enquiries with trusted authorship', async (t) => {
  const { request, post, calls, leads } = await fixture(t);
  let response = await post('/admin/requests', { ...validLead, role: 'superadmin', adminRole: 'superadmin',
    isSuperadmin: true, source: 'website', createdBy: { username: 'forged' }, actor: { role: 'superadmin' } });
  assert.equal(response.status, 303, await response.text());
  assert.equal(leads.length, 1);
  const lead = leads[0];
  assert.equal(response.headers.get('location'), `/admin/requests?added=1#request-${lead.id}`);
  assert.deepEqual(lead.createdBy, { type: 'user', id: 'manager', role: 'manager', username: 'manager' });
  assert.equal(lead.source, 'manual');
  const creation = calls.filter(({ key }) => key === 'leadsStore.addLead');
  assert.equal(creation.length, 1);
  assert.deepEqual(creation[0].args, [validLead, { source: 'manual', actor: lead.createdBy }]);
  response = await request('/admin/requests');
  let html = await response.text();
  assert.equal(response.status, 200, html);
  assert.ok(html.includes(validLead.name));
  assert.ok(html.includes(`action="/admin/requests/${lead.id}/status"`));
  assert.ok(html.includes(`action="/admin/requests/${lead.id}/comment"`));
  assert.ok(html.includes(`action="/admin/requests/${lead.id}/delete"`));
  assert.doesNotMatch(html, /\/admin\/expenses\/contracts/u);
  for (const status of ['completed', 'rejected', 'new']) {
    response = await post(`/admin/requests/${lead.id}/status`, { status });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/requests');
    assert.equal(lead.status, status);
  }
  response = await post(`/admin/requests/${lead.id}/comment`, { comment: '  Updated <private> note  ' });
  assert.equal(response.status, 302);
  assert.equal(lead.comment, 'Updated <private> note');
  html = await (await request('/admin/requests')).text();
  assert.ok(html.includes('Updated &lt;private&gt; note'));
  response = await request('/admin/requests/export.xlsx');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(response.headers.get('content-disposition'), /^attachment;/u);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()));
  const sheet = workbook.getWorksheet('Обращения');
  assert.equal(sheet.rowCount, 2);
  assert.equal(sheet.getRow(2).getCell(2).value, validLead.name);
  assert.equal(sheet.getRow(2).getCell(6).value, lead.comment);
  response = await post(`/admin/requests/${lead.id}/delete`, {});
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/requests');
  assert.deepEqual(leads, []);
  assert.ok(calls.every(({ key }) => key.startsWith('leadsStore.')), 'Enquiry actions never read finance, content or account storage');
});

test('manager login trusts verified credentials, rotates its session and discards hidden-page redirects', async (t) => {
  const { request, post, calls } = await fixture(t);
  for (const destination of ['/admin/settings', '/admin/estimate-catalog/prices', '/admin/expenses/contracts', '/admin/requests/new']) {
    const guest = await request(destination, {}, null);
    assert.equal(guest.status, 302);
    assert.equal(guest.headers.get('location'), '/admin/login');
    const oldCookie = cookieFrom(guest);
    const response = await post('/admin/login', { username: 'manager', password: fixturePassword,
      role: 'superadmin', adminRole: 'superadmin', isAdmin: true, isSuperadmin: true,
      redirectTo: '/admin/settings' }, null, { Cookie: oldCookie });
    assert.equal(response.status, 302, await response.text());
    assert.equal(response.headers.get('location'), '/admin/requests');
    const cookie = cookieFrom(response);
    assert.notEqual(cookie, oldCookie, 'Successful login regenerates the session');
    const identity = await (await request('/fixture-session', { headers: { Cookie: cookie } }, null)).json();
    assert.deepEqual(identity, { isAdmin: true, adminRole: 'manager', adminUsername: 'manager' });
    const forbidden = await request('/admin/settings', { headers: { Cookie: cookie } }, null);
    assert.equal(forbidden.status, 403);
    const allowed = await request('/admin/requests', { headers: { Cookie: cookie } }, null);
    assert.equal(allowed.status, 200, await allowed.text());
    const stale = await request('/admin/requests', { headers: { Cookie: oldCookie } }, null);
    assert.equal(stale.status, 302, 'The previous session cannot access enquiries');
  }
  assert.equal(calls.filter(({ key }) => key === 'adminStore.verifyLogin').length, 4);
  assert.ok(calls.every(({ key }) => ['adminStore.verifyLogin', 'leadsStore.getLeads'].includes(key)));
});

test('manager logout destroys the authenticated session; wrong credentials cannot claim a role', async (t) => {
  const { request, post } = await fixture(t);
  const invalid = await post('/admin/login', { username: 'manager', password: 'invalid-fixture-password', adminRole: 'superadmin' }, null);
  assert.equal(invalid.status, 401);
  const login = await post('/admin/login', { username: 'manager', password: fixturePassword }, null);
  assert.equal(login.status, 302);
  const cookie = cookieFrom(login);
  const response = await post('/admin/logout', {}, null, { Cookie: cookie });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/login');
  const after = await request('/admin/requests', { headers: { Cookie: cookie } }, null);
  assert.equal(after.status, 302);
  assert.equal(after.headers.get('location'), '/admin/login');
});

test('manager is rejected before any storage access on every other admin resource and HTTP method', async (t) => {
  const { request, calls, uploads } = await fixture(t);
  const resources = [
    '/settings', '/settings/credentials', '/houses', '/house', '/house/1', '/house/1/inclusions',
    '/house/1/estimate', '/house/1/presentation.zip', '/house/1/gallery', '/house/1/gallery/0/delete', '/house/1/delete',
    '/home', '/home/headings', '/home/design', '/hero', '/advantage/1', '/contacts',
    '/portfolio', '/portfolio/1', '/portfolio/1/photos', '/portfolio/1/photos/0/cover', '/portfolio/1/photos/0/delete', '/portfolio/1/delete',
    '/stages', '/stages/1', '/stages/1/move', '/stages/1/photos', '/stages/1/photos/0/delete', '/stages/1/delete',
    '/calculator', '/calculator/directory', '/calculator/settings', '/calculator/blocks', '/calculator/blocks/1', '/calculator/blocks/1/move', '/calculator/blocks/1/delete',
    '/estimates', '/estimates/new', '/estimates/1', '/estimates/1/copy', '/estimates/1/delete', '/estimates/units', '/estimates/units/1',
    '/estimate-runs', '/estimate-runs/new', '/estimate-runs/1', '/estimate-runs/1/export.xlsx',
    '/estimate-catalog', '/estimate-catalog/new', '/estimate-catalog/1', '/estimate-catalog/1/edit', '/estimate-catalog/1/history',
    '/estimate-catalog/import', '/estimate-catalog/prices', '/estimate-catalog/prices/settings',
    '/expenses', '/expenses/new', '/expenses/1', '/expenses/1/edit', '/expenses/1/delete',
    '/expenses/categories', '/expenses/categories/1', '/expenses/categories/1/delete',
    '/expenses/contracts', '/expenses/contracts/new', '/expenses/contracts/1', '/expenses/contracts/1/edit', '/expenses/contracts/1/file', '/expenses/contracts/1/delete',
    '/contracts', '/unknown-future-section',
  ];
  for (const resource of resources) {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      const response = await request('/admin' + resource, { method });
      assert.equal(response.status, 403, `${method} ${resource}: ${await response.text()}`);
    }
  }
  assert.deepEqual(calls, [], 'Forbidden routes must not read or write any store');
  assert.deepEqual(uploads, []);
});

test('case changes, encoded paths, trailing slashes and enquiry prefix lookalikes cannot bypass the manager gate', async (t) => {
  const { request, calls } = await fixture(t);
  for (const url of [
    '/admin/SETTINGS', '/admin/Settings/', '/admin/HOUSES', '/ADMIN/HoUsEs/',
    '/admin/settings/', '/admin/settings//', '/admin/%73ettings', '/admin/%65stimate-catalog/prices',
    '/admin/estimate-catalog%2fprices', '/admin/%65xpenses/contracts/1/file', '/admin/requests/../settings',
    '/admin/requests%2f..%2fsettings', '/admin/requests/unknown', '/admin/requests/new/extra',
    '/admin/requests/export.xlsx/extra', '/admin/requests-anything', '/admin/requests/1/comment/extra',
  ]) {
    for (const method of ['GET', 'POST']) {
      const response = await request(url, { method });
      assert.equal(response.status, 403, `${method} ${url}: ${await response.text()}`);
    }
  }
  for (const [method, url] of [
    ['POST', '/admin'], ['POST', '/admin/requests/new'], ['POST', '/admin/requests/export.xlsx'],
    ['GET', '/admin/logout'], ['GET', '/admin/requests/1/comment'], ['GET', '/admin/requests/1/status'],
    ['GET', '/admin/requests/1/delete'], ['PUT', '/admin/requests'], ['DELETE', '/admin/requests/1/delete'],
    ['PATCH', '/admin/login'], ['OPTIONS', '/admin/requests'],
  ]) {
    const response = await request(url, { method });
    assert.equal(response.status, 403, `${method} ${url}: ${await response.text()}`);
  }
  assert.deepEqual(calls, []);
});

test('manager multipart uploads are forbidden before disk or memory Multer processing', async (t) => {
  const { request, uploads, calls } = await fixture(t);
  for (const [url, field, type] of [
    ['/admin/house', 'image', 'image/png'], ['/admin/house/1', 'image', 'image/png'],
    ['/admin/house/1/gallery', 'images', 'image/png'], ['/admin/home/design', 'image', 'image/png'],
    ['/admin/hero', 'image', 'image/png'], ['/admin/advantage/1', 'image', 'image/png'],
    ['/admin/portfolio', 'photos', 'image/png'], ['/admin/portfolio/1/photos', 'photos', 'image/png'],
    ['/admin/stages/1/photos', 'photos', 'image/png'], ['/admin/calculator/blocks/1', 'option_0', 'image/png'],
    ['/admin/estimate-catalog/import', 'workbook', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['/admin/expenses/contracts', 'file', 'application/pdf'], ['/admin/expenses/contracts/1', 'file', 'application/pdf'],
  ]) {
    const form = new FormData();
    form.set(field, new Blob(['fixture upload content'], { type }), 'fixture-upload');
    const response = await request(url, { method: 'POST', body: form });
    assert.equal(response.status, 403, `${url}: ${await response.text()}`);
  }
  assert.deepEqual(uploads, [], 'Neither disk nor memory storage receives a file');
  assert.deepEqual(calls, [], 'Upload rejection precedes all resource reads and writes');
});

test('unknown authenticated roles fail closed on requests and nested routers', async (t) => {
  const { request, post, calls } = await fixture(t);
  for (const role of ['owner', 'MANAGER', 'superadmin-forged', 'null', 'empty']) {
    for (const url of ['/admin', '/admin/requests', '/admin/requests/new', '/admin/requests/export.xlsx', '/admin/houses', '/admin/estimate-catalog', '/admin/expenses']) {
      const response = await request(url, {}, role);
      assert.equal(response.status, 403, `${role}: ${url}`);
    }
    assert.equal((await post('/admin/requests', validLead, role)).status, 403);
  }
  assert.deepEqual(calls, []);
});

test('a truthy unknown verification result never initializes an authenticated administrator session', async (t) => {
  const { request, post, calls } = await fixture(t, { verifyLogin: () => 'owner' });
  const response = await post('/admin/login', { username: 'fixture-unknown', password: fixturePassword }, null,
    { 'x-fixture-redirect': '/admin/houses' });
  assert.equal(response.status, 401);
  const identity = await (await request('/fixture-session', { headers: { Cookie: cookieFrom(response) } }, null)).json();
  assert.equal(identity.isAdmin, undefined);
  assert.equal(identity.adminRole, undefined);
  assert.deepEqual(calls.map(({ key }) => key), ['adminStore.verifyLogin']);
});

test('existing administrator roles and role-less legacy sessions retain their navigation and access', async (t) => {
  const { request, post, rendered } = await fixture(t);
  for (const role of ['admin', 'superadmin', 'legacy']) {
    let response = await request('/admin', {}, role);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/houses');
    response = await request('/admin/login', {}, role);
    assert.equal(response.headers.get('location'), '/admin');
    for (const url of ['/admin/houses', '/admin/estimate-catalog', '/admin/requests']) {
      response = await request(url, {}, role);
      const html = await response.text();
      assert.equal(response.status, 200, `${role}: ${url}: ${html}`);
      assert.match(html, /href="\/admin\/houses"/u);
      assert.match(html, /href="\/admin\/settings"/u);
    }
    assert.equal((await request('/admin/expenses', {}, role)).status, role === 'superadmin' ? 200 : 403);
  }
  assert.ok(rendered.every((locals) => locals.isRequestsManager === false));
  for (const role of ['admin', 'superadmin']) {
    const destination = '/admin/estimate-catalog?source=manager-access-fixture';
    const response = await post('/admin/login', { username: usernames[role], password: fixturePassword, adminRole: 'manager' }, null,
      { 'x-fixture-redirect': destination });
    assert.equal(response.status, 302, await response.text());
    assert.equal(response.headers.get('location'), destination);
    const identity = await (await request('/fixture-session', { headers: { Cookie: cookieFrom(response) } }, null)).json();
    assert.deepEqual(identity, { isAdmin: true, adminRole: role, adminUsername: usernames[role] });
  }
});
