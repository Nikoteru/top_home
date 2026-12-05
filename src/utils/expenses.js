const path = require('node:path');

class ExpensesValidationError extends Error {}
const fail = (message) => { throw new ExpensesValidationError(message); };
function text(value, field, { required = false, max = 500 } = {}) {
  if ((value === undefined || value === null) && !required) return '';
  if (typeof value !== 'string') fail(`Некорректное поле «${field}».`);
  const result = value.trim().normalize('NFC');
  if ((required && !result) || result.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(result)) fail(`Некорректное поле «${field}».`);
  return result;
}
function normalizeExpenseMoney(value, { optional = false, positive = true } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || value.length > 100) fail('Сумма должна быть десятичной строкой с точностью до копейки.');
  const source = value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/u.test(source)) fail('Укажите сумму с точностью до двух знаков после запятой.');
  const [whole, fraction = ''] = source.split('.');
  const integer = whole.replace(/^0+(?=\d)/u, '');
  if (integer.length > 18) fail('Сумма слишком велика.');
  const cents = BigInt(integer) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (positive && cents <= 0n) fail('Сумма расхода должна быть больше нуля.');
  return `${integer}.${fraction.padEnd(2, '0')}`;
}
function expenseMoneyToCents(value) {
  const result = normalizeExpenseMoney(value, { positive: false });
  return BigInt(result.replace('.', ''));
}
function normalizeExpenseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000-')) fail('Укажите корректную дату в формате ГГГГ-ММ-ДД.');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail('Укажите существующую календарную дату.');
  return value;
}
function normalizeExpenseActor(actor) {
  if (!actor || typeof actor !== 'object' || !actor.id) return { type: 'unknown', id: 'unknown' };
  if (!['user', 'unknown'].includes(actor.type)) fail('Некорректный автор записи.');
  const saved = { type: actor.type, id: text(actor.id, 'автор', { required: true, max: 200 }) };
  if (actor.username !== undefined) {
    if (typeof actor.username !== 'string') fail('Некорректный логин автора.');
    saved.username = actor.username;
  }
  if (actor.role !== undefined) saved.role = text(actor.role, 'роль', { required: true, max: 100 });
  return saved;
}
function normalizeExpenseFile(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Некорректный файл договора.');
  const storageKey = text(value.storageKey, 'файл', { required: true, max: 100 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:pdf|doc|docx)$/iu.test(storageKey)) fail('Некорректное имя файла договора.');
  const mimeType = text(value.mimeType, 'тип файла', { required: true, max: 150 });
  const types = { '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  if (types[path.extname(storageKey).toLowerCase()] !== mimeType) fail('Разрешены только PDF, DOC и DOCX.');
  if (!Number.isSafeInteger(value.size) || value.size < 1 || value.size > 20 * 1024 * 1024) fail('Размер договора должен быть не больше 20 МиБ.');
  return { storageKey, originalName: text(value.originalName, 'название файла', { required: true, max: 500 }), mimeType, size: value.size };
}
function input(values) { if (!values || typeof values !== 'object' || Array.isArray(values)) fail('Не указаны данные записи.'); return values; }
function normalizeExpenseCategory(values) {
  input(values);
  if (values.archived !== undefined && typeof values.archived !== 'boolean') fail('Некорректный статус статьи затрат.');
  return { title: text(values.title, 'статья затрат', { required: true, max: 200 }), archived: values.archived ?? false };
}
function normalizeContract(values) {
  input(values);
  const saved = { number: text(values.number, 'номер договора', { max: 100 }), title: text(values.title, 'название договора', { required: true }),
    signedAt: normalizeExpenseDate(values.signedAt), amount: normalizeExpenseMoney(values.amount, { optional: true, positive: false }),
    leadId: text(values.leadId, 'заявка', { required: true, max: 200 }), description: text(values.description, 'описание', { max: 10000 }) };
  if (values.file !== undefined) saved.file = normalizeExpenseFile(values.file);
  return saved;
}
function normalizeExpense(values) {
  input(values);
  return { categoryId: text(values.categoryId, 'статья затрат', { required: true, max: 200 }), contractId: text(values.contractId, 'договор', { max: 200 }),
    date: normalizeExpenseDate(values.date), amount: normalizeExpenseMoney(values.amount), description: text(values.description, 'описание', { max: 10000 }) };
}
module.exports = { ExpensesValidationError, normalizeExpenseMoney, expenseMoneyToCents, normalizeExpenseDate, normalizeExpenseActor,
  normalizeExpenseFile, normalizeExpenseCategory, normalizeContract, normalizeExpense };
