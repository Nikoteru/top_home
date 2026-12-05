const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createFileSupportChatStore } = require('../src/data/supportChatStore');
const { createPublicSupportChatRouter, createAdminSupportChatRouter } = require('../src/routes/supportChat');
const { restrictAdminAccess } = require('../src/middleware/adminAccess');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-chat-api-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-chat-api-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const store = createFileSupportChatStore(directory);
  const sessions = Object.fromEntries(['manager', 'admin', 'superadmin'].map((role) => [role, { isAdmin: true, adminRole: role, adminUsername: 'verified-' + role }]));
  const app = express(); app.set('view engine', 'ejs'); app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.json());
  app.use((req, res, next) => { req.session = sessions[req.get('x-role')] || {}; next(); });
  app.use('/api/support-chat', createPublicSupportChatRouter({ store, secret: crypto.randomBytes(32).toString('hex') }));
  app.use('/admin', restrictAdminAccess);
  app.use('/admin/support-chat', createAdminSupportChatRouter({ store, actorResolver: async (req) => ({ id: req.session.adminRole, role: req.session.adminRole, username: req.session.adminUsername }) }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(origin + url, { redirect: 'manual', ...options });
  const bootstrap = async (cookie) => {
    const response = await request('/api/support-chat', { headers: cookie ? { Cookie: cookie } : {} });
    assert.equal(response.status, 200);
    return { cookie: response.headers.get('set-cookie')?.split(';')[0] || cookie, payload: await response.json() };
  };
  const send = (visitor, body, extra = {}) => request('/api/support-chat/messages', { method: 'POST', headers: { Cookie: visitor.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ body, name: 'Alice', clientMessageId: crypto.randomUUID(), csrfToken: visitor.payload.csrfToken, ...extra }) });
  const staff = (url, role = 'manager', options = {}) => request('/admin/support-chat' + url, { ...options, headers: { 'x-role': role, ...options.headers } });
  return { directory, store, request, bootstrap, send, staff, origin };
}

test('chat isolates visitors by HttpOnly identity and never trusts client author, time or conversation ID', async (t) => {
  const { directory, store, bootstrap, send, request } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  assert.notEqual(a.cookie, b.cookie);
  assert.equal(a.payload.conversation, null); assert.equal(b.payload.conversation, null);
  assert.equal(a.payload.nameRequired, true); assert.equal(b.payload.nameRequired, true);
  assert.equal(fs.existsSync(path.join(directory, 'support-chat.json')), false, 'Opening chat should not create empty database dialogues');
  let response = await send(a, 'A private message', { name: 'Alice', senderType: 'staff', senderId: 'superadmin', senderName: 'Forged', createdAt: '2000-01-01', conversationId: crypto.randomUUID() });
  assert.equal(response.status, 201);
  const first = await response.json();
  assert.equal(first.nameRequired, false);
  assert.equal(first.message.senderType, 'visitor'); assert.equal(first.message.senderName, 'Alice');
  assert.equal(first.message.senderId, first.conversation.id);
  assert.notEqual(first.message.createdAt, '2000-01-01');
  assert.equal(first.conversation.visitorKey, undefined);
  response = await send(b, 'B private message', { name: 'Bob', conversationId: first.conversation.id });
  const second = await response.json(); assert.notEqual(second.conversation.id, first.conversation.id);
  response = await request('/api/support-chat/messages?conversationId=' + first.conversation.id, { headers: { Cookie: b.cookie } });
  const isolated = await response.json();
  assert.deepEqual(isolated.messages.map((message) => message.body), ['B private message']);
  assert.equal(isolated.conversation.id, second.conversation.id);
  assert(!JSON.stringify(isolated).includes('A private message'));
  assert.equal((await bootstrap(a.cookie)).payload.conversation.id, first.conversation.id, 'Navigation and reload preserve the visitor thread');
  assert.equal((await store.listConversations()).length, 2);
  const forgedCookie = a.cookie.slice(0, -1) + (a.cookie.endsWith('a') ? 'b' : 'a');
  assert.equal((await request('/api/support-chat/messages', { headers: { Cookie: forgedCookie } })).status, 403);
});

test('a valid visitor name is required before the first message and rejected names create no empty dialogue', async (t) => {
  const { directory, bootstrap, send, request, store } = await fixture(t);
  const visitor = await bootstrap();
  const ledger = path.join(directory, 'support-chat.json');
  assert.equal(visitor.payload.nameRequired, true);
  const names = [undefined, null, [], {}, '', ' ', '\n', 'Alice\nSmith', 'Alice\u0000', 'x'.repeat(121)];
  for (const name of names) {
    const response = await send(visitor, 'A message that must not be stored', { name });
    assert.equal(response.status, 422, 'Invalid name: ' + JSON.stringify(name));
    const result = await response.json();
    assert.equal(result.code, 'NAME_REQUIRED');
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
    assert.deepEqual(await store.listConversations(), []);
    assert.equal(fs.existsSync(ledger), false, 'Rejected messages must not create a conversation ledger');
  }
  const history = await (await request('/api/support-chat/messages', { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(history.nameRequired, true);
  assert.equal(history.conversation, null);
  assert.deepEqual(history.messages, []);
  const read = await request('/api/support-chat/read', { method: 'POST', headers: { Cookie: visitor.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrfToken: visitor.payload.csrfToken, throughSequence: 0 }) });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).nameRequired, true);
  assert.equal(fs.existsSync(ledger), false);
});

test('named visitors resume after reload without resubmitting their name or contact', async (t) => {
  const { directory, bootstrap, send, request, store } = await fixture(t);
  const visitor = await bootstrap();
  const response = await send(visitor, 'First question', { name: '  Алина  ', contact: '  alice@example.test  ' });
  assert.equal(response.status, 201);
  const first = await response.json();
  assert.equal(first.nameRequired, false);
  assert.equal(first.message.senderName, 'Алина');
  assert.equal(first.conversation.visitorName, 'Алина');
  assert.equal(first.conversation.visitorContact, 'alice@example.test');
  const reloaded = await bootstrap(visitor.cookie);
  assert.equal(reloaded.cookie, visitor.cookie);
  assert.equal(reloaded.payload.nameRequired, false);
  assert.equal(reloaded.payload.conversation.id, first.conversation.id);
  assert.equal(reloaded.payload.conversation.visitorName, 'Алина');
  assert.equal(reloaded.payload.conversation.visitorContact, 'alice@example.test');
  const nextResponse = await send(reloaded, 'Follow-up question', { name: undefined });
  assert.equal(nextResponse.status, 201);
  const next = await nextResponse.json();
  assert.equal(next.nameRequired, false);
  assert.equal(next.conversation.id, first.conversation.id);
  assert.equal(next.message.senderName, 'Алина');
  assert.equal(next.conversation.visitorContact, 'alice@example.test');
  const ledger = path.join(directory, 'support-chat.json');
  const unchanged = fs.readFileSync(ledger, 'utf8');
  const blankResponse = await send(reloaded, 'Rejected blank rename', { name: '  ' });
  assert.equal(blankResponse.status, 422);
  assert.equal((await blankResponse.json()).code, 'NAME_REQUIRED');
  assert.equal(fs.readFileSync(ledger, 'utf8'), unchanged, 'A blank name must not clear an existing visitor identity');
  assert.equal((await store.getConversation(first.conversation.id)).visitorNameProvided, true);
  assert.equal((await store.listMessages(first.conversation.id)).messages.length, 2);
  const history = await (await request('/api/support-chat/messages', { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(history.nameRequired, false);
  const read = await request('/api/support-chat/read', { method: 'POST', headers: { Cookie: visitor.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrfToken: reloaded.payload.csrfToken, throughSequence: next.message.sequence }) });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).nameRequired, false);
});

test('visitors with the same provided name keep separate cookie-owned conversations', async (t) => {
  const { bootstrap, send, request, store } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  const firstResponse = await send(a, 'Private question A', { name: 'Алексей' });
  const secondResponse = await send(b, 'Private question B', { name: 'Алексей' });
  assert.equal(firstResponse.status, 201); assert.equal(secondResponse.status, 201);
  const first = await firstResponse.json(); const second = await secondResponse.json();
  assert.notEqual(first.conversation.id, second.conversation.id);
  assert.equal(first.conversation.visitorName, second.conversation.visitorName);
  for (const [visitor, own, other] of [[a, first, second], [b, second, first]]) {
    const history = await (await request('/api/support-chat/messages?conversationId=' + other.conversation.id, { headers: { Cookie: visitor.cookie } })).json();
    assert.equal(history.nameRequired, false);
    assert.equal(history.conversation.id, own.conversation.id);
    assert.deepEqual(history.messages.map((message) => message.id), [own.message.id]);
  }
  assert.equal((await store.listConversations()).length, 2);
});

test('legacy unnamed history requires a name in its existing conversation and retains old sender snapshots', async (t) => {
  const { directory, bootstrap, send, request, store } = await fixture(t);
  const visitor = await bootstrap();
  const token = decodeURIComponent(visitor.cookie.slice(visitor.cookie.indexOf('=') + 1)).split('.')[0];
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const seeded = await store.sendVisitorMessage(key, { body: 'Legacy anonymous question', clientMessageId: crypto.randomUUID() });
  assert.ok(seeded.message);
  const ledgerPath = path.join(directory, 'support-chat.json');
  const legacyLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  delete legacyLedger.conversations[0].visitorNameProvided;
  fs.writeFileSync(ledgerPath, JSON.stringify(legacyLedger));
  const original = fs.readFileSync(ledgerPath, 'utf8');
  const reloaded = await bootstrap(visitor.cookie);
  assert.equal(reloaded.payload.nameRequired, true);
  assert.equal(reloaded.payload.conversation.id, seeded.conversation.id);
  assert.deepEqual(reloaded.payload.messages, [seeded.message]);
  const rejected = await send(reloaded, 'Must not append', { name: undefined });
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).code, 'NAME_REQUIRED');
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), original);
  const response = await send(reloaded, 'Question with a name', { name: 'Мария' });
  assert.equal(response.status, 201);
  const accepted = await response.json();
  assert.equal(accepted.nameRequired, false);
  assert.equal(accepted.conversation.id, seeded.conversation.id);
  assert.equal(accepted.message.senderName, 'Мария');
  assert.equal((await store.getConversation(seeded.conversation.id)).visitorNameProvided, true);
  const history = await (await request('/api/support-chat/messages', { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(history.nameRequired, false);
  assert.deepEqual(history.messages[0], seeded.message, 'Supplying a name must preserve every old message field');
  assert.deepEqual(history.messages.map((message) => message.body), ['Legacy anonymous question', 'Question with a name']);
  assert.equal((await store.listConversations()).length, 1);
});

test('an explicitly provided fallback-looking name is remembered without guessing from its text', async (t) => {
  const { bootstrap, send, store } = await fixture(t);
  const visitor = await bootstrap();
  const token = decodeURIComponent(visitor.cookie.slice(visitor.cookie.indexOf('=') + 1)).split('.')[0];
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const seeded = await store.sendVisitorMessage(key, { body: 'Old question' });
  const response = await send(visitor, 'I provided this name', { name: seeded.conversation.visitorName });
  assert.equal(response.status, 201);
  const saved = await response.json();
  assert.equal(saved.conversation.visitorName, seeded.conversation.visitorName);
  assert.equal(saved.nameRequired, false);
  assert.equal((await store.getConversation(saved.conversation.id)).visitorNameProvided, true);
  const reloaded = await bootstrap(visitor.cookie);
  assert.equal(reloaded.payload.nameRequired, false);
  assert.equal((await send(reloaded, 'Next message', { name: undefined })).status, 201);
});

test('legacy named conversations remain usable without rewriting existing history', async (t) => {
  const { directory, bootstrap, send, store } = await fixture(t);
  const visitor = await bootstrap();
  const response = await send(visitor, 'Original named question', { name: 'Ирина', contact: 'irina@example.test' });
  assert.equal(response.status, 201);
  const first = await response.json();
  const ledgerPath = path.join(directory, 'support-chat.json');
  const legacyLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  delete legacyLedger.conversations[0].visitorNameProvided;
  fs.writeFileSync(ledgerPath, JSON.stringify(legacyLedger));
  const unchanged = fs.readFileSync(ledgerPath, 'utf8');
  const reloaded = await bootstrap(visitor.cookie);
  assert.equal(reloaded.payload.nameRequired, false);
  assert.equal(reloaded.payload.conversation.id, first.conversation.id);
  assert.deepEqual(reloaded.payload.messages, [first.message]);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), unchanged, 'Opening legacy history must not modify the ledger');
  const nextResponse = await send(reloaded, 'Resumed named question', { name: undefined });
  assert.equal(nextResponse.status, 201);
  const next = await nextResponse.json();
  assert.equal(next.nameRequired, false);
  assert.equal(next.conversation.id, first.conversation.id);
  assert.equal(next.conversation.visitorName, 'Ирина');
  assert.equal(next.conversation.visitorContact, 'irina@example.test');
  assert.equal(next.message.senderName, 'Ирина');
  const history = await store.listMessages(first.conversation.id);
  assert.deepEqual(history.messages[0], first.message);
  assert.equal(history.messages.length, 2);
});

test('public writes require a matching CSRF proof and same origin; retries create only one message', async (t) => {
  const { bootstrap, send, request, store } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  for (const token of ['', b.payload.csrfToken, 'я'.repeat(43)]) {
    assert.equal((await send(a, 'Blocked', { csrfToken: token })).status, 403);
  }
  assert.equal((await request('/api/support-chat/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'No cookie', csrfToken: a.payload.csrfToken }) })).status, 403);
  assert.equal((await request('/api/support-chat/messages', { method: 'POST', headers: { Cookie: a.cookie, Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Cross origin', csrfToken: a.payload.csrfToken }) })).status, 403);
  assert.deepEqual(await store.listConversations(), []);
  for (const body of ['', ' ', {}, ['message'], 'x'.repeat(4001)]) {
    const response = await send(a, body);
    assert.equal(response.status, 422);
    assert.notEqual((await response.json()).code, 'NAME_REQUIRED', 'A valid name must not mask ordinary body validation');
  }
  const clientMessageId = crypto.randomUUID();
  const first = await (await send(a, 'One logical message', { clientMessageId })).json();
  const retry = await (await send(a, 'One logical message', { clientMessageId })).json();
  assert.equal(first.message.id, retry.message.id);
  assert.equal(first.conversation.id, retry.conversation.id);
  assert.equal(first.nameRequired, false); assert.equal(retry.nameRequired, false);
  assert.equal(first.message.clientMessageId, clientMessageId);
  assert.equal(retry.message.senderName, 'Alice');
  assert.equal((await store.listMessages(first.conversation.id)).messages.length, 1);
});

test('only authorized support staff see dialogues; replies retain verified identity and are delivered to the correct visitor', async (t) => {
  const { bootstrap, send, request, staff } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  const first = await (await send(a, 'Help Alice', { name: 'Alice' })).json();
  await send(b, 'Help Bob', { name: 'Bob' });
  assert.equal((await request('/admin/support-chat/conversations')).status, 401);
  assert.equal((await staff('/conversations', 'admin')).status, 403);
  assert.equal((await staff('', 'manager')).status, 200);
  const inbox = await (await staff('/conversations', 'manager')).json();
  assert.equal(inbox.conversations.length, 2); assert(inbox.conversations.every((entry) => entry.visitorKey === undefined));
  const id = first.conversation.id;
  const post = (suffix, values, csrfToken = inbox.csrfToken) => staff('/conversations/' + id + suffix, 'manager', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csrfToken, ...values }) });
  assert.equal((await post('/messages', { body: 'Wrong token' }, 'я'.repeat(43))).status, 403);
  assert.equal((await post('/messages', { body: 'Answer for Alice', senderName: 'Forged employee', clientMessageId: crypto.randomUUID() })).status, 201);
  let page = await (await request('/api/support-chat/messages?after=' + first.message.sequence, { headers: { Cookie: a.cookie } })).json();
  assert.equal(page.messages[0].body, 'Answer for Alice');
  assert.equal(page.messages[0].senderType, 'staff'); assert.equal(page.messages[0].senderName, 'verified-manager');
  assert.equal(page.conversation.visitorUnreadCount, 1);
  const other = await (await request('/api/support-chat/messages', { headers: { Cookie: b.cookie } })).json();
  assert(other.messages.every((message) => message.body !== 'Answer for Alice'));
  assert.equal((await post('/read', { throughSequence: first.message.sequence })).status, 200);
  assert.equal((await post('/status', { status: 'closed' })).status, 200);
  assert.equal((await send(a, 'Another question')).status, 201);
  page = (await bootstrap(a.cookie)).payload;
  assert.equal(page.conversation.status, 'open');
  assert.equal((await staff('/conversations/not-a-uuid/messages')).status, 422);
  assert.equal((await staff('/conversations', 'superadmin')).status, 200);
});

test('read cursors are bounded and history pagination does not skip messages', async (t) => {
  const { bootstrap, send, request, store } = await fixture(t);
  const visitor = await bootstrap();
  const first = await (await send(visitor, 'Message 0')).json();
  const key = (await store.listConversations())[0].visitorKey;
  for (let index = 1; index < 56; index++) await store.sendVisitorMessage(key, { body: 'Message ' + index, clientMessageId: crypto.randomUUID() });
  let page = (await bootstrap(visitor.cookie)).payload;
  assert.equal(page.messages.length, 50); assert.equal(page.hasOlder, true);
  const older = await (await request('/api/support-chat/messages?before=' + page.beforeSequence, { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(older.messages.length, 6);
  assert.equal(new Set([...older.messages, ...page.messages].map((message) => message.id)).size, 56);
  page = await (await request('/api/support-chat/messages?after=' + first.message.sequence, { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(page.messages.length, 50);
  assert.equal(page.latestSequence, page.messages.at(-1).sequence, 'Forward pagination cursor must refer to the loaded page');
  const remaining = await (await request('/api/support-chat/messages?after=' + page.latestSequence, { headers: { Cookie: visitor.cookie } })).json();
  assert.equal(remaining.messages.length, 5);
  assert.equal((await request('/api/support-chat/messages?after=invalid', { headers: { Cookie: visitor.cookie } })).status, 422);
});

test('staff inbox pages through every dialogue beyond the first hundred', async (t) => {
  const { store, staff } = await fixture(t);
  for (let index = 0; index < 104; index++) {
    const key = crypto.createHash('sha256').update('Visitor ' + index).digest('hex');
    await store.sendVisitorMessage(key, { body: 'Question ' + index, visitorName: 'Visitor ' + index });
  }
  const first = await (await staff('/conversations')).json();
  assert.equal(first.conversations.length, 100); assert.equal(first.hasMore, true); assert.equal(first.nextOffset, 100);
  const next = await (await staff('/conversations?offset=' + first.nextOffset)).json();
  assert.equal(next.conversations.length, 4); assert.equal(next.hasMore, false);
  assert.equal(new Set([...first.conversations, ...next.conversations].map((conversation) => conversation.id)).size, 104);
  assert.equal((await staff('/conversations?offset=-1')).status, 422);
});
