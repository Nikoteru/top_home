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
    body: JSON.stringify({ body, clientMessageId: crypto.randomUUID(), csrfToken: visitor.payload.csrfToken, ...extra }) });
  const staff = (url, role = 'manager', options = {}) => request('/admin/support-chat' + url, { ...options, headers: { 'x-role': role, ...options.headers } });
  return { directory, store, request, bootstrap, send, staff, origin };
}

test('anonymous chat isolates visitors by HttpOnly identity and never trusts client author, time or conversation ID', async (t) => {
  const { directory, store, bootstrap, send, request } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  assert.notEqual(a.cookie, b.cookie);
  assert.equal(a.payload.conversation, null); assert.equal(b.payload.conversation, null);
  assert.equal(fs.existsSync(path.join(directory, 'support-chat.json')), false, 'Opening chat should not create empty database dialogues');
  let response = await send(a, 'A private message', { name: 'Alice', senderType: 'staff', senderId: 'superadmin', senderName: 'Forged', createdAt: '2000-01-01', conversationId: crypto.randomUUID() });
  assert.equal(response.status, 201);
  const first = await response.json();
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

test('public writes require a matching CSRF proof and same origin; retries create only one message', async (t) => {
  const { bootstrap, send, request, store } = await fixture(t);
  const a = await bootstrap(); const b = await bootstrap();
  for (const token of ['', b.payload.csrfToken, 'я'.repeat(43)]) {
    assert.equal((await send(a, 'Blocked', { csrfToken: token })).status, 403);
  }
  assert.equal((await request('/api/support-chat/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'No cookie', csrfToken: a.payload.csrfToken }) })).status, 403);
  assert.equal((await request('/api/support-chat/messages', { method: 'POST', headers: { Cookie: a.cookie, Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Cross origin', csrfToken: a.payload.csrfToken }) })).status, 403);
  assert.deepEqual(await store.listConversations(), []);
  for (const body of ['', ' ', {}, ['message'], 'x'.repeat(4001)]) assert.equal((await send(a, body)).status, 422);
  const clientMessageId = crypto.randomUUID();
  const first = await (await send(a, 'One logical message', { clientMessageId })).json();
  const retry = await (await send(a, 'One logical message', { clientMessageId })).json();
  assert.equal(first.message.id, retry.message.id);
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
