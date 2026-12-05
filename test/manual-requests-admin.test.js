const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const leadsStore = require('../src/data/leadsStore');
const expensesStore = require('../src/data/expensesStore');
const contentStore = require('../src/data/store');
const adminStore = require('../src/data/adminStore');
const database = require('../src/data/database');

const fields = ['name', 'phone', 'email', 'details', 'comment'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const valid = { name: 'Offline client', phone: '+7 (999) 123-45-67', email: '', details: '', comment: '' };

async function fixture(t) {
  const leads = [];
  const additions = [];
  t.mock.method(leadsStore, 'getLeads', async () => structuredClone(leads));
  t.mock.method(leadsStore, 'addLead', async (values, context) => {
    additions.push({ values: structuredClone(values), context: structuredClone(context) });
    const lead = { ...structuredClone(values), id: randomUUID(), status: 'new', createdAt: new Date().toISOString(), comment: values.comment || '' };
    if (context?.source === 'manual') Object.assign(lead, { source: 'manual', createdBy: structuredClone(context.actor) });
    leads.unshift(lead);
    return structuredClone(lead);
  });
  for (const method of ['updateLeadStatus', 'updateLeadComment', 'deleteLead']) {
    t.mock.method(leadsStore, method, () => { throw new Error('Creating an enquiry must use one addLead call'); });
  }
  for (const method of ['getContracts', 'getExpenses', 'getExpenseCategories']) t.mock.method(expensesStore, method, async () => []);
  t.mock.method(contentStore, 'getContent', async () => ({ stages: [], projects: [], houses: [], calculator: { blocks: [] } }));
  t.mock.method(adminStore, 'getAdmin', () => { throw new Error('The authenticated session already has its username'); });

  const routerPaths = ['../src/routes/admin', '../src/routes/public'].map((file) => require.resolve(file));
  for (const file of routerPaths) delete require.cache[file];
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get('x-test-role');
    req.session = { isAdmin: Boolean(role), adminRole: role, adminUsername: 'test-admin' };
    next();
  });
  app.use('/admin', require(routerPaths[0]));
  app.use('/', require(routerPaths[1]));
  app.use((error, req, res, next) => res.status(500).send(error.stack));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const file of routerPaths) delete require.cache[file];
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init = {}, role = 'admin') => fetch(origin + url, {
    redirect: 'manual', ...init, headers: { ...(role ? { 'x-test-role': role } : {}), ...init.headers },
  });
  const post = (values, role = 'admin') => request('/admin/requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
  }, role);
  return { request, post, leads, additions };
}

test('manual enquiry form and creation require login and are available to both administrator roles', async (t) => {
  const { request, post, leads, additions } = await fixture(t);
  for (const response of [await request('/admin/requests/new', {}, ''), await post(valid, '')]) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/login');
  }
  assert.deepEqual(leads, []);
  assert.deepEqual(additions, []);
  for (const role of ['admin', 'superadmin']) {
    let response = await request('/admin/requests', {}, role);
    let html = await response.text();
    assert.equal(response.status, 200, html);
    assert.match(html, /href="\/admin\/requests\/new"/u);
    response = await request('/admin/requests/new', {}, role);
    html = await response.text();
    assert.equal(response.status, 200, html);
    const form = html.match(/<form\b[^>]*action="\/admin\/requests"[^>]*>[\s\S]*?<\/form>/u)?.[0];
    assert.ok(form, 'The form posts to the authenticated creation endpoint');
    assert.match(form, /method="POST"/iu);
    for (const field of fields) assert.ok(form.includes(`name="${field}"`), `The form contains ${field}`);
    assert.doesNotMatch(form, /name="(?:id|status|source|actor|createdBy|createdAt)(?:\[|")/u);
    assert.doesNotMatch(html, /setInterval\s*\(|(?:window\.)?location\.reload\s*\(/u, 'Editing the new enquiry cannot be interrupted by automatic reloads');
  }
  assert.equal(additions.length, 0);
});

test('both roles create one normalized manual enquiry with a trusted author and ignore forged metadata', async (t) => {
  const { request, post, leads, additions } = await fixture(t);
  for (const role of ['admin', 'superadmin']) {
    const values = { name: `  Offline <${role}>  `, phone: '  +7 (999) 123-45-67  ', email: '  client@example.test  ', details: '  Asked by phone\nWants a house  ', comment: '  Call tomorrow  ' };
    const response = await post({ ...values, id: 'forged-id', status: 'completed', source: 'website', createdAt: '2000-01-01',
      actor: { type: 'user', role: 'superadmin', username: 'forged-author' }, createdBy: { username: 'forged-author' } }, role);
    assert.equal(response.status, 303, await response.text());
    const lead = leads[0];
    assert.match(lead.id, uuid);
    assert.equal(response.headers.get('location'), `/admin/requests?added=1#request-${lead.id}`);
    assert.deepEqual(additions.at(-1), {
      values: Object.fromEntries(fields.map((key) => [key, values[key].trim()])),
      context: { source: 'manual', actor: { type: 'user', id: role, role, username: 'test-admin' } },
    });
    assert.equal(additions.length, role === 'admin' ? 1 : 2, 'The comment is saved in the initial creation');
    const list = await request(response.headers.get('location'), {}, role);
    const html = await list.text();
    assert.equal(list.status, 200, html);
    assert.match(html, /alert-success/u);
    assert.ok(html.includes(`id="request-${lead.id}"`));
    assert.ok(html.includes(`Offline &lt;${role}&gt;`));
    assert.ok(html.includes('Call tomorrow'));
    assert.doesNotMatch(html, /forged-author|forged-id/u);
    assert.equal(html.includes('/admin/expenses/contracts/new?leadId=' + lead.id), role === 'superadmin');
  }
});

test('invalid manual enquiries return an editable form without adding a record', async (t) => {
  const { post, leads, additions } = await fixture(t);
  const invalid = [
    ['missing name', { name: undefined }], ['blank name', { name: '  ' }], ['long name', { name: 'n'.repeat(201) }],
    ['missing contact', { phone: '', email: '' }], ['short phone', { phone: '123456' }],
    ['long digit count', { phone: '1234567890123456' }], ['phone characters', { phone: '+7 (999) ABC-1234' }],
    ['long phone', { phone: '+' + '1'.repeat(7) + '-'.repeat(43) }],
    ['email without @', { email: 'invalid' }], ['email without domain dot', { email: 'user@domain' }],
    ['email whitespace', { email: 'two names@example.test' }], ['long email', { email: 'e'.repeat(242) + '@example.test' }],
    ['long details', { details: 'd'.repeat(10001) }], ['long comment', { comment: 'c'.repeat(10001) }],
  ];
  for (const field of fields) {
    for (const value of [[], ['unexpected'], {}, { text: 'unexpected' }, null, 123, false]) {
      invalid.push([`${field} has invalid type ${JSON.stringify(value)}`, { [field]: value }]);
    }
  }
  for (const [label, change] of invalid) {
    const response = await post({ ...valid, ...change });
    const html = await response.text();
    assert.equal(response.status, 422, `${label}: ${html}`);
    assert.match(response.headers.get('content-type'), /text\/html/u);
    assert.match(html, /alert-error/u, label);
    assert.match(html, /action="\/admin\/requests"/u, label);
    assert.equal(additions.length, 0, label);
    assert.deepEqual(leads, [], label);
  }
});

test('validation retains and escapes entered values, including hostile markup', async (t) => {
  const { post, additions } = await fixture(t);
  const values = {
    name: 'Client " onfocus="alert(1)', phone: '+7 (999) 123-45-67', email: 'invalid-email',
    details: '</textarea><script>alert("details")</script>', comment: '<img src=x onerror="alert(1)">',
  };
  const response = await post(values);
  const html = await response.text();
  assert.equal(response.status, 422, html);
  assert.match(html, /alert-error/u);
  assert.ok(html.includes('Client &#34; onfocus=&#34;alert(1)'));
  assert.ok(html.includes(values.phone));
  assert.ok(html.includes(values.email));
  assert.ok(html.includes('&lt;/textarea&gt;&lt;script&gt;alert(&#34;details&#34;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=&#34;alert(1)&#34;&gt;'));
  for (const value of [values.name, values.details, values.comment]) assert.ok(!html.includes(value));
  assert.equal(additions.length, 0);
});

test('a newly added manual enquiry is immediately selected in the superadmin contract form', async (t) => {
  const { request, post, leads } = await fixture(t);
  const response = await post({ ...valid, name: 'Offline <contract> client' }, 'superadmin');
  assert.equal(response.status, 303, await response.text());
  const lead = leads[0];
  let contractForm = await request('/admin/expenses/contracts/new?leadId=' + lead.id, {}, 'superadmin');
  let html = await contractForm.text();
  assert.equal(contractForm.status, 200, html);
  const selector = html.match(/<select\b[^>]*name="leadId"[^>]*>[\s\S]*?<\/select>/u)?.[0];
  assert.ok(selector, 'The contract form uses the shared enquiry collection');
  assert.ok(selector.includes(`value="${lead.id}" selected`));
  assert.ok(selector.includes('Offline &lt;contract&gt; client'));
  assert.ok(selector.includes(valid.phone));
  contractForm = await request('/admin/expenses/contracts/new?leadId=' + lead.id, {}, 'admin');
  assert.equal(contractForm.status, 403);
  assert.equal((await post({ name: 'Ordinary admin enquiry', email: 'ordinary@example.test' }, 'admin')).status, 303);
});

test('public website enquiries still call shared creation without manual metadata', async (t) => {
  const { request, additions } = await fixture(t);
  const response = await request('/request', { method: 'POST', body: new URLSearchParams({
    name: '  Website client  ', email: '  website@example.test  ', returnTo: '/', source: 'manual', comment: 'forged private comment',
    'createdBy[username]': 'forged-user', status: 'completed',
  }) }, '');
  assert.equal(response.status, 302, await response.text());
  assert.equal(response.headers.get('location'), '/?sent=1#form');
  assert.deepEqual(additions, [{ values: { name: 'Website client', phone: '', email: 'website@example.test', details: '' }, context: undefined }]);
});

test('shared lead creation writes generated metadata once and preserves public defaults without real storage', async (t) => {
  const previousEnabled = database.enabled;
  const writes = [];
  database.enabled = true;
  t.after(() => { database.enabled = previousEnabled; });
  t.mock.method(database, 'transaction', async (work) => work({ query: async (sql, values) => {
    if (/^INSERT INTO leads\b/u.test(sql)) writes.push(structuredClone(values[1]));
    return { rows: [], rowCount: 1 };
  } }));
  const actor = { type: 'user', id: 'admin', role: 'admin', username: 'test-admin' };
  const started = Date.now();
  const lead = await leadsStore.addLead({ ...valid, comment: 'Initial private note', id: 'forged-id', status: 'completed', source: 'forged-source',
    createdAt: '2000-01-01', createdBy: { username: 'forged-author' }, actor: { username: 'forged-author' } }, { source: 'manual', actor });
  assert.match(lead.id, uuid);
  assert.equal(lead.status, 'new');
  assert.equal(lead.comment, 'Initial private note');
  assert.equal(lead.source, 'manual');
  assert.deepEqual(lead.createdBy, actor);
  assert.ok(Date.parse(lead.createdAt) >= started && Date.parse(lead.createdAt) <= Date.now());
  assert.deepEqual(writes, [lead], 'The complete manual record is inserted in a single creation');
  actor.username = 'renamed-after-save';
  assert.equal(lead.createdBy.username, 'test-admin', 'The saved author is a snapshot');
  const publicLead = await leadsStore.addLead({ ...valid, source: 'manual', createdBy: actor });
  assert.match(publicLead.id, uuid);
  assert.notEqual(publicLead.id, lead.id);
  assert.equal(publicLead.status, 'new');
  assert.equal(publicLead.comment, '');
  assert.equal(publicLead.source, undefined);
  assert.equal(publicLead.createdBy, undefined);
  assert.equal(writes.length, 2);
});
