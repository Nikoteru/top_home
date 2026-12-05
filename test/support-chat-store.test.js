const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { createFileSupportChatStore, createPostgresSupportChatStore, withFileChatWrite } = require('../src/data/supportChatStore');

const key = 'a'.repeat(64); const otherKey = 'b'.repeat(64);
const actor = { id: 'manager', role: 'manager', username: 'Анна' };
function fileFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'support-chat-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'support-chat-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return { directory, store: createFileSupportChatStore(directory) };
}
function postgresFixture({ ready = true, nameColumn = ready } = {}) {
  const db = { state: { ready, nameColumn, conversations: [], messages: [], nextSequence: 1 }, queries: [], fail: false };
  db.query = async (sql, params = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim(); db.queries.push({ query, params: structuredClone(params) });
    if (query.startsWith('SET ') || query.startsWith('SELECT pg_advisory_xact_lock(')) return { rows: [] };
    if (query.startsWith('SELECT to_regclass(')) return { rows: [{ ready: db.state.ready && (!query.includes('information_schema.columns') || db.state.nameColumn) }] };
    if (query.startsWith('-- Dedicated additive schema:')) { db.state.ready = true; db.state.nameColumn = true; return { rows: [] }; }
    if (query.startsWith('SELECT (SELECT COUNT(*) FROM support_chat_conversations)')) return { rows: [{ conversations: String(db.state.conversations.length), messages: String(db.state.messages.length) }] };
    if (query.startsWith('SELECT c.*,')) {
      let conversations = db.state.conversations;
      if (query.includes('WHERE c.visitor_key = $1')) conversations = conversations.filter((c) => c.visitor_key === params[0]);
      else if (query.includes('WHERE c.id = $1')) conversations = conversations.filter((c) => c.id === params[0]);
      return { rows: conversations.map((c) => {
        const messages = db.state.messages.filter((m) => m.conversation_id === c.id);
        return { ...structuredClone(c), last_message: structuredClone(messages.at(-1) || null),
          staff_unread_count: String(messages.filter((m) => m.sender_type === 'visitor' && m.sequence > c.staff_read_sequence).length),
          visitor_unread_count: String(messages.filter((m) => m.sender_type === 'staff' && m.sequence > c.visitor_read_sequence).length) };
      }) };
    }
    if (query.startsWith('SELECT * FROM support_chat_conversations WHERE visitor_key =')) return { rows: structuredClone(db.state.conversations.filter((c) => c.visitor_key === params[0])) };
    if (query.startsWith('SELECT * FROM support_chat_conversations WHERE id =') || query.startsWith('SELECT id FROM support_chat_conversations WHERE id =')) return { rows: structuredClone(db.state.conversations.filter((c) => c.id === params[0])) };
    if (query.startsWith('INSERT INTO support_chat_conversations ')) {
      if (db.fail) throw new Error('injected write failure');
      const now = new Date().toISOString(); const [id, visitor_key, visitor_name, visitor_contact, visitor_name_provided] = params;
      const row = { id, visitor_key, visitor_name, visitor_contact, visitor_name_provided, created_at: now, updated_at: now, last_message_at: null, visitor_read_sequence: 0, staff_read_sequence: 0, status: 'open' };
      db.state.conversations.push(row); return { rows: [structuredClone(row)] };
    }
    if (query.startsWith('INSERT INTO support_chat_messages ')) {
      if (db.fail) throw new Error('injected write failure');
      const [id, conversation_id, body, sender_type, sender_id, sender_name, client_message_id] = params;
      const row = { id, conversation_id, body, sender_type, sender_id, sender_name, client_message_id, sequence: db.state.nextSequence++, created_at: new Date().toISOString() };
      db.state.messages.push(row); return { rows: [structuredClone(row)] };
    }
    if (query.startsWith('SELECT * FROM support_chat_messages WHERE conversation_id =')) {
      let rows = db.state.messages.filter((m) => m.conversation_id === params[0]);
      if (query.includes('AND sender_type = $2')) rows = rows.filter((m) => m.sender_type === params[1] && m.sender_id === params[2] && m.client_message_id === params[3]);
      else {
        if (query.includes('AND sequence > $2')) rows = rows.filter((m) => m.sequence > params[1]);
        if (query.includes('AND sequence < $2')) rows = rows.filter((m) => m.sequence < params[1]);
        rows = [...rows].sort((a, b) => query.includes('ORDER BY sequence ASC') ? a.sequence - b.sequence : b.sequence - a.sequence).slice(0, params.at(-1));
      }
      return { rows: structuredClone(rows) };
    }
    if (query.startsWith('UPDATE support_chat_conversations SET ')) {
      if (db.fail) throw new Error('injected write failure');
      const row = db.state.conversations.find((c) => c.id === params[0]); if (!row) return { rows: [] };
      if (query.includes('SET visitor_name =')) Object.assign(row, { visitor_name: params[1], visitor_contact: params[2], updated_at: params[3], last_message_at: params[3], status: 'open', visitor_name_provided: params[4] });
      else if (query.includes('SET status =')) Object.assign(row, { status: params[1], updated_at: new Date().toISOString() });
      else {
        const column = query.includes('SET visitor_read_sequence') ? 'visitor_read_sequence' : 'staff_read_sequence';
        row[column] = Math.max(row[column], ...db.state.messages.filter((m) => m.conversation_id === row.id && m.sequence <= params[1]).map((m) => m.sequence));
      }
      return { rows: [{ id: row.id }] };
    }
    throw new Error(`Unsupported support chat SQL: ${query}`);
  };
  db.transaction = async (work) => { const before = structuredClone(db.state); try { return await work(db); } catch (error) { db.state = before; throw error; } };
  return { db, store: createPostgresSupportChatStore(db) };
}

for (const backend of ['json', 'postgres']) {
  const fixture = (t) => backend === 'json' ? fileFixture(t) : postgresFixture();
  test(`${backend}: conversations are separate, persistent and use only trusted sender/time snapshots`, async (t) => {
    const { store, directory } = fixture(t);
    assert.equal(await store.getVisitorConversation(key), null);
    const first = await store.sendVisitorMessage(key, { body: '  Нужен дом\r\nВторой абзац ', visitorName: ' Иван ', visitorContact: 'mail@example.test',
      senderType: 'staff', senderName: 'forged', createdAt: '1900-01-01', sequence: 999 });
    const separate = await store.sendVisitorMessage(otherKey, { body: 'Другой диалог' });
    assert.notEqual(first.conversation.id, separate.conversation.id);
    assert.equal(first.message.body, 'Нужен дом\nВторой абзац'); assert.equal(first.message.senderType, 'visitor');
    assert.equal(first.message.senderId, first.conversation.id); assert.equal(first.message.senderName, 'Иван');
    assert.equal(first.conversation.visitorNameProvided, true);
    assert.notEqual(first.message.createdAt, '1900-01-01'); assert.ok(first.message.createdAt.endsWith('Z'));
    assert.equal(first.message.sequence, 1); assert.equal(separate.message.sequence, 2);
    assert.equal(separate.conversation.visitorName, `Посетитель ${separate.conversation.id.slice(0, 6)}`);
    assert.equal(separate.conversation.visitorNameProvided, false);
    const reply = await store.sendStaffMessage(first.conversation.id, { body: 'Здравствуйте!', senderName: 'forged' }, { actor });
    assert.equal(reply.message.senderName, 'Анна'); assert.equal(reply.message.senderId, 'manager');
    await store.sendVisitorMessage(key, { body: 'Спасибо', visitorName: 'Пётр' });
    const messages = (await store.listMessages(first.conversation.id)).messages;
    assert.deepEqual(messages.map((m) => m.senderName), ['Иван', 'Анна', 'Пётр']);
    assert.equal((await store.getVisitorConversation(key)).visitorName, 'Пётр');
    assert.equal((await store.getVisitorConversation(key)).visitorContact, 'mail@example.test');
    assert.equal((await store.listMessages(separate.conversation.id)).messages.length, 1);
    const loaded = directory ? createFileSupportChatStore(directory) : store;
    assert.equal((await loaded.getVisitorConversation(key)).id, first.conversation.id);
    assert.equal((await loaded.listMessages(first.conversation.id)).messages.length, 3);
  });

  test(`${backend}: idempotent retry is scoped to the sender and never updates original snapshots`, async (t) => {
    const { store } = fixture(t); const clientMessageId = randomUUID();
    const first = await store.sendVisitorMessage(key, { body: 'Первое', visitorName: 'Иван', clientMessageId });
    const retried = await store.sendVisitorMessage(key, { body: 'Другой текст', visitorName: 'Изменён', clientMessageId });
    assert.deepEqual(retried, first);
    const staff = await store.sendStaffMessage(first.conversation.id, { body: 'Ответ', clientMessageId }, { actor });
    assert.notEqual(staff.message.id, first.message.id);
    const staffRetry = await store.sendStaffMessage(first.conversation.id, { body: 'Дубликат', clientMessageId }, { actor: { ...actor, username: 'Другое имя' } });
    assert.deepEqual(staffRetry.message, staff.message);
    const otherStaff = await store.sendStaffMessage(first.conversation.id, { body: 'Другой сотрудник', clientMessageId }, { actor: { id: 'admin', role: 'admin', username: 'Мария' } });
    assert.notEqual(otherStaff.message.id, staff.message.id);
    assert.equal((await store.listMessages(first.conversation.id)).messages.length, 3);
  });

  test(`${backend}: supplied-name state persists independently of the generated label and sender snapshots`, async (t) => {
    const { store, directory, db } = fixture(t);
    const first = await store.sendVisitorMessage(key, { body: 'Без имени', visitorNameProvided: true });
    const id = first.conversation.id; const generatedName = `Посетитель ${id.slice(0, 6)}`;
    assert.equal(first.conversation.visitorNameProvided, false);
    assert.equal((await store.sendVisitorMessage(key, { body: 'Снова без имени' })).conversation.visitorNameProvided, false);

    const named = await store.sendVisitorMessage(key, { body: 'Имя совпадает с подписью', visitorName: generatedName, visitorNameProvided: false });
    assert.equal(named.conversation.visitorName, generatedName); assert.equal(named.conversation.visitorNameProvided, true);
    assert.equal((await store.sendVisitorMessage(key, { body: 'Имя сохранено', visitorContact: 'mail@example.test' })).conversation.visitorNameProvided, true);
    const reply = await store.sendStaffMessage(id, { body: 'Ответ', visitorName: '' }, { actor });
    assert.equal(reply.conversation.visitorNameProvided, true);
    const reloaded = directory ? createFileSupportChatStore(directory) : store;
    assert.equal((await reloaded.getVisitorConversation(key)).visitorNameProvided, true);
    const persisted = directory ? JSON.parse(fs.readFileSync(path.join(directory, 'support-chat.json'), 'utf8')).conversations[0] : db.state.conversations[0];
    assert.equal(directory ? persisted.visitorNameProvided : persisted.visitor_name_provided, true);

    const cleared = await store.sendVisitorMessage(key, { body: 'Имя удалено', visitorName: '   ' });
    assert.equal(cleared.conversation.visitorName, generatedName); assert.equal(cleared.conversation.visitorNameProvided, false);
    assert.equal(cleared.conversation.createdAt, first.conversation.createdAt);
    assert.equal((await store.sendVisitorMessage(key, { body: 'После очистки' })).conversation.visitorNameProvided, false);
    assert.deepEqual((await store.listMessages(id)).messages.slice(0, 3).map((message) => message.senderName), [generatedName, generatedName, generatedName]);
    assert.equal((await store.getConversation(id)).visitorNameProvided, false);
    assert.equal((await store.listConversations())[0].visitorNameProvided, false);
  });

  test(`${backend}: duplicate sends preserve the current name requirement without applying a retried profile`, async (t) => {
    const { store } = fixture(t); const anonymousId = randomUUID(); const namedId = randomUUID();
    const anonymous = await store.sendVisitorMessage(key, { body: 'Старое сообщение', clientMessageId: anonymousId });
    assert.deepEqual(await store.sendVisitorMessage(key, { body: 'Повтор', visitorName: 'Иван', clientMessageId: anonymousId }), anonymous);
    const named = await store.sendVisitorMessage(key, { body: 'Новое сообщение', visitorName: 'Иван', clientMessageId: namedId });
    assert.deepEqual(await store.sendVisitorMessage(key, { body: 'Повтор', visitorName: '', clientMessageId: namedId }), named);
    const olderRetry = await store.sendVisitorMessage(key, { body: 'Повтор старого', visitorName: '', clientMessageId: anonymousId });
    assert.deepEqual(olderRetry.message, anonymous.message);
    assert.equal(olderRetry.conversation.visitorName, 'Иван'); assert.equal(olderRetry.conversation.visitorNameProvided, true);
    assert.equal((await store.listMessages(named.conversation.id)).messages.length, 2);
  });

  test(`${backend}: read cursors are bounded to their conversation, monotonic and count opposite-side unread messages`, async (t) => {
    const { store } = fixture(t);
    const first = await store.sendVisitorMessage(key, { body: 'Вопрос' });
    await store.sendStaffMessage(first.conversation.id, { body: 'Ответ' }, { actor });
    const other = await store.sendVisitorMessage(otherKey, { body: 'Вопрос другого посетителя' });
    let conversation = await store.getConversation(first.conversation.id);
    assert.equal(conversation.staffUnreadCount, 1); assert.equal(conversation.visitorUnreadCount, 1);
    conversation = await store.markVisitorRead(first.conversation.id, other.message.sequence);
    assert.equal(conversation.visitorReadSequence, 2); assert.equal(conversation.visitorUnreadCount, 0);
    await store.markVisitorRead(first.conversation.id, 0);
    assert.equal((await store.getConversation(first.conversation.id)).visitorReadSequence, 2);
    await store.markStaffRead(first.conversation.id, Number.MAX_SAFE_INTEGER);
    assert.equal((await store.getConversation(first.conversation.id)).staffUnreadCount, 0);
    assert.equal((await store.getConversation(other.conversation.id)).staffReadSequence, 0);
    assert.equal((await store.getConversation(other.conversation.id)).staffUnreadCount, 1);
    await store.sendVisitorMessage(key, { body: 'Новый вопрос' });
    assert.equal((await store.getConversation(first.conversation.id)).staffUnreadCount, 1);
  });

  test(`${backend}: message pages keep ascending order without gaps or duplicate page boundaries`, async (t) => {
    const { store } = fixture(t); let id;
    for (let i = 0; i < 7; i += 1) id = (await store.sendVisitorMessage(key, { body: `Сообщение ${i}` })).conversation.id;
    const latest = await store.listMessages(id, { limit: 3 });
    assert.deepEqual(latest.messages.map((m) => m.sequence), [5, 6, 7]); assert.equal(latest.hasMore, true);
    const older = await store.listMessages(id, { before: latest.before, limit: 3 });
    assert.deepEqual(older.messages.map((m) => m.sequence), [2, 3, 4]); assert.equal(older.hasMore, true);
    const oldest = await store.listMessages(id, { before: older.before, limit: 3 });
    assert.deepEqual(oldest.messages.map((m) => m.sequence), [1]); assert.equal(oldest.hasMore, false);
    const newer = await store.listMessages(id, { after: 1, limit: 3 });
    assert.deepEqual(newer.messages.map((m) => m.sequence), [2, 3, 4]); assert.equal(newer.hasMore, true);
    assert.deepEqual((await store.listMessages(id, { after: 7 })).messages, []);
  });

  test(`${backend}: mutations validate before writing, unknown dialogues fail safely and a new send reopens a closed dialogue`, async (t) => {
    const { store } = fixture(t); const id = randomUUID();
    assert.equal((await store.sendVisitorMessage('raw-cookie', { body: 'test' })).status, 422);
    assert.equal((await store.sendVisitorMessage(key, { body: ' ' })).status, 422);
    assert.equal((await store.sendStaffMessage(id, { body: 'test' }, { actor })).status, 404);
    assert.equal((await store.sendStaffMessage(id, { body: 'test' })).status, 422);
    assert.equal((await store.markStaffRead(id, 12)).status, 404);
    assert.equal((await store.getChatSchemaStatus()).counts.messages, 0);
    const first = await store.sendVisitorMessage(key, { body: 'Привет' });
    assert.equal((await store.setConversationStatus(first.conversation.id, 'closed')).status, 'closed');
    assert.equal((await store.sendVisitorMessage(key, { body: 'Ещё вопрос' })).conversation.status, 'open');
    assert.equal((await store.setConversationStatus(first.conversation.id, 'invalid')).status, 422);
  });
}

test('file reads and schema previews create nothing; lease prevents overlapping writers and atomic failure preserves data', async (t) => {
  const { directory, store } = fileFixture(t);
  await store.getChatSchemaStatus(); await store.ensureChatSchema(); await store.getVisitorConversation(key); await store.listConversations();
  assert.deepEqual(fs.readdirSync(directory), []);
  const first = await store.sendVisitorMessage(key, { body: 'Сохранённое сообщение' });
  const target = path.join(directory, 'support-chat.json'); const original = fs.readFileSync(target, 'utf8');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const lease = path.join(directory, 'support-chat-write.lock');
  fs.writeFileSync(lease, JSON.stringify({ pid: process.pid, token: randomUUID() }));
  assert.equal((await store.sendVisitorMessage(key, { body: 'Конкурирующее' })).status, 409);
  assert.equal(fs.readFileSync(target, 'utf8'), original); fs.unlinkSync(lease);
  const rename = fs.renameSync; const mocked = t.mock.method(fs, 'renameSync', (from, to) => { if (to === target) throw new Error('injected atomic rename failure'); return rename(from, to); });
  assert.throws(() => store.sendVisitorMessage(key, { body: 'Не сохранится' }), /atomic rename failure/u); mocked.mock.restore();
  assert.equal(fs.readFileSync(target, 'utf8'), original); assert.equal(fs.existsSync(lease), false);
  assert.deepEqual(fs.readdirSync(directory), ['support-chat.json']);
  assert.equal(withFileChatWrite(directory, () => 'released'), 'released');
  assert.equal((await store.listMessages(first.conversation.id)).messages.length, 1);
});

test('legacy file conversations derive supplied-name state and retain timestamps and historical names', async (t) => {
  const { directory, store } = fileFixture(t); const namedId = randomUUID(); const anonymousId = randomUUID();
  const createdAt = '2024-01-02T03:04:05.000Z'; const generatedName = `Посетитель ${anonymousId.slice(0, 6)}`;
  const conversation = (id, visitorKey, visitorName) => ({ id, visitorKey, visitorName, visitorContact: '', createdAt,
    updatedAt: createdAt, lastMessageAt: createdAt, visitorReadSequence: 0, staffReadSequence: 0, status: 'open' });
  const message = (id, sequence, senderName) => ({ id: randomUUID(), conversationId: id, sequence, body: 'Сохранённое сообщение',
    senderType: 'visitor', senderId: id, senderName, createdAt });
  const ledger = { version: 1, nextSequence: 3,
    conversations: [conversation(namedId, key, 'Иван'), conversation(anonymousId, otherKey, generatedName)],
    messages: [message(namedId, 1, 'Предыдущее имя'), message(anonymousId, 2, generatedName)] };
  const target = path.join(directory, 'support-chat.json'); fs.writeFileSync(target, JSON.stringify(ledger));
  const before = fs.readFileSync(target, 'utf8');
  assert.equal((await store.getVisitorConversation(key)).visitorNameProvided, true);
  assert.equal((await store.getConversation(anonymousId)).visitorNameProvided, false);
  assert.deepEqual((await store.listConversations()).map((entry) => [entry.id, entry.visitorNameProvided]).sort(), [[namedId, true], [anonymousId, false]].sort());
  assert.equal(fs.readFileSync(target, 'utf8'), before);

  const named = await store.sendVisitorMessage(key, { body: 'Существующее имя' });
  assert.equal(named.conversation.visitorName, 'Иван'); assert.equal(named.conversation.visitorNameProvided, true);
  const identified = await store.sendVisitorMessage(otherKey, { body: 'Теперь с именем', visitorName: 'Мария' });
  assert.equal(identified.conversation.visitorNameProvided, true);
  for (const id of [namedId, anonymousId]) assert.equal((await store.getConversation(id)).createdAt, createdAt);
  assert.deepEqual((await store.listMessages(namedId)).messages[0], ledger.messages[0]);
  assert.deepEqual((await store.listMessages(anonymousId)).messages[0], ledger.messages[1]);
  const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(saved.conversations.find((entry) => entry.id === anonymousId).visitorNameProvided, true);
});

test('file inbox filters metadata and last text and reports unread counts', async (t) => {
  const { store } = fileFixture(t);
  const first = await store.sendVisitorMessage(key, { body: 'Кирпичный дом', visitorName: 'Иван', visitorContact: 'mail@example.test' });
  await store.sendVisitorMessage(otherKey, { body: 'Деревянный дом', visitorName: 'Мария' });
  assert.equal((await store.listConversations({ q: 'ИВАН' }))[0].id, first.conversation.id);
  assert.equal((await store.listConversations({ q: 'example.test' }))[0].id, first.conversation.id);
  assert.equal((await store.listConversations({ q: 'КИРПИЧ' }))[0].lastMessage.body, 'Кирпичный дом');
  assert.equal((await store.listConversations({ q: 'no matches' })).length, 0);
  await store.setConversationStatus(first.conversation.id, 'closed');
  assert.equal((await store.listConversations({ status: 'closed' })).length, 1);
  assert.equal((await store.listConversations({ status: 'open', limit: 1 })).length, 1);
});

test('Postgres reads remain empty before explicit schema migration, and writes return a clear 422', async () => {
  const { store, db } = postgresFixture({ ready: false }); const id = randomUUID();
  assert.equal(await store.getVisitorConversation(key), null); assert.equal(await store.getConversation(id), null);
  assert.deepEqual(await store.listConversations(), []); assert.deepEqual((await store.listMessages(id)).messages, []);
  assert.equal((await store.getChatSchemaStatus()).ready, false);
  assert.equal((await store.sendVisitorMessage(key, { body: 'test' })).status, 422);
  assert.equal(db.queries.some(({ query }) => /^(?:CREATE|ALTER|INSERT|UPDATE|DELETE)/u.test(query)), false);
  await store.ensureChatSchema(); assert.equal((await store.getChatSchemaStatus()).ready, true);
  assert.equal((await store.sendVisitorMessage(key, { body: 'Схема готова' })).message.sequence, 1);
});

test('Postgres requires the supplied-name schema upgrade before writes', async () => {
  const { store, db } = postgresFixture({ ready: true, nameColumn: false });
  assert.equal((await store.getChatSchemaStatus()).ready, false);
  assert.equal((await store.sendVisitorMessage(key, { body: 'Ожидает миграции', visitorName: 'Иван' })).status, 422);
  assert.equal(db.state.conversations.length, 0); assert.equal(db.state.messages.length, 0);
  assert.ok(db.queries.some(({ query }) => query.includes("column_name = 'visitor_name_provided'")));
  await store.ensureChatSchema();
  assert.equal((await store.sendVisitorMessage(key, { body: 'После миграции', visitorName: 'Иван' })).conversation.visitorNameProvided, true);
  const schema = fs.readFileSync(path.join(__dirname, '../src/data/support-chat-schema.sql'), 'utf8');
  assert.match(schema, /ADD COLUMN IF NOT EXISTS visitor_name_provided boolean NOT NULL DEFAULT false/u);
  assert.match(schema, /UPDATE support_chat_conversations SET visitor_name_provided = true\s+WHERE visitor_name_provided = false AND visitor_name <> 'Посетитель ' \|\| left\(id::text, 6\)/u);
  assert.doesNotMatch(schema, /UPDATE\s+support_chat_messages/iu);
});

test('Postgres transaction failure rolls back conversation creation; per-dialogue locks and scoped uniqueness are present', async () => {
  const { store, db } = postgresFixture(); const query = db.query;
  db.query = async (sql, params) => { if (sql.startsWith('INSERT INTO support_chat_messages')) throw new Error('injected message failure'); return query(sql, params); };
  await assert.rejects(store.sendVisitorMessage(key, { body: 'Не сохранится' }), /message failure/u);
  assert.equal(db.state.conversations.length, 0); assert.equal(db.state.messages.length, 0);
  db.query = query;
  const first = await store.sendVisitorMessage(key, { body: 'Вопрос' });
  await store.sendStaffMessage(first.conversation.id, { body: 'Ответ' }, { actor }); await store.markVisitorRead(first.conversation.id, 2);
  assert.ok(db.queries.some(({ query }) => query.includes('pg_advisory_xact_lock(617234, hashtext($1))')));
  assert.ok(db.queries.some(({ query }) => query.includes('WHERE id = $1 FOR UPDATE')));
  const schema = fs.readFileSync(path.join(__dirname, '../src/data/support-chat-schema.sql'), 'utf8');
  assert.match(schema, /UNIQUE \(conversation_id, sender_type, sender_id, client_message_id\)/u);
  assert.match(schema, /REFERENCES support_chat_conversations\(id\) ON DELETE RESTRICT/u);
  assert.doesNotMatch(schema, /\b(?:DROP|TRUNCATE|DELETE|UPDATE|INSERT)\s+(?:TABLE|FROM|INTO|admin_accounts|site_content)/iu);
});

test('migration CLI defaults to read-only dry-run and rejects ambiguous options', () => {
  const script = path.join(__dirname, '../scripts/migrate-support-chat.js');
  const env = { ...process.env, DATA_STORE: 'json', DATABASE_URL: '' };
  const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout.trim()).mode, 'dry-run');
  const invalid = spawnSync(process.execPath, [script, '--apply', '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
});
