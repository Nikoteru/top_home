const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const database = require('./database');
const { SupportChatValidationError, normalizeChatMessage, normalizeChatActor, normalizeVisitorKey, normalizeChatId,
  normalizeSequence, normalizeMessagePage, normalizeConversationFilters, hasNamedChatVisitor } = require('../utils/supportChat');

const empty = () => ({ version: 1, nextSequence: 1, conversations: [], messages: [] });
const failure = (status, error) => ({ status, error });
const busy = () => failure(409, 'Чат сейчас обновляется. Повторите отправку.');
const missing = () => failure(404, 'Диалог не найден.');
const notReady = () => failure(422, 'Сначала выполните миграцию чата поддержки.');
const visitorLabel = (id) => `Посетитель ${id.slice(0, 6)}`;
const safeNumber = (value) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('Недопустимый номер сообщения в хранилище чата.');
  return number;
};
function mutation(work) {
  try {
    const result = work();
    return result && typeof result.then === 'function' ? result.catch((error) => {
      if (error instanceof SupportChatValidationError) return failure(422, error.message); throw error;
    }) : result;
  } catch (error) { if (error instanceof SupportChatValidationError) return failure(422, error.message); throw error; }
}
function readLedger(directory) {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(directory, 'support-chat.json'), 'utf8'));
    if (ledger.version !== 1 || !Array.isArray(ledger.conversations) || !Array.isArray(ledger.messages)
      || !Number.isSafeInteger(ledger.nextSequence) || ledger.nextSequence < 1) throw new Error('Повреждено хранилище чата.');
    return ledger;
  } catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
}
function writeLedger(directory, ledger) {
  const target = path.join(directory, 'support-chat.json'); const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(ledger)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
  } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function acquireLease(directory) {
  const file = path.join(directory, 'support-chat-write.lock'); const token = randomUUID();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      let owner; try { owner = JSON.parse(raw); } catch { /* An incomplete abandoned lease can be reclaimed after five minutes. */ }
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        try { process.kill(owner.pid, 0); return null; } catch (error) { if (error.code !== 'ESRCH') return null; }
      } else {
        try { if (Date.now() - fs.statSync(file).mtimeMs < 300000) return null; } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      }
      try { if (fs.readFileSync(file, 'utf8') === raw) fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return null;
}
function withFileChatWrite(directory, work) {
  const release = acquireLease(directory); if (!release) return busy();
  try { const result = work(); if (result && typeof result.then === 'function') return result.finally(release); release(); return result; }
  catch (error) { release(); throw error; }
}
function conversationView(conversation, messages) {
  if (!conversation) return null;
  const ownMessages = messages.filter((message) => message.conversationId === conversation.id);
  const lastMessage = ownMessages.reduce((last, message) => !last || message.sequence > last.sequence ? message : last, null);
  const staffUnreadCount = ownMessages.filter((message) => message.senderType === 'visitor' && message.sequence > conversation.staffReadSequence).length;
  const visitorUnreadCount = ownMessages.filter((message) => message.senderType === 'staff' && message.sequence > conversation.visitorReadSequence).length;
  return structuredClone({ ...conversation, visitorNameProvided: hasNamedChatVisitor(conversation), lastMessage,
    latestSequence: lastMessage?.sequence || 0, staffUnreadCount, visitorUnreadCount, unreadCount: staffUnreadCount });
}
function messagePage(messages, { after, before, limit }) {
  const candidates = messages.filter((message) => (!after || message.sequence > after) && (!before || message.sequence < before)).sort((a, b) => a.sequence - b.sequence);
  const selected = after ? candidates.slice(0, limit) : candidates.slice(-limit);
  return { messages: structuredClone(selected), hasMore: candidates.length > limit, before: selected[0]?.sequence || 0, after: selected.at(-1)?.sequence || 0 };
}
function createFileSupportChatStore(directory) {
  const view = (ledger, conversation) => conversationView(conversation, ledger.messages);
  function send(visitorKey, conversationId, values, context) {
    return mutation(() => {
      const input = normalizeChatMessage(values); const actor = context ? normalizeChatActor(context.actor) : null;
      if (actor) conversationId = normalizeChatId(conversationId); else visitorKey = normalizeVisitorKey(visitorKey);
      return withFileChatWrite(directory, () => {
        const ledger = readLedger(directory);
        let conversation = actor ? ledger.conversations.find((entry) => entry.id === conversationId) : ledger.conversations.find((entry) => entry.visitorKey === visitorKey);
        if (actor && !conversation) return missing();
        const senderType = actor ? 'staff' : 'visitor'; const senderId = actor?.id || conversation?.id;
        const duplicate = input.clientMessageId && conversation && ledger.messages.find((message) => message.conversationId === conversation.id
          && message.senderType === senderType && message.senderId === senderId && message.clientMessageId === input.clientMessageId);
        if (duplicate) return { conversation: view(ledger, conversation), message: structuredClone(duplicate) };
        if (!Number.isSafeInteger(ledger.nextSequence + 1)) return failure(422, 'Достигнут предел сообщений чата.');
        const time = new Date().toISOString();
        if (!conversation) {
          const id = randomUUID();
          conversation = { id, visitorKey, visitorName: input.visitorName || visitorLabel(id), visitorNameProvided: Boolean(input.visitorName), visitorContact: input.visitorContact || '',
            createdAt: time, updatedAt: time, lastMessageAt: time, visitorReadSequence: 0, staffReadSequence: 0, status: 'open' };
          ledger.conversations.push(conversation);
        }
        if (!actor) {
          if (input.visitorName !== undefined) {
            conversation.visitorName = input.visitorName || visitorLabel(conversation.id);
            conversation.visitorNameProvided = Boolean(input.visitorName);
          }
          if (input.visitorContact !== undefined) conversation.visitorContact = input.visitorContact;
        }
        const message = { id: randomUUID(), conversationId: conversation.id, sequence: ledger.nextSequence++, body: input.body,
          senderType, senderId: actor?.id || conversation.id, senderName: actor?.username || conversation.visitorName, createdAt: time,
          ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}) };
        ledger.messages.push(message); conversation.updatedAt = time; conversation.lastMessageAt = time; conversation.status = 'open';
        writeLedger(directory, ledger); return { conversation: view(ledger, conversation), message: structuredClone(message) };
      });
    });
  }
  function markRead(conversationId, throughSequence, field) {
    return mutation(() => {
      const id = normalizeChatId(conversationId); const sequence = normalizeSequence(throughSequence);
      return withFileChatWrite(directory, () => {
        const ledger = readLedger(directory); const conversation = ledger.conversations.find((entry) => entry.id === id); if (!conversation) return missing();
        const bounded = ledger.messages.reduce((max, message) => message.conversationId === id && message.sequence <= sequence ? Math.max(max, message.sequence) : max, 0);
        if (bounded > conversation[field]) { conversation[field] = bounded; writeLedger(directory, ledger); }
        return view(ledger, conversation);
      });
    });
  }
  return {
    getVisitorConversation(visitorKey) { normalizeVisitorKey(visitorKey); const ledger = readLedger(directory); return view(ledger, ledger.conversations.find((entry) => entry.visitorKey === visitorKey)); },
    getConversation(conversationId) { const id = normalizeChatId(conversationId); const ledger = readLedger(directory); return view(ledger, ledger.conversations.find((entry) => entry.id === id)); },
    sendVisitorMessage: (visitorKey, values) => send(visitorKey, null, values),
    sendStaffMessage: (id, values, context) => send(null, id, values, context || {}),
    listMessages(conversationId, options) { const id = normalizeChatId(conversationId); const page = normalizeMessagePage(options); return messagePage(readLedger(directory).messages.filter((message) => message.conversationId === id), page); },
    listConversations(options) {
      const { status, q, limit, offset } = normalizeConversationFilters(options); const ledger = readLedger(directory); const query = q.toLocaleLowerCase('ru-RU');
      return ledger.conversations.map((conversation) => view(ledger, conversation)).filter((conversation) => (!status || conversation.status === status)
        && (!query || `${conversation.visitorName}\n${conversation.visitorContact}\n${conversation.lastMessage?.body || ''}`.toLocaleLowerCase('ru-RU').includes(query)))
        .sort((a, b) => (b.lastMessageAt || b.createdAt).localeCompare(a.lastMessageAt || a.createdAt) || a.id.localeCompare(b.id)).slice(offset, offset + limit);
    },
    markVisitorRead: (id, sequence) => markRead(id, sequence, 'visitorReadSequence'),
    markStaffRead: (id, sequence) => markRead(id, sequence, 'staffReadSequence'),
    setConversationStatus(id, status) {
      return mutation(() => {
        id = normalizeChatId(id); if (!['open', 'closed'].includes(status)) throw new SupportChatValidationError('Некорректный статус диалога.');
        return withFileChatWrite(directory, () => { const ledger = readLedger(directory); const conversation = ledger.conversations.find((entry) => entry.id === id); if (!conversation) return missing();
          conversation.status = status; conversation.updatedAt = new Date().toISOString(); writeLedger(directory, ledger); return view(ledger, conversation); });
      });
    },
    ensureChatSchema: async () => ({ ready: true }),
    getChatSchemaStatus: async () => { const ledger = readLedger(directory); return { ready: true, counts: { conversations: ledger.conversations.length, messages: ledger.messages.length } }; }
  };
}

// Every visitor-facing identifier is a digest; the raw bearer cookie is owned by the HTTP layer.
function messageFromRow(row) {
  return row ? { id: row.id, conversationId: row.conversation_id, sequence: safeNumber(row.sequence), body: row.body,
    senderType: row.sender_type, senderId: row.sender_id, senderName: row.sender_name,
    createdAt: new Date(row.created_at).toISOString(), ...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}) } : null;
}
function conversationFromRow(row) {
  if (!row) return null;
  const lastMessage = row.last_message ? messageFromRow(row.last_message) : null;
  const staffUnreadCount = safeNumber(row.staff_unread_count || 0); const visitorUnreadCount = safeNumber(row.visitor_unread_count || 0);
  return { id: row.id, visitorKey: row.visitor_key, visitorName: row.visitor_name,
    visitorNameProvided: hasNamedChatVisitor({ id: row.id, visitorName: row.visitor_name, visitorNameProvided: row.visitor_name_provided }), visitorContact: row.visitor_contact,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    lastMessageAt: row.last_message_at ? new Date(row.last_message_at).toISOString() : null,
    visitorReadSequence: safeNumber(row.visitor_read_sequence), staffReadSequence: safeNumber(row.staff_read_sequence), status: row.status,
    lastMessage, latestSequence: lastMessage?.sequence || 0, staffUnreadCount, visitorUnreadCount, unreadCount: staffUnreadCount };
}
const conversationSelect = `SELECT c.*, row_to_json(last_message) AS last_message,
  (SELECT COUNT(*) FROM support_chat_messages m WHERE m.conversation_id = c.id AND m.sender_type = 'visitor' AND m.sequence > c.staff_read_sequence) AS staff_unread_count,
  (SELECT COUNT(*) FROM support_chat_messages m WHERE m.conversation_id = c.id AND m.sender_type = 'staff' AND m.sequence > c.visitor_read_sequence) AS visitor_unread_count
  FROM support_chat_conversations c LEFT JOIN LATERAL
  (SELECT * FROM support_chat_messages m WHERE m.conversation_id = c.id ORDER BY m.sequence DESC LIMIT 1) last_message ON true`;
function createPostgresSupportChatStore(db) {
  const ready = async (client = db) => Boolean((await client.query(`SELECT to_regclass('top_home.support_chat_conversations') IS NOT NULL
    AND to_regclass('top_home.support_chat_messages') IS NOT NULL
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'top_home'
      AND table_name = 'support_chat_conversations' AND column_name = 'visitor_name_provided') AS ready`)).rows[0].ready);
  const get = async (client, id) => conversationFromRow((await client.query(`${conversationSelect} WHERE c.id = $1`, [id])).rows[0]);
  function mutate(work) {
    return mutation(async () => {
      try {
        return await db.transaction(async (client) => {
          await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '15s'");
          if (!await ready(client)) return notReady();
          return work(client);
        });
      } catch (error) {
        if (['55P03', '57014', '40001', '40P01'].includes(error.code)) return busy();
        if (error.code === '23503') return missing();
        if (['23514', '22003', '2200H'].includes(error.code)) return failure(422, 'Некорректная запись чата.');
        throw error;
      }
    });
  }
  function send(visitorKey, id, values, context) {
    return mutation(() => {
      const input = normalizeChatMessage(values); const actor = context ? normalizeChatActor(context.actor) : null;
      if (actor) id = normalizeChatId(id); else visitorKey = normalizeVisitorKey(visitorKey);
      return mutate(async (client) => {
        let row;
        if (!actor) {
          // Serializes first send and retries without locking any existing application tables.
          await client.query('SELECT pg_advisory_xact_lock(617234, hashtext($1))', [visitorKey]);
          row = (await client.query('SELECT * FROM support_chat_conversations WHERE visitor_key = $1 FOR UPDATE', [visitorKey])).rows[0];
          if (!row) {
            const id = randomUUID();
            row = (await client.query(`INSERT INTO support_chat_conversations (id, visitor_key, visitor_name, visitor_contact, visitor_name_provided)
              VALUES ($1, $2, $3, $4, $5) RETURNING *`, [id, visitorKey, input.visitorName || visitorLabel(id), input.visitorContact || '', Boolean(input.visitorName)])).rows[0];
          }
        } else row = (await client.query('SELECT * FROM support_chat_conversations WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!row) return missing();
        const senderType = actor ? 'staff' : 'visitor'; const senderId = actor?.id || row.id;
        if (input.clientMessageId) {
          const previous = (await client.query(`SELECT * FROM support_chat_messages WHERE conversation_id = $1
            AND sender_type = $2 AND sender_id = $3 AND client_message_id = $4`, [row.id, senderType, senderId, input.clientMessageId])).rows[0];
          if (previous) return { conversation: await get(client, row.id), message: messageFromRow(previous) };
        }
        const name = !actor && input.visitorName !== undefined ? input.visitorName || visitorLabel(row.id) : row.visitor_name;
        const nameProvided = !actor && input.visitorName !== undefined ? Boolean(input.visitorName)
          : hasNamedChatVisitor({ id: row.id, visitorName: row.visitor_name, visitorNameProvided: row.visitor_name_provided });
        const contact = !actor && input.visitorContact !== undefined ? input.visitorContact : row.visitor_contact;
        const saved = (await client.query(`INSERT INTO support_chat_messages
          (id, conversation_id, body, sender_type, sender_id, sender_name, client_message_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [randomUUID(), row.id, input.body, senderType, senderId, actor?.username || name, input.clientMessageId || null])).rows[0];
        await client.query(`UPDATE support_chat_conversations SET visitor_name = $2, visitor_contact = $3,
          updated_at = $4, last_message_at = $4, status = 'open', visitor_name_provided = $5 WHERE id = $1`, [row.id, name, contact, saved.created_at, nameProvided]);
        return { conversation: await get(client, row.id), message: messageFromRow(saved) };
      });
    });
  }
  function markRead(id, throughSequence, column) {
    return mutation(() => {
      id = normalizeChatId(id); const sequence = normalizeSequence(throughSequence);
      return mutate(async (client) => {
        const exists = await client.query('SELECT id FROM support_chat_conversations WHERE id = $1 FOR UPDATE', [id]); if (!exists.rows.length) return missing();
        await client.query(`UPDATE support_chat_conversations SET ${column} = GREATEST(${column},
          COALESCE((SELECT MAX(sequence) FROM support_chat_messages WHERE conversation_id = $1 AND sequence <= $2), 0)) WHERE id = $1`, [id, sequence]);
        return get(client, id);
      });
    });
  }
  return {
    async getVisitorConversation(visitorKey) { visitorKey = normalizeVisitorKey(visitorKey); if (!await ready()) return null; return conversationFromRow((await db.query(`${conversationSelect} WHERE c.visitor_key = $1`, [visitorKey])).rows[0]); },
    async getConversation(id) { id = normalizeChatId(id); return await ready() ? get(db, id) : null; },
    sendVisitorMessage: (visitorKey, values) => send(visitorKey, null, values),
    sendStaffMessage: (id, values, context) => send(null, id, values, context || {}),
    async listMessages(id, options) {
      id = normalizeChatId(id); const page = normalizeMessagePage(options); if (!await ready()) return messagePage([], page);
      const { after, before, limit } = page; const cursor = after || before;
      const rows = (await db.query(`SELECT * FROM support_chat_messages WHERE conversation_id = $1${cursor ? ` AND sequence ${after ? '>' : '<'} $2` : ''}
        ORDER BY sequence ${after ? 'ASC' : 'DESC'} LIMIT $${cursor ? 3 : 2}`, cursor ? [id, cursor, limit + 1] : [id, limit + 1])).rows;
      const messages = rows.slice(0, limit).map(messageFromRow); if (!after) messages.reverse();
      return { messages, hasMore: rows.length > limit, before: messages[0]?.sequence || 0, after: messages.at(-1)?.sequence || 0 };
    },
    async listConversations(options) {
      const { status, q, limit, offset } = normalizeConversationFilters(options); if (!await ready()) return [];
      const params = []; const conditions = [];
      if (status) { params.push(status); conditions.push(`c.status = $${params.length}`); }
      if (q) { params.push(`%${q.replace(/[\\%_]/gu, '\\$&')}%`); const index = params.length;
        conditions.push(`(c.visitor_name ILIKE $${index} OR c.visitor_contact ILIKE $${index} OR last_message.body ILIKE $${index})`); }
      params.push(limit, offset);
      return (await db.query(`${conversationSelect}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}
        ORDER BY c.last_message_at DESC NULLS LAST, c.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows.map(conversationFromRow);
    },
    markVisitorRead: (id, sequence) => markRead(id, sequence, 'visitor_read_sequence'),
    markStaffRead: (id, sequence) => markRead(id, sequence, 'staff_read_sequence'),
    setConversationStatus(id, status) {
      return mutation(() => { id = normalizeChatId(id); if (!['open', 'closed'].includes(status)) throw new SupportChatValidationError('Некорректный статус диалога.');
        return mutate(async (client) => { const updated = await client.query('UPDATE support_chat_conversations SET status = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING id', [id, status]);
          return updated.rows.length ? get(client, id) : missing(); }); });
    },
    ensureChatSchema: () => db.transaction(async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '15s'");
      await client.query('SELECT pg_advisory_xact_lock(617235)');
      await client.query(fs.readFileSync(path.join(__dirname, 'support-chat-schema.sql'), 'utf8')); return { ready: true };
    }),
    async getChatSchemaStatus() { if (!await ready()) return { ready: false, counts: { conversations: 0, messages: 0 } };
      const { rows: [counts] } = await db.query('SELECT (SELECT COUNT(*) FROM support_chat_conversations) AS conversations, (SELECT COUNT(*) FROM support_chat_messages) AS messages');
      return { ready: true, counts: { conversations: safeNumber(counts.conversations), messages: safeNumber(counts.messages) } }; }
  };
}
const store = database.enabled ? createPostgresSupportChatStore(database) : createFileSupportChatStore(__dirname);
module.exports = { ...store, createFileSupportChatStore, createPostgresSupportChatStore, withFileChatWrite };
