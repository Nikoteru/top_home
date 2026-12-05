const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const database = require('./database');
const { normalizeExpenseCategory, normalizeContract, normalizeExpense, normalizeExpenseActor, ExpensesValidationError } = require('../utils/expenses');

const tables = { categories: 'expense_categories', contracts: 'expense_contracts', expenses: 'expenses' };
const normalizers = { categories: normalizeExpenseCategory, contracts: normalizeContract, expenses: normalizeExpense };
const empty = () => ({ version: 1, categories: [], contracts: [], expenses: [] });
const invalid = (error) => ({ status: 422, error: error.message });
const busy = () => ({ status: 409, error: 'Данные расходов сейчас изменяются. Повторите сохранение.' });
function readLedger(directory) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(directory, 'expenses.json'), 'utf8'));
    if (data.version !== 1 || !['categories', 'contracts', 'expenses'].every((name) => Array.isArray(data[name]))) throw new Error('Повреждён реестр расходов.');
    return data;
  } catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
}
function writeLedger(directory, ledger) {
  const target = path.join(directory, 'expenses.json'); const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(ledger, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function acquireLease(directory) {
  const file = path.join(directory, 'expenses-write.lock'); const token = randomUUID();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (failure) { if (failure.code === 'ENOENT') continue; throw failure; }
      let owner; try { owner = JSON.parse(raw); } catch { /* Reclaim an incomplete lease after five minutes. */ }
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        try { process.kill(owner.pid, 0); return null; } catch (failure) { if (failure.code !== 'ESRCH') return null; }
      } else if (Date.now() - fs.statSync(file).mtimeMs < 300000) return null;
      try { if (fs.readFileSync(file, 'utf8') === raw) fs.unlinkSync(file); } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    }
  }
  return null;
}
function withFileExpenseWrite(directory, work) {
  const release = acquireLease(directory); if (!release) return busy();
  try {
    const result = work();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
    release(); return result;
  } catch (error) { release(); throw error; }
}
function prepare(collection, id, revision, values, ledger, context = {}) {
  const current = ledger[collection].find((entry) => entry.id === id);
  if (id && !current) return { status: 404, error: 'Запись не найдена.' };
  if (current && (!Number.isSafeInteger(revision) || revision < 1 || current.revision !== revision)) return { status: 409, error: 'Запись уже изменена. Обновите страницу.' };
  if (!current && revision !== undefined && revision !== null && revision !== 0) return { status: 409, error: 'Некорректная версия новой записи.' };
  try {
    const data = normalizers[collection](values); const actor = normalizeExpenseActor(context.actor); const time = new Date().toISOString();
    if (collection === 'categories') {
      const key = (title) => title.trim().normalize('NFC').toLocaleLowerCase('ru-RU');
      if (ledger.categories.some((entry) => entry.id !== current?.id && key(entry.title) === key(data.title))) return { status: 409, error: 'Статья затрат с таким названием уже существует.' };
    }
    if (collection === 'contracts' && values.file === undefined && current?.file !== undefined) data.file = structuredClone(current.file);
    if (collection === 'expenses') {
      const category = ledger.categories.find((entry) => entry.id === data.categoryId);
      if (!category || (category.archived && current?.categoryId !== category.id)) return { status: 422, error: 'Выберите существующую активную статью затрат.' };
      if (data.contractId && !ledger.contracts.some((entry) => entry.id === data.contractId)) return { status: 422, error: 'Договор не найден.' };
    }
    return { ...data, id: current?.id || randomUUID(), revision: (current?.revision || 0) + 1,
      createdAt: current?.createdAt || time, createdBy: current?.createdBy || actor, updatedAt: time, updatedBy: actor };
  } catch (error) { if (error instanceof ExpensesValidationError) return invalid(error); throw error; }
}
function removal(collection, id, revision, ledger) {
  const current = ledger[collection].find((entry) => entry.id === id);
  if (!current) return { status: 404, error: 'Запись не найдена.' };
  if (!Number.isSafeInteger(revision) || revision < 1 || current.revision !== revision) return { status: 409, error: 'Запись уже изменена. Обновите страницу.' };
  if (collection === 'categories' && ledger.expenses.some((entry) => entry.categoryId === id)) return { status: 409, error: 'Статья используется в расходах. Её можно архивировать.' };
  if (collection === 'contracts' && ledger.expenses.some((entry) => entry.contractId === id)) return { status: 409, error: 'Договор используется в расходах.' };
  return { id };
}
function createFileExpensesStore(directory, { getLeads = () => require('./leadsStore').getLeads() } = {}) {
  function save(collection, id, revision, values, context) {
    return withFileExpenseWrite(directory, async () => {
      const ledger = readLedger(directory); const saved = prepare(collection, id, revision, values, ledger, context);
      if (saved.status) return saved;
      if (collection === 'contracts' && !(await getLeads()).some((lead) => lead.id === saved.leadId)) return { status: 422, error: 'Связанная заявка не найдена.' };
      const index = ledger[collection].findIndex((entry) => entry.id === saved.id);
      if (index < 0) ledger[collection].push(saved); else ledger[collection][index] = saved;
      writeLedger(directory, ledger); return { id: saved.id, revision: saved.revision };
    });
  }
  function remove(collection, id, revision) {
    return withFileExpenseWrite(directory, () => {
      const ledger = readLedger(directory); const result = removal(collection, id, revision, ledger);
      if (result.status) return result;
      ledger[collection] = ledger[collection].filter((entry) => entry.id !== id); writeLedger(directory, ledger); return result;
    });
  }
  return methods({ list: (collection) => readLedger(directory)[collection], save, remove,
    ensureExpenseSchema: async () => ({ ready: true }),
    getExpenseSchemaStatus: async () => { const ledger = readLedger(directory); return { ready: true, counts: Object.fromEntries(Object.keys(tables).map((key) => [key, ledger[key].length])) }; },
    guardLeadDeletion: (leadId, callback) => withFileExpenseWrite(directory, () => readLedger(directory).contracts.some((entry) => entry.leadId === leadId)
      ? { status: 409, error: 'Заявка связана с договором и не может быть удалена.' } : callback()) });
}
function methods({ list, save, remove, ...rest }) {
  return { getExpenseCategories: () => list('categories'), getContracts: () => list('contracts'), getExpenses: () => list('expenses'),
    saveExpenseCategory: (id, revision, values, context) => save('categories', id, revision, values, context),
    saveContract: (id, revision, values, context) => save('contracts', id, revision, values, context),
    saveExpense: (id, revision, values, context) => save('expenses', id, revision, values, context),
    deleteExpenseCategory: (id, revision) => remove('categories', id, revision), deleteContract: (id, revision) => remove('contracts', id, revision),
    deleteExpense: (id, revision) => remove('expenses', id, revision), ...rest };
}
function createPostgresExpensesStore(db) {
  const ready = async (client) => (await client.query("SELECT to_regclass('top_home.expense_categories') IS NOT NULL AND to_regclass('top_home.expense_contracts') IS NOT NULL AND to_regclass('top_home.expenses') IS NOT NULL AS ready")).rows[0].ready;
  const list = async (collection, client = db) => (await client.query(`SELECT data FROM ${tables[collection]} ORDER BY data->>'createdAt', id`)).rows.map(({ data }) => data);
  async function ledger(client) { const state = empty(); for (const key of Object.keys(tables)) state[key] = await list(key, client); return state; }
  const mutate = async (work) => {
    try {
      return await db.transaction(async (client) => {
        await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '15s'");
        if (!await ready(client)) return { status: 422, error: 'Сначала выполните миграцию расходов.' };
        await client.query('LOCK TABLE expense_categories, expense_contracts, expenses IN SHARE ROW EXCLUSIVE MODE');
        return work(client, await ledger(client));
      });
    } catch (error) {
      if (error.code === '23503') return { status: 409, error: 'Связанная запись используется или больше не существует.' };
      if (error.code === '23505') return { status: 409, error: 'Запись уже существует.' };
      if (error.code === '23514') return { status: 422, error: 'Некорректная запись расходов.' };
      if (['55P03', '57014', '40001', '40P01'].includes(error.code)) return busy();
      throw error;
    }
  };
  function save(collection, id, revision, values, context) {
    return mutate(async (client, state) => {
      const saved = prepare(collection, id, revision, values, state, context); if (saved.status) return saved;
      if (collection === 'contracts' && !(await client.query('SELECT id FROM leads WHERE id = $1 FOR SHARE', [saved.leadId])).rowCount) return { status: 422, error: 'Связанная заявка не найдена.' };
      if (id) {
        const result = await client.query(`UPDATE ${tables[collection]} SET data = $2, revision = $3 WHERE id = $1 AND revision = $4`, [saved.id, saved, saved.revision, revision]);
        if (!result.rowCount) return { status: 409, error: 'Запись уже изменена.' };
      } else await client.query(`INSERT INTO ${tables[collection]} (id, data, revision) VALUES ($1, $2, $3)`, [saved.id, saved, saved.revision]);
      return { id: saved.id, revision: saved.revision };
    });
  }
  function remove(collection, id, revision) {
    return mutate(async (client, state) => {
      const result = removal(collection, id, revision, state); if (result.status) return result;
      const deleted = await client.query(`DELETE FROM ${tables[collection]} WHERE id = $1 AND revision = $2`, [id, revision]);
      return deleted.rowCount ? result : { status: 409, error: 'Запись уже изменена.' };
    });
  }
  return methods({ list: async (collection) => await ready(db) ? list(collection) : [], save, remove,
    guardLeadDeletion: (leadId, callback) => callback(),
    ensureExpenseSchema: () => db.transaction(async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '15s'");
      await client.query(fs.readFileSync(path.join(__dirname, 'expenses-schema.sql'), 'utf8')); return { ready: true };
    }),
    getExpenseSchemaStatus: async () => {
      if (!await ready(db)) return { ready: false, counts: { categories: 0, contracts: 0, expenses: 0 } };
      const counts = {}; for (const [key, table] of Object.entries(tables)) counts[key] = Number((await db.query(`SELECT COUNT(*) AS count FROM ${table}`)).rows[0].count);
      return { ready: true, counts };
    } });
}
const store = database.enabled ? createPostgresExpensesStore(database) : createFileExpensesStore(__dirname);
module.exports = { ...store, createFileExpensesStore, createPostgresExpensesStore, withFileExpenseWrite };
