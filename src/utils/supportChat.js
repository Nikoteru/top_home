const MAX_MESSAGE_LENGTH = 4000;
const MAX_VISITOR_NAME_LENGTH = 120;
const MAX_VISITOR_CONTACT_LENGTH = 254;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
class SupportChatValidationError extends Error {
  constructor(message) { super(message); this.name = 'SupportChatValidationError'; this.status = 422; }
}
const fail = (message) => { throw new SupportChatValidationError(message); };
function normalizedText(value, field, { max, required = false, multiline = false } = {}) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') fail(`Некорректное поле «${field}».`);
  if (value.length > max * 2) fail(`Поле «${field}» слишком длинное.`);
  const normalized = value.replace(/\r\n?/gu, '\n').trim().normalize('NFC');
  if (normalized.length > max || (required && !normalized) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(normalized)
    || (!multiline && /[\n\t]/u.test(normalized))) fail(`Некорректное поле «${field}».`);
  return normalized;
}
function normalizeChatMessage(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) fail('Некорректное сообщение.');
  const body = normalizedText(values.body, 'Сообщение', { max: MAX_MESSAGE_LENGTH, required: true, multiline: true });
  const visitorName = normalizedText(values.visitorName, 'Имя', { max: MAX_VISITOR_NAME_LENGTH });
  const visitorContact = normalizedText(values.visitorContact, 'Контакт', { max: MAX_VISITOR_CONTACT_LENGTH });
  let clientMessageId;
  if (values.clientMessageId !== undefined) {
    if (typeof values.clientMessageId !== 'string' || !UUID_PATTERN.test(values.clientMessageId)) fail('Некорректный идентификатор сообщения.');
    clientMessageId = values.clientMessageId.toLowerCase();
  }
  return { body, visitorName, visitorContact, clientMessageId };
}
function normalizeChatVisitorName(value, { required = false } = {}) {
  return normalizedText(value, 'Имя', { max: MAX_VISITOR_NAME_LENGTH, required });
}
function hasNamedChatVisitor(conversation) {
  if (!conversation || typeof conversation.visitorName !== 'string' || !conversation.visitorName.trim()) return false;
  if (typeof conversation.visitorNameProvided === 'boolean') return conversation.visitorNameProvided;
  return conversation.visitorName !== `Посетитель ${String(conversation.id).slice(0, 6)}`;
}
function normalizeChatActor(actor) {
  if (!actor || typeof actor !== 'object' || !['admin', 'superadmin', 'manager'].includes(actor.role)) fail('Не указан сотрудник чата.');
  const id = normalizedText(actor.id === undefined ? actor.role : actor.id, 'Сотрудник', { max: 120, required: true });
  if (typeof actor.username !== 'string' || !actor.username.trim()) fail('Не указан логин сотрудника.');
  const username = typeof actor.displayName === 'string' && actor.displayName.trim() ? actor.displayName.trim() : actor.username;
  return { id, username, role: actor.role };
}
function normalizeVisitorKey(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) fail('Некорректный ключ посетителя.');
  return value;
}
function normalizeChatId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) fail('Некорректный идентификатор диалога.');
  return value.toLowerCase();
}
function normalizeSequence(value, { optional = false } = {}) {
  if (optional && (value === undefined || value === '')) return 0;
  const number = typeof value === 'string' && /^\d{1,16}$/u.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) fail('Некорректный номер сообщения.');
  return number;
}
function normalizeMessagePage(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('Некорректная страница сообщений.');
  const after = normalizeSequence(options.after, { optional: true });
  const before = normalizeSequence(options.before, { optional: true });
  if (after && before) fail('Укажите только одно направление загрузки.');
  const limit = options.limit === undefined ? 50 : normalizeSequence(options.limit);
  if (limit < 1 || limit > 100) fail('Можно загрузить от 1 до 100 сообщений.');
  return { after, before, limit };
}
function normalizeConversationFilters(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('Некорректный фильтр диалогов.');
  if (options.status !== undefined && options.status !== '' && !['open', 'closed'].includes(options.status)) fail('Некорректный статус диалога.');
  const q = normalizedText(options.q, 'Поиск', { max: 254 }) || '';
  const limit = options.limit === undefined ? 100 : normalizeSequence(options.limit);
  if (limit < 1 || limit > 101) fail('Можно загрузить от 1 до 101 диалога.');
  const offset = options.offset === undefined ? 0 : normalizeSequence(options.offset);
  return { status: options.status || undefined, q, limit, offset };
}
module.exports = { MAX_MESSAGE_LENGTH, MAX_VISITOR_NAME_LENGTH, MAX_VISITOR_CONTACT_LENGTH, UUID_PATTERN,
  SupportChatValidationError, normalizeChatMessage, normalizeChatActor, normalizeVisitorKey, normalizeChatId,
  normalizeSequence, normalizeMessagePage, normalizeConversationFilters, normalizeChatVisitorName, hasNamedChatVisitor };
