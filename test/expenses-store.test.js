const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFileExpensesStore, createPostgresExpensesStore, withFileExpenseWrite } = require('../src/data/expensesStore');

const actor = { type: 'user', id: 'superadmin', username: 'owner', role: 'superadmin' };
const otherActor = { ...actor, username: 'renamed-owner' };
const lead = { id: 'lead' };
const contractValues = { number: '1/26', title: 'Строительство', leadId: lead.id, signedAt: '2026-12-05', amount: '1000000.00', description: '' };
const file = { storageKey: 'b836f571-22da-40eb-927d-4c7a2eb674c4.pdf', originalName: 'Договор.pdf', mimeType: 'application/pdf', size: 1024 };
function fileFixture(t, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'expenses-store-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'expenses-store-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return { directory, store: createFileExpensesStore(directory, { getLeads: () => [lead], ...options }) };
}
function postgresFixture({ ready = true } = {}) {
  const tableMap = { expense_categories: 'categories', expense_contracts: 'contracts', expenses: 'expenses' };
  const db = { state: { ready, categories: [], contracts: [], expenses: [] }, queries: [], fail: false };
  db.query = async (sql, params = []) => {
    const query = sql.replace(/\s+/gu, ' ').trim(); db.queries.push({ query, params: structuredClone(params) });
    if (query.startsWith('SET ') || query.startsWith('LOCK TABLE ')) return { rows: [] };
    if (query.startsWith('SELECT to_regclass(')) return { rows: [{ ready: db.state.ready }] };
    if (query.startsWith('CREATE TABLE IF NOT EXISTS expense_categories')) { db.state.ready = true; return { rows: [] }; }
    if (query === 'SELECT id FROM leads WHERE id = $1 FOR SHARE') return { rows: params[0] === lead.id ? [lead] : [], rowCount: params[0] === lead.id ? 1 : 0 };
    const selected = /^SELECT data FROM (\w+) ORDER BY data->>'createdAt', id$/u.exec(query);
    if (selected) return { rows: db.state[tableMap[selected[1]]].map((data) => ({ data: structuredClone(data) })) };
    const counted = /^SELECT COUNT\(\*\) AS count FROM (\w+)$/u.exec(query);
    if (counted) return { rows: [{ count: db.state[tableMap[counted[1]]].length }] };
    const inserted = /^INSERT INTO (\w+) /u.exec(query);
    if (inserted) {
      if (db.fail) throw new Error('injected expense write failure');
      const data = params[1];
      if (inserted[1] === 'expenses' && (!db.state.categories.some((entry) => entry.id === data.categoryId)
        || (data.contractId && !db.state.contracts.some((entry) => entry.id === data.contractId)))) throw Object.assign(new Error('FK'), { code: '23503' });
      db.state[tableMap[inserted[1]]].push(structuredClone(data)); return { rowCount: 1 };
    }
    const updated = /^UPDATE (\w+) SET data = \$2, revision = \$3 WHERE id = \$1 AND revision = \$4$/u.exec(query);
    if (updated) {
      if (db.fail) throw new Error('injected expense write failure');
      const collection = db.state[tableMap[updated[1]]]; const index = collection.findIndex((entry) => entry.id === params[0] && entry.revision === params[3]);
      if (index < 0 || db.rejectCas) return { rowCount: 0 };
      collection[index] = structuredClone(params[1]); return { rowCount: 1 };
    }
    const deleted = /^DELETE FROM (\w+) WHERE id = \$1 AND revision = \$2$/u.exec(query);
    if (deleted) {
      const collection = db.state[tableMap[deleted[1]]]; const index = collection.findIndex((entry) => entry.id === params[0] && entry.revision === params[1]);
      if (index < 0 || db.rejectCas) return { rowCount: 0 };
      collection.splice(index, 1); return { rowCount: 1 };
    }
    throw new Error(`Unsupported expense SQL: ${query}`);
  };
  db.transaction = async (work) => { const before = structuredClone(db.state); try { return await work(db); } catch (error) { db.state = before; throw error; } };
  return { db, store: createPostgresExpensesStore(db) };
}

for (const backend of ['json', 'postgres']) {
  const fixture = (t) => backend === 'json' ? fileFixture(t) : postgresFixture();
  test(`${backend}: expense CRUD stores exact money, trusted attribution and relation-protected CAS`, async (t) => {
    const { store } = fixture(t);
    const category = await store.saveExpenseCategory(null, null, { title: 'Материалы', actor: { username: 'forged' } }, { actor });
    assert.match(category.id, /^[0-9a-f-]{36}$/u);
    const contract = await store.saveContract(null, null, { ...contractValues, file }, { actor });
    const expenseValues = { categoryId: category.id, contractId: contract.id, date: '2026-12-05', amount: '999999999999999999,99', description: 'Поставка' };
    const expense = await store.saveExpense(null, null, expenseValues, { actor });
    const [saved] = await store.getExpenses();
    assert.equal(saved.amount, '999999999999999999.99'); assert.deepEqual(saved.createdBy, actor); assert.deepEqual(saved.updatedBy, actor);
    assert.ok(saved.createdAt); assert.ok(saved.updatedAt);
    for (const revision of [0, -1, 1.5, undefined, '1']) {
      assert.equal((await store.saveExpense(expense.id, revision, { ...expenseValues, amount: '2' })).status, 409);
      assert.equal((await store.deleteExpense(expense.id, revision)).status, 409);
    }
    assert.equal((await store.deleteExpenseCategory(category.id, 1)).status, 409);
    assert.equal((await store.deleteContract(contract.id, 1)).status, 409);
    assert.equal((await store.saveExpense(expense.id, 1, { ...expenseValues, amount: '0.10', createdBy: 'forged' }, { actor: otherActor })).revision, 2);
    const [edited] = await store.getExpenses();
    assert.equal(edited.createdAt, saved.createdAt); assert.deepEqual(edited.createdBy, actor); assert.deepEqual(edited.updatedBy, otherActor);
    assert.equal((await store.deleteExpense(expense.id, 1)).status, 409);
    assert.deepEqual(await store.deleteExpense(expense.id, 2), { id: expense.id });
    assert.deepEqual(await store.deleteContract(contract.id, 1), { id: contract.id });
    assert.deepEqual(await store.deleteExpenseCategory(category.id, 1), { id: category.id });
    assert.equal((await store.deleteExpense(expense.id, 2)).status, 404);
  });

  test(`${backend}: archived categories reject new selections but preserve an existing expense relation`, async (t) => {
    const { store } = fixture(t);
    const category = await store.saveExpenseCategory(null, 0, { title: 'Старая статья' });
    const values = { categoryId: category.id, date: '2026-12-05', amount: '1' };
    const expense = await store.saveExpense(null, 0, values);
    assert.equal((await store.saveExpenseCategory(category.id, 1, { title: 'Старая статья', archived: true })).revision, 2);
    assert.equal((await store.saveExpense(null, 0, values)).status, 422);
    assert.equal((await store.saveExpense(expense.id, 1, { ...values, amount: '2' })).revision, 2);
    assert.equal((await store.saveExpense(null, 0, { ...values, categoryId: 'missing' })).status, 422);
    assert.equal((await store.saveExpense(expense.id, 2, { ...values, contractId: 'missing' })).status, 422);
  });

  test(`${backend}: category title uniqueness compares trimmed Unicode-normalized text regardless of case`, async (t) => {
    const { store } = fixture(t);
    const category = await store.saveExpenseCategory(null, 0, { title: '  Строи\u0306материалы  ' });
    assert.equal((await store.saveExpenseCategory(null, 0, { title: 'СТРОЙМАТЕРИАЛЫ' })).status, 409);
    assert.equal((await store.saveExpenseCategory(category.id, 1, { title: 'СТРОЙМАТЕРИАЛЫ', archived: true })).revision, 2);
    assert.equal((await store.saveExpenseCategory(null, 0, { title: 'Стройматериалы' })).status, 409);
  });

  test(`${backend}: contracts require a real lead and preserve/clear attachment metadata explicitly`, async (t) => {
    const { store } = fixture(t);
    assert.equal((await store.saveContract(null, 0, { ...contractValues, leadId: 'missing' })).status, 422);
    const contract = await store.saveContract(null, 0, { ...contractValues, file });
    const original = (await store.getContracts())[0];
    assert.equal((await store.saveContract(contract.id, 1, { ...contractValues, title: 'Обновлённый' })).revision, 2);
    assert.deepEqual((await store.getContracts())[0].file, file);
    assert.equal((await store.saveContract(contract.id, 1, { ...contractValues, file: null })).status, 409);
    assert.deepEqual((await store.getContracts())[0].file, file);
    assert.equal((await store.saveContract(contract.id, 2, { ...contractValues, file: null })).revision, 3);
    assert.equal((await store.getContracts())[0].file, null);
    assert.deepEqual(original.createdBy, { type: 'unknown', id: 'unknown' });
    assert.equal((await store.saveContract('missing', 1, contractValues)).status, 404);
  });
}

test('JSON ledger survives recreation, protects linked lead deletion and holds its lease through async work', async (t) => {
  let releaseLeads; const waiting = new Promise((resolve) => { releaseLeads = resolve; });
  const { directory, store } = fileFixture(t, { getLeads: async () => { await waiting; return [lead]; } });
  assert.deepEqual(fs.readdirSync(directory), []);
  const pending = store.saveContract(null, 0, contractValues);
  let deleted = false;
  assert.equal((await store.guardLeadDeletion(lead.id, () => { deleted = true; })).status, 409, 'same lease serializes lead deletion against pending contract');
  assert.equal(deleted, false);
  releaseLeads(); const contract = await pending;
  const restarted = createFileExpensesStore(directory, { getLeads: () => [lead] });
  assert.equal(restarted.getContracts()[0].id, contract.id);
  assert.equal((await restarted.guardLeadDeletion(lead.id, () => { deleted = true; })).status, 409);
  assert.equal(await restarted.guardLeadDeletion('unlinked', async () => true), true);
  assert.equal(deleted, false);
  const lease = path.join(directory, 'expenses-write.lock'); assert.equal(fs.existsSync(lease), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(directory, 'expenses.json')).mode & 0o777, 0o600);
});

test('JSON failure before atomic rename preserves all collections and releases its independent lease', async (t) => {
  const { directory, store } = fileFixture(t);
  await store.saveExpenseCategory(null, null, { title: 'Статья' });
  const before = fs.readFileSync(path.join(directory, 'expenses.json'), 'utf8');
  const rename = fs.renameSync; const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'expenses.json') throw new Error('injected ledger failure'); return rename(from, to);
  });
  await assert.rejects(store.saveContract(null, null, contractValues), /ledger failure/u);
  mocked.mock.restore();
  assert.equal(fs.readFileSync(path.join(directory, 'expenses.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(directory, 'expenses-write.lock')), false);
  assert.equal(withFileExpenseWrite(directory, () => 'released'), 'released');
});

test('Postgres reads/previews never create tables and writes fail clearly before explicit migration', async () => {
  const { db, store } = postgresFixture({ ready: false });
  assert.deepEqual(await store.getExpenses(), []); assert.deepEqual(await store.getContracts(), []); assert.deepEqual(await store.getExpenseCategories(), []);
  assert.equal((await store.getExpenseSchemaStatus()).ready, false);
  assert.equal((await store.saveExpenseCategory(null, null, { title: 'Статья' })).status, 422);
  assert.ok(db.queries.every(({ query }) => !/^(?:CREATE|INSERT|UPDATE|DELETE)/u.test(query)));
  await store.ensureExpenseSchema();
  assert.equal((await store.saveExpenseCategory(null, null, { title: 'Статья' })).revision, 1);
});

test('Postgres transaction rollback and final conditional CAS leave stored financial records intact', async () => {
  const { db, store } = postgresFixture();
  const category = await store.saveExpenseCategory(null, 0, { title: 'Статья' }); const before = structuredClone(db.state);
  db.fail = true;
  await assert.rejects(store.saveExpenseCategory(category.id, 1, { title: 'Changed' }), /write failure/u);
  assert.deepEqual(db.state, before);
  db.fail = false; db.rejectCas = true;
  assert.equal((await store.saveExpenseCategory(category.id, 1, { title: 'Changed' })).status, 409);
  assert.equal((await store.deleteExpenseCategory(category.id, 1)).status, 409);
  assert.deepEqual(db.state, before);
  assert.ok(db.queries.some(({ query }) => query === 'LOCK TABLE expense_categories, expense_contracts, expenses IN SHARE ROW EXCLUSIVE MODE'));
});

test('expenses schema declares real restrictive financial references without cascades or seed mutations', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../src/data/expenses-schema.sql'), 'utf8');
  for (const table of ['leads', 'expense_categories', 'expense_contracts']) assert.ok(schema.includes(`REFERENCES ${table} (id) ON UPDATE RESTRICT ON DELETE RESTRICT`));
  assert.doesNotMatch(schema, /CASCADE|(?:INSERT|UPDATE|DELETE)\s+(?:INTO|FROM)/u);
});
