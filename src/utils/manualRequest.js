class ManualRequestValidationError extends Error {}

function normalizeManualRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ManualRequestValidationError('Проверьте данные обращения.');
  const draft = {};
  const fields = [['name', 'Имя', 200], ['phone', 'Телефон', 50], ['email', 'E-mail', 254],
    ['details', 'Описание обращения', 10000], ['comment', 'Комментарий', 10000]];
  for (const [field, label, max] of fields) {
    const value = body[field] === undefined ? '' : body[field];
    const invalidControl = ['details', 'comment'].includes(field) ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u : /[\u0000-\u001F]/u;
    if (typeof value !== 'string' || value.length > max || invalidControl.test(value)) {
      throw new ManualRequestValidationError(`Проверьте поле «${label}» (не более ${max} символов).`);
    }
    draft[field] = value.trim().normalize('NFC');
  }
  if (!draft.name) throw new ManualRequestValidationError('Укажите имя клиента.');
  if (!draft.phone && !draft.email) throw new ManualRequestValidationError('Укажите телефон или e-mail для связи с клиентом.');
  const digits = draft.phone.replace(/\D/gu, '');
  if (draft.phone && (!/^\+?[\d\s()-]+$/u.test(draft.phone) || digits.length < 7 || digits.length > 15)) {
    throw new ManualRequestValidationError('Укажите корректный телефон: от 7 до 15 цифр.');
  }
  if (draft.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(draft.email)) {
    throw new ManualRequestValidationError('Укажите корректный e-mail.');
  }
  return draft;
}

function manualRequestDraft(body = {}) {
  return Object.fromEntries(['name', 'phone', 'email', 'details', 'comment'].map((field) => [field, typeof body?.[field] === 'string' ? body[field] : '']));
}

module.exports = { normalizeManualRequest, manualRequestDraft, ManualRequestValidationError };
