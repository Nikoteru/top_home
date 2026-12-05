const assert = require('node:assert/strict');
const test = require('node:test');
const { ExpensesValidationError, normalizeExpenseMoney, expenseMoneyToCents, normalizeExpenseDate,
  normalizeExpenseCategory, normalizeContract, normalizeExpense, normalizeExpenseFile } = require('../src/utils/expenses');

const contract = { number: '1/26', title: 'Договор', signedAt: '2026-12-05', leadId: 'lead', amount: '' };
test('expense amounts use exact integer cents with at most two decimal places and no rounding', () => {
  assert.equal(normalizeExpenseMoney('0001,2'), '1.20');
  assert.equal(normalizeExpenseMoney('999999999999999999.99'), '999999999999999999.99');
  assert.equal(expenseMoneyToCents('999999999999999999.99'), 99999999999999999999n);
  assert.equal(expenseMoneyToCents('0.10') + expenseMoneyToCents('0.20'), 30n);
  assert.equal(normalizeExpenseMoney('', { optional: true, positive: false }), '');
  assert.equal(normalizeExpenseMoney('0', { positive: false }), '0.00');
  for (const value of ['0', '0.000', '-1', '+1', '1e2', '1.234', 'NaN', '1 000', '1000000000000000000', 2, null, {}, '']) {
    assert.throws(() => normalizeExpenseMoney(value), ExpensesValidationError, String(value));
  }
});

test('expense dates reject rolled-over dates and accept genuine leap days', () => {
  for (const value of ['2025-02-29', '2026-02-30', '2026-13-01', '2026-00-01', '2026-04-31', '2026-01-00', '0000-01-01', '2026-1-01', '2026-12-05T00:00:00Z', '', null]) {
    assert.throws(() => normalizeExpenseDate(value), ExpensesValidationError, String(value));
  }
  assert.equal(normalizeExpenseDate('2024-02-29'), '2024-02-29');
});

test('validators whitelist editable fields and validate required relations/text', () => {
  assert.deepEqual(normalizeExpenseCategory({ title: '  Статья  ', id: 'forged', revision: 99, createdBy: 'forged' }), { title: 'Статья', archived: false });
  assert.equal(normalizeContract(contract).amount, '');
  assert.equal(normalizeContract({ ...contract, number: '' }).number, '');
  assert.equal(normalizeContract({ ...contract, amount: '0' }).amount, '0.00');
  assert.equal(normalizeExpense({ categoryId: 'category', date: contract.signedAt, amount: '0.10' }).contractId, '');
  for (const value of [{ title: '' }, { title: 'x', archived: 'true' }]) assert.throws(() => normalizeExpenseCategory(value), ExpensesValidationError);
  for (const patch of [{ leadId: '' }, { signedAt: '2026-02-29' }, { title: '' }, { amount: '-1' }]) assert.throws(() => normalizeContract({ ...contract, ...patch }), ExpensesValidationError);
  assert.throws(() => normalizeExpense({ categoryId: '', date: contract.signedAt, amount: '1' }), ExpensesValidationError);
});

test('contract file metadata accepts only private opaque PDF/DOC/DOCX names and the matching type', () => {
  const file = { storageKey: 'b836f571-22da-40eb-927d-4c7a2eb674c4.pdf', originalName: 'Договор.pdf', mimeType: 'application/pdf', size: 1024 };
  assert.deepEqual(normalizeExpenseFile({ ...file, path: '/private/forged' }), file);
  assert.equal(normalizeExpenseFile(null), null);
  for (const patch of [{ storageKey: '../contract.pdf' }, { storageKey: 'b836f571-22da-40eb-927d-4c7a2eb674c4.jpg' },
    { mimeType: 'text/html' }, { originalName: '' }, { size: 0 }, { size: 20 * 1024 * 1024 + 1 }]) {
    assert.throws(() => normalizeExpenseFile({ ...file, ...patch }), ExpensesValidationError);
  }
});
