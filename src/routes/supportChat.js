const express = require('express');
const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const asyncRoute = require('../middleware/asyncRoute');
const { adminRole } = require('../middleware/adminAccess');
const { createSupportChatIdentity, sameOrigin, equal } = require('../middleware/supportChatIdentity');
const { resolveSupportChatActor: resolveActor } = require('../utils/resolveSupportChatActor');
const branding = require('../data/branding');
const defaultStore = require('../data/supportChatStore');
const { normalizeChatVisitorName, hasNamedChatVisitor, SupportChatValidationError } = require('../utils/supportChat');

const SUPPORT_ROLES = Object.freeze(['manager', 'superadmin']);
const canUseSupportChat = (session) => SUPPORT_ROLES.includes(adminRole(session));
const sequence = (value) => {
  if ((typeof value !== 'string' || !/^\d{1,16}$/u.test(value)) && typeof value !== 'number') return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
};
function conversationView(conversation, staff = false) {
  if (!conversation) return null;
  const keys = ['id', 'visitorName', 'visitorContact', 'status', 'createdAt', 'updatedAt', 'lastMessageAt',
    'visitorReadSequence', 'staffReadSequence', 'visitorUnreadCount', 'latestSequence', 'visitorNameProvided'];
  if (staff) keys.push('staffUnreadCount', 'unreadCount', 'lastMessage');
  return Object.fromEntries(keys.filter((key) => conversation[key] !== undefined).map((key) => [key, conversation[key]]));
}
function messageView(message) {
  const keys = ['id', 'conversationId', 'sequence', 'body', 'senderType', 'senderId', 'senderName', 'createdAt', 'clientMessageId'];
  return Object.fromEntries(keys.filter((key) => message[key] !== undefined).map((key) => [key, message[key]]));
}
function resultError(res, result) {
  if (!result?.status || typeof result.status !== 'number') return false;
  res.status(result.status).json({ error: result.error || 'Не удалось сохранить сообщение.' });
  return true;
}
async function thread(store, conversation, query, staff) {
  if (!conversation) return { conversation: null, nameRequired: true, messages: [], hasOlder: false, hasMore: false, beforeSequence: null, latestSequence: 0 };
  const after = query.after === undefined ? 0 : sequence(query.after);
  const before = query.before === undefined ? undefined : sequence(query.before);
  if (after === null || before === null || (after && before)) return { invalid: true };
  const page = await store.listMessages(conversation.id, { after, before, limit: 50 });
  const messages = page.messages.map(messageView);
  return { conversation: conversationView(conversation, staff), nameRequired: !hasNamedChatVisitor(conversation), messages,
    hasOlder: !after && Boolean(page.hasMore), hasMore: Boolean(page.hasMore),
    beforeSequence: messages[0]?.sequence ?? null,
    latestSequence: messages.at(-1)?.sequence ?? after ?? 0 };
}
function apiErrors(router) {
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.status === 422) return res.status(422).json({ error: error.message });
    console.error('Ошибка чата поддержки.', error.code || error.name || 'CHAT_ERROR');
    return res.status(500).json({ error: 'Чат временно недоступен. Попробуйте ещё раз.' });
  });
}

function createPublicSupportChatRouter({ store = defaultStore, secret, isProduction = false } = {}) {
  const router = express.Router();
  const identity = createSupportChatIdentity({ secret, isProduction });
  const limited = (limit, windowMs, keyGenerator) => rateLimit({ windowMs, limit, ...(keyGenerator ? { keyGenerator } : {}), standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: 'Слишком много сообщений. Подождите немного.', retryAfter: 60 }) });
  const ipLimiter = limited(120, 5 * 60 * 1000);
  const visitorLimiter = limited(30, 60 * 1000, (req) => req.chatIdentity.key);
  router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  router.get('/', identity.bootstrap, asyncRoute(async (req, res) => {
    const conversation = await store.getVisitorConversation(req.chatIdentity.key);
    res.json({ ...await thread(store, conversation, {}, false), csrfToken: identity.csrfToken(req.chatIdentity) });
  }));
  router.get('/messages', identity.requireIdentity, asyncRoute(async (req, res) => {
    const conversation = await store.getVisitorConversation(req.chatIdentity.key);
    const result = await thread(store, conversation, req.query, false);
    if (result.invalid) return res.status(422).json({ error: 'Неверная страница переписки.' });
    return res.json({ ...result, csrfToken: identity.csrfToken(req.chatIdentity) });
  }));
  router.post('/messages', sameOrigin, identity.requireIdentity, identity.requireCsrf, ipLimiter, visitorLimiter, asyncRoute(async (req, res) => {
    const body = req.body || {};
    const conversation = await store.getVisitorConversation(req.chatIdentity.key);
    let name = body.name;
    if (!hasNamedChatVisitor(conversation) || name !== undefined) {
      try { name = normalizeChatVisitorName(name, { required: true }); }
      catch (error) {
        if (!(error instanceof SupportChatValidationError)) throw error;
        return res.status(422).json({ error: 'Введите имя, чтобы начать общение в чате (до 120 символов).', code: 'NAME_REQUIRED' });
      }
    }
    const result = await store.sendVisitorMessage(req.chatIdentity.key, { body: body.body, visitorName: name,
      visitorContact: body.contact, clientMessageId: body.clientMessageId });
    if (resultError(res, result)) return;
    return res.status(201).json({ conversation: conversationView(result.conversation), nameRequired: !hasNamedChatVisitor(result.conversation), message: messageView(result.message), csrfToken: identity.csrfToken(req.chatIdentity) });
  }));
  router.post('/read', sameOrigin, identity.requireIdentity, identity.requireCsrf, asyncRoute(async (req, res) => {
    const through = sequence(req.body?.throughSequence);
    if (through === null) return res.status(422).json({ error: 'Некорректная отметка прочтения.' });
    const conversation = await store.getVisitorConversation(req.chatIdentity.key);
    if (!conversation) return res.json({ conversation: null, nameRequired: true });
    const result = await store.markVisitorRead(conversation.id, through);
    if (resultError(res, result)) return;
    const updated = await store.getVisitorConversation(req.chatIdentity.key);
    return res.json({ conversation: conversationView(updated), nameRequired: !hasNamedChatVisitor(updated) });
  }));
  apiErrors(router);
  return router;
}

function createAdminSupportChatRouter({ store = defaultStore, actorResolver = resolveActor, countNewLeads = async () => 0 } = {}) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const role = adminRole(req.session);
    if (!role) {
      if ((req.path === '/' || req.path === '') && req.method === 'GET') {
        req.session.redirectTo = req.originalUrl;
        return res.redirect('/admin/login');
      }
      return res.status(401).json({ error: 'Войдите в учётную запись сотрудника.' });
    }
    if (!SUPPORT_ROLES.includes(role)) return res.status(403).json({ error: 'Нет доступа к поддержке.' });
    res.locals.branding = branding;
    res.locals.isSuperadmin = role === 'superadmin';
    res.locals.isRequestsManager = role === 'manager';
    res.locals.chatAllowed = true;
    if (!req.session.supportChatCsrf) req.session.supportChatCsrf = crypto.randomBytes(32).toString('base64url');
    next();
  });
  function staffCsrf(req, res, next) {
    if (!equal(req.body?.csrfToken, req.session.supportChatCsrf)) return res.status(403).json({ error: 'Обновите страницу поддержки перед отправкой.' });
    next();
  }
  router.get('/', asyncRoute(async (req, res) => res.render('admin/support-chat', { newRequestsCount: await countNewLeads() })));
  router.get('/conversations', asyncRoute(async (req, res) => {
    const status = req.query.status === undefined || req.query.status === 'all' ? undefined : req.query.status;
    if (status !== undefined && !['open', 'closed'].includes(status)) return res.status(422).json({ error: 'Неизвестный статус диалога.' });
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const offset = req.query.offset === undefined ? 0 : sequence(req.query.offset);
    if (offset === null) return res.status(422).json({ error: 'Неверная страница диалогов.' });
    const page = await store.listConversations({ status, q, limit: 101, offset });
    const conversations = page.slice(0, 100);
    res.json({ conversations: conversations.map((conversation) => conversationView(conversation, true)),
      hasMore: page.length > 100, nextOffset: offset + conversations.length, csrfToken: req.session.supportChatCsrf });
  }));
  router.get('/conversations/:id/messages', asyncRoute(async (req, res) => {
    const conversation = await store.getConversation(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Диалог не найден.' });
    const result = await thread(store, conversation, req.query, true);
    if (result.invalid) return res.status(422).json({ error: 'Неверная страница переписки.' });
    res.json({ ...result, csrfToken: req.session.supportChatCsrf });
  }));
  router.post('/conversations/:id/messages', sameOrigin, staffCsrf, asyncRoute(async (req, res) => {
    const result = await store.sendStaffMessage(req.params.id, { body: req.body?.body, clientMessageId: req.body?.clientMessageId }, { actor: await actorResolver(req) });
    if (resultError(res, result)) return;
    res.status(201).json({ conversation: conversationView(result.conversation, true), message: messageView(result.message), csrfToken: req.session.supportChatCsrf });
  }));
  router.post('/conversations/:id/read', sameOrigin, staffCsrf, asyncRoute(async (req, res) => {
    const through = sequence(req.body?.throughSequence);
    if (through === null) return res.status(422).json({ error: 'Некорректная отметка прочтения.' });
    const result = await store.markStaffRead(req.params.id, through);
    if (resultError(res, result)) return;
    const conversation = await store.getConversation(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Диалог не найден.' });
    res.json({ conversation: conversationView(conversation, true) });
  }));
  router.post('/conversations/:id/status', sameOrigin, staffCsrf, asyncRoute(async (req, res) => {
    const result = await store.setConversationStatus(req.params.id, req.body?.status);
    if (resultError(res, result)) return;
    const conversation = await store.getConversation(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Диалог не найден.' });
    res.json({ conversation: conversationView(conversation, true) });
  }));
  apiErrors(router);
  return router;
}

module.exports = { createPublicSupportChatRouter, createAdminSupportChatRouter, canUseSupportChat, SUPPORT_ROLES };
