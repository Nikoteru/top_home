const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const PDFDocument = require('pdfkit');
const { createFileExpensesStore } = require('../src/data/expensesStore');
const { createContractFileStore } = require('../src/services/contractFiles');
const { createExpensesRouter } = require('../src/routes/expensesAdmin');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-expenses-admin-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-expenses-admin-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const leads = [{ id: 'lead-one', name: 'Client <one>', phone: '+79991234567', email: '', status: 'new' }];
  const store = createFileExpensesStore(directory, { getLeads: () => structuredClone(leads) });
  const fileDirectory = path.join(directory, 'files');
  const files = createContractFileStore(fileDirectory);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    const role = req.get('x-test-role');
    req.session = { isAdmin: Boolean(role), adminRole: role, adminUsername: 'verified-superadmin' };
    next();
  });
  app.use('/admin/expenses', createExpensesRouter({ store, fileStore: files,
    leadsStore: { getLeads: () => structuredClone(leads) },
    actorResolver: async () => ({ type: 'user', id: 'superadmin', role: 'superadmin', username: 'verified-superadmin' }),
  }));
  app.use((error, req, res, next) => { res.status(500).send(error.stack); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/admin/expenses`;
  const request = (url, init = {}, role = 'superadmin') => fetch(base + url, {
    redirect: 'manual', ...init, headers: { ...(role ? { 'x-test-role': role } : {}), ...init.headers },
  });
  const post = (url, values, role) => request(url, { method: 'POST', body: new URLSearchParams(values) }, role);
  const multipart = (url, values, bytes, role) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(values)) body.set(key, value);
    if (bytes) body.set('file', new Blob([bytes], { type: 'application/pdf' }), 'contract.pdf');
    return request(url, { method: 'POST', body }, role);
  };
  const pdf = async (label) => {
    const doc = new PDFDocument(); const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    const complete = once(doc, 'end');
    doc.text(label); doc.end(); await complete;
    return Buffer.concat(chunks);
  };
  return { directory, fileDirectory, store, files, request, post, multipart, pdf, leads };
}

test('expenses, contracts and file downloads require superadmin before any mutation or upload', async (t) => {
  const { store, request, post, multipart, fileDirectory } = await fixture(t);
  for (const role of ['', 'admin']) {
    const expected = role ? 403 : 302;
    for (const url of ['', '/new', '/categories', '/contracts', '/contracts/new', '/unknown/edit', '/contracts/unknown/file']) {
      assert.equal((await request(url, {}, role)).status, expected, `${role || 'guest'} GET ${url}`);
    }
    for (const url of ['', '/categories', '/contracts', '/unknown', '/unknown/delete', '/categories/unknown/delete', '/contracts/unknown/delete']) {
      assert.equal((await post(url, { title: 'Forbidden', amount: '100' }, role)).status, expected, `${role || 'guest'} POST ${url}`);
    }
    assert.equal((await multipart('/contracts', { title: 'Forbidden' }, Buffer.from('not a PDF'), role)).status, expected);
  }
  assert.deepEqual(await store.getExpenseCategories(), []);
  assert.deepEqual(await store.getContracts(), []);
  assert.deepEqual(await store.getExpenses(), []);
  assert.equal(fs.existsSync(fileDirectory), false);
});

test('superadmin tracks exact expense totals, request contracts and private files with CAS and relation protections', async (t) => {
  const { request, post, multipart, pdf, store, files, fileDirectory, leads } = await fixture(t);
  assert.equal((await request('')).status, 200);
  assert.equal((await post('/categories', { title: 'Materials <category>' })).status, 303);
  const category = (await store.getExpenseCategories())[0];
  assert(category);
  const contractValues = { number: '123/26', title: 'House <contract>', signedAt: '2026-12-05', amount: '1000000.00', leadId: leads[0].id, description: '<script>contract notes</script>', 'actor[username]': 'forged' };
  const bytes = await pdf('Private contract fixture');
  const invalidLead = await multipart('/contracts', { ...contractValues, leadId: 'missing' }, bytes);
  assert.equal(invalidLead.status, 422, await invalidLead.text());
  assert.equal(fs.readdirSync(fileDirectory).length, 0, 'A failed metadata save cleans up its new upload');
  assert.equal((await multipart('/contracts', contractValues, bytes)).status, 303);
  let contract = (await store.getContracts())[0];
  assert.equal(contract.leadId, leads[0].id);
  assert.equal(contract.createdBy.username, 'verified-superadmin');
  assert.equal(contract.file.originalName, 'contract.pdf');
  assert.notEqual(contract.file.storageKey, contract.file.originalName);
  const originalPath = files.getContractFilePath(contract.file);
  assert.deepEqual(fs.readFileSync(originalPath), bytes);
  let response = await request('/contracts/' + contract.id + '/file');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /^attachment;/u);
  assert.match(response.headers.get('cache-control'), /no-store/u);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal((await request('/contracts/' + contract.id + '/file', {}, 'admin')).status, 403);
  assert.equal((await request('/contracts/' + contract.id + '/file', {}, '')).status, 302);
  const expenseValues = { categoryId: category.id, contractId: contract.id, date: '2026-12-05', amount: '0,10', description: '<script>expense notes</script>' };
  assert.equal((await post('', expenseValues)).status, 303);
  assert.equal((await post('', { ...expenseValues, amount: '0.20' })).status, 303);
  assert.equal((await request('?dateFrom=2026-12-10&dateTo=2026-12-01')).status, 422);
  response = await request('?contractId=' + contract.id);
  let html = await response.text();
  assert.equal(response.status, 200, html);
  assert.ok(html.includes('0,30'));
  assert.ok(html.includes('Materials &lt;category&gt;'));
  assert.ok(!html.includes('<script>expense notes</script>'));
  assert.equal((await post('/categories/' + category.id + '/delete', { revision: category.revision })).status, 409);
  assert.equal((await post('/contracts/' + contract.id + '/delete', { revision: contract.revision })).status, 409);
  let deletedLead = false;
  assert.equal((await store.guardLeadDeletion(leads[0].id, () => { deletedLead = true; })).status, 409);
  assert.equal(deletedLead, false);
  assert.equal((await multipart('/contracts/' + contract.id, { ...contractValues, revision: contract.revision, title: 'Updated contract', 'file[storageKey]': '../../forged' })).status, 303);
  let updated = (await store.getContracts())[0];
  assert.deepEqual(updated.file, contract.file, 'Editing metadata preserves the real attachment and ignores forged metadata');
  const stale = await multipart('/contracts/' + contract.id, { ...contractValues, revision: contract.revision }, bytes);
  assert.equal(stale.status, 409);
  assert.equal(fs.readdirSync(fileDirectory).length, 1, 'A stale contract cannot create an orphaned upload');
  response = await multipart('/contracts/' + contract.id, { ...contractValues, revision: updated.revision }, await pdf('Replacement fixture'));
  assert.equal(response.status, 303, await response.text());
  contract = (await store.getContracts())[0];
  assert.equal(fs.existsSync(originalPath), false);
  assert.equal(fs.readdirSync(fileDirectory).length, 1);
  response = await multipart('/contracts/' + contract.id, { ...contractValues, revision: contract.revision, removeFile: '1' });
  assert.equal(response.status, 303, await response.text());
  contract = (await store.getContracts())[0];
  assert.equal(contract.file, null);
  assert.equal(fs.readdirSync(fileDirectory).length, 0);
  assert.equal((await request('/contracts/' + contract.id + '/file')).status, 404);
  for (const expense of await store.getExpenses()) {
    assert.equal((await post('/' + expense.id + '/delete', { revision: expense.revision })).status, 303);
  }
  assert.equal((await post('/contracts/' + contract.id + '/delete', { revision: contract.revision })).status, 303);
  assert.equal(fs.readdirSync(fileDirectory).length, 0);
  assert.equal((await post('/categories/' + category.id + '/delete', { revision: category.revision })).status, 303);
  assert.deepEqual(await store.getExpenses(), []);
  assert.deepEqual(await store.getContracts(), []);
  assert.deepEqual(await store.getExpenseCategories(), []);
});

test('request list exposes contract links only to superadmin and shows protected deletion errors', async (t) => {
  const leadsStore = require('../src/data/leadsStore');
  const expensesStore = require('../src/data/expensesStore');
  t.mock.method(leadsStore, 'getLeads', () => [{ id: 'request-fixture', name: 'Client', phone: '', email: '', details: '', comment: '', status: 'new', createdAt: '2026-12-05T05:00:00.000Z' }]);
  t.mock.method(leadsStore, 'deleteLead', () => ({ status: 409, error: 'К заявке привязан договор.' }));
  t.mock.method(expensesStore, 'getContracts', () => [{ id: 'contract-fixture', title: 'Linked agreement', number: '123', leadId: 'request-fixture' }]);
  const app = express(); app.set('view engine', 'ejs'); app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.session = { isAdmin: true, adminRole: req.get('x-test-role') || 'admin' }; next(); });
  const routerPath = require.resolve('../src/routes/admin'); delete require.cache[routerPath];
  app.use('/admin', require(routerPath));
  t.after(() => { delete require.cache[routerPath]; });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let response = await fetch(origin + '/admin/requests', { headers: { 'x-test-role': 'superadmin' } });
  let html = await response.text(); assert.equal(response.status, 200, html);
  assert.ok(html.includes('href="/admin/expenses"'));
  assert.ok(html.includes('Прикрепить договор'));
  assert.ok(html.includes('/admin/expenses/contracts/contract-fixture/edit'));
  assert.ok(html.includes('id="request-request-fixture"'));
  html = await (await fetch(origin + '/admin/requests')).text();
  assert.ok(!html.includes('Прикрепить договор'));
  assert.ok(!html.includes('Linked agreement'));
  assert.ok(!html.includes('href="/admin/expenses"'));
  response = await fetch(origin + '/admin/requests/request-fixture/delete', { method: 'POST', redirect: 'manual' });
  html = await response.text(); assert.equal(response.status, 409, html);
  assert.ok(html.includes('К заявке привязан договор.'));
});
