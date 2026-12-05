const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { normalizeChatMessage, normalizeChatActor, normalizeVisitorKey, normalizeMessagePage, normalizeSequence,
  SupportChatValidationError } = require('../src/utils/supportChat');

test('chat messages preserve paragraphs, normalize Unicode, and ignore forged sender/time fields', () => {
  const clientMessageId = randomUUID();
  assert.deepEqual(normalizeChatMessage({ body: '  Строи\u0306ка\r\n\r\n  второй абзац  ', visitorName: '  Иван ', visitorContact: '  mail@example.test ',
    clientMessageId: clientMessageId.toUpperCase(), senderType: 'staff', senderName: 'forged', createdAt: '1900-01-01' }),
  { body: 'Стройка\n\n  второй абзац', visitorName: 'Иван', visitorContact: 'mail@example.test', clientMessageId });
  assert.equal(normalizeChatMessage({ body: 'x'.repeat(4000) }).body.length, 4000);
});

test('chat rejects objects, empty text, oversize values, invalid identifiers and control characters', () => {
  for (const body of [undefined, null, {}, [], 7, '', ' \r\n ', 'x'.repeat(4001), 'text\0suffix', 'text\u0007']) {
    assert.throws(() => normalizeChatMessage({ body }), SupportChatValidationError);
  }
  for (const values of [{ visitorName: null }, { visitorName: {} }, { visitorName: 'x'.repeat(121) }, { visitorName: 'two\nnames' },
    { visitorContact: 'x'.repeat(255) }, { visitorContact: null }, { clientMessageId: '' }, { clientMessageId: {} }, { clientMessageId: 'message-1' }]) {
    assert.throws(() => normalizeChatMessage({ body: 'valid', ...values }), SupportChatValidationError);
  }
  assert.equal(normalizeChatMessage({ body: 'valid' }).visitorName, undefined);
  assert.equal(normalizeChatMessage({ body: 'valid', visitorName: '', visitorContact: '' }).visitorContact, '');
  for (const visitorKey of ['opaque-cookie', 'a'.repeat(63), 'A'.repeat(64), {}, null]) assert.throws(() => normalizeVisitorKey(visitorKey), SupportChatValidationError);
  assert.equal(normalizeVisitorKey('a'.repeat(64)), 'a'.repeat(64));
});

test('chat pagination accepts bounded integer cursors and actors require trusted staff identity', () => {
  assert.deepEqual(normalizeMessagePage(), { after: 0, before: 0, limit: 50 });
  assert.deepEqual(normalizeMessagePage({ after: '12', limit: '100' }), { after: 12, before: 0, limit: 100 });
  for (const value of [-1, 0.1, true, null, {}, '1e3', '9007199254740992']) assert.throws(() => normalizeSequence(value), SupportChatValidationError);
  for (const options of [{ after: 1, before: 2 }, { limit: 0 }, { limit: 101 }, { after: [] }]) assert.throws(() => normalizeMessagePage(options), SupportChatValidationError);
  assert.deepEqual(normalizeChatActor({ role: 'manager', username: ' Анна ' }), { id: 'manager', username: ' Анна ', role: 'manager' });
  assert.equal(normalizeChatActor({ role: 'manager', username: 'x'.repeat(500) }).username.length, 500);
  for (const actor of [undefined, { role: 'visitor', username: 'guest' }, { role: 'manager' }, { role: 'admin', username: 'x', id: {} }]) assert.throws(() => normalizeChatActor(actor), SupportChatValidationError);
});
