const express = require('express');
const multer = require('multer');
const fs = require('node:fs/promises');
const asyncRoute = require('../middleware/asyncRoute');
const { requireAuth } = require('../middleware/auth');
const branding = require('../data/branding');
const defaultStore = require('../data/expensesStore');
const defaultLeads = require('../data/leadsStore');
const defaultFiles = require('../services/contractFiles');
const { resolveMaterialPriceActor: resolveActor } = require('../utils/materialPriceActor');

const BASE = '/admin/expenses';
const scalar = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
const revisionOf = (value) => typeof value === 'string' && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(`${value}T12:00:00Z`)) && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value;
function cents(value) {
  if (typeof value !== 'string' || !/^\d+(?:[.,]\d{1,2})?$/u.test(value)) throw new Error('Invalid expense amount');
  const [whole, fraction = ''] = value.replace(',', '.').split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
const decimal = (value) => `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
function money(value) {
  if (value === undefined || value === null || value === '') return '—';
  const amount = decimal(cents(value));
  const [whole, fraction] = amount.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '\u00a0')},${fraction} ₽`;
}
function dateLabel(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value.split('-').reverse().join('.') : '—';
}
const contractLabel = (contract) => [contract.number && `№ ${contract.number}`, contract.title].filter(Boolean).join(' — ');
const newExpense = () => ({ id: '', revision: '', date: today(), amount: '', description: '', categoryId: '', contractId: '' });
const newContract = () => ({ id: '', revision: '', number: '', title: '', signedAt: today(), amount: '', leadId: '', description: '', file: null });

function createExpensesRouter({ store = defaultStore, leadsStore = defaultLeads, fileStore = defaultFiles, actorResolver = resolveActor, countNewLeads = async () => 0 } = {}) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 20 } }).single('file');
  router.use(requireAuth, (req, res, next) => {
    if (req.session?.isAdmin !== true || req.session.adminRole !== 'superadmin') return res.sendStatus(403);
    res.locals.branding = branding;
    res.locals.isSuperadmin = true;
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  async function render(req, res, view, locals, { status = 200, error = null } = {}) {
    return res.status(status).render(`admin/${view}`, {
      error, saved: !error && req.query.saved === '1', deleted: !error && req.query.deleted === '1',
      newRequestsCount: await countNewLeads(), money, dateLabel, today: today(), ...locals,
    });
  }
  async function collections() {
    const [categories, contracts, expenses, leads] = await Promise.all([
      store.getExpenseCategories(), store.getContracts(), store.getExpenses(), leadsStore.getLeads(),
    ]);
    const leadMap = new Map(leads.map((lead) => [lead.id, lead]));
    const categoryMap = new Map(categories.map((category) => [category.id, category]));
    const contractMap = new Map(contracts.map((contract) => [contract.id, contract]));
    return {
      categories: categories.map((category) => ({ ...category, expenseCount: expenses.filter((expense) => expense.categoryId === category.id).length })),
      contracts: contracts.map((contract) => ({ ...contract,
        label: contractLabel(contract), leadName: leadMap.get(contract.leadId)?.name || 'Заявка не найдена',
        leadPhone: leadMap.get(contract.leadId)?.phone || '',
        expenseCount: expenses.filter((expense) => expense.contractId === contract.id).length,
        expenseTotal: decimal(expenses.filter((expense) => expense.contractId === contract.id).reduce((sum, expense) => sum + cents(expense.amount), 0n)),
      })),
      expenses: expenses.map((expense) => ({ ...expense, categoryTitle: categoryMap.get(expense.categoryId)?.title || 'Статья не найдена',
        contractLabel: expense.contractId ? contractLabel(contractMap.get(expense.contractId) || {}) : '',
        leadName: leadMap.get(contractMap.get(expense.contractId)?.leadId)?.name || '',
      })), leads,
    };
  }
  async function renderExpenses(req, res, options) {
    const data = await collections();
    const filters = Object.fromEntries(['q', 'categoryId', 'contractId', 'dateFrom', 'dateTo'].map((key) => [key, scalar(req.query[key])]));
    if (!options?.error && ((filters.dateFrom && !validDate(filters.dateFrom)) || (filters.dateTo && !validDate(filters.dateTo))
      || (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo))) {
      options = { status: 422, error: 'Укажите корректный период: начальная дата должна быть не позже конечной.' };
    }
    const query = filters.q.toLocaleLowerCase('ru');
    const expenses = data.expenses.filter((expense) => (!filters.categoryId || expense.categoryId === filters.categoryId)
      && (!filters.contractId || expense.contractId === filters.contractId)
      && (!filters.dateFrom || expense.date >= filters.dateFrom) && (!filters.dateTo || expense.date <= filters.dateTo)
      && (!query || [expense.description, expense.categoryTitle, expense.contractLabel, expense.leadName].join(' ').toLocaleLowerCase('ru').includes(query)))
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
    return render(req, res, 'expenses', { ...data, expenses, filters,
      total: decimal(expenses.reduce((sum, expense) => sum + cents(expense.amount), 0n)), totalCount: expenses.length }, options);
  }
  async function renderExpenseEditor(req, res, entry, options) {
    return render(req, res, 'expense-editor', { ...await collections(), entry }, options);
  }
  async function renderCategories(req, res, draft = null, options) {
    return render(req, res, 'expense-categories', { ...await collections(), draft }, options);
  }
  async function renderContracts(req, res, options) {
    const data = await collections();
    const filters = { q: scalar(req.query.q), leadId: scalar(req.query.leadId) };
    const query = filters.q.toLocaleLowerCase('ru');
    const contracts = data.contracts.filter((contract) => (!filters.leadId || contract.leadId === filters.leadId)
      && (!query || [contract.number, contract.title, contract.description, contract.leadName].join(' ').toLocaleLowerCase('ru').includes(query)))
      .sort((a, b) => b.signedAt.localeCompare(a.signedAt) || b.createdAt.localeCompare(a.createdAt));
    return render(req, res, 'expense-contracts', { ...data, contracts, filters }, options);
  }
  async function renderContractEditor(req, res, entry, options) {
    return render(req, res, 'expense-contract-editor', { ...await collections(), entry }, options);
  }
  router.get('/', asyncRoute(renderExpenses));
  router.get('/new', asyncRoute((req, res) => renderExpenseEditor(req, res, newExpense())));
  router.get('/categories', asyncRoute((req, res) => renderCategories(req, res)));
  router.get('/contracts', asyncRoute(renderContracts));
  router.get('/contracts/new', asyncRoute((req, res) => renderContractEditor(req, res, { ...newContract(), leadId: scalar(req.query.leadId) })));
  router.get('/contracts/:id/edit', asyncRoute(async (req, res) => {
    const entry = (await store.getContracts()).find((contract) => contract.id === req.params.id);
    return entry ? renderContractEditor(req, res, entry) : res.status(404).send('Договор не найден.');
  }));
  router.get('/contracts/:id/file', asyncRoute(async (req, res, next) => {
    const contract = (await store.getContracts()).find((entry) => entry.id === req.params.id);
    if (!contract?.file) return res.status(404).send('Файл договора не найден.');
    let file;
    try { file = fileStore.getContractFilePath(contract.file); if (!(await fs.stat(file)).isFile()) return res.sendStatus(404); }
    catch (error) { if (error.code === 'ENOENT' || error.status === 422) return res.status(404).send('Файл договора не найден.'); throw error; }
    res.set('X-Content-Type-Options', 'nosniff');
    res.download(file, contract.file.originalName, { cacheControl: false }, (error) => {
      if (error && !res.headersSent) { if (error.code === 'ENOENT') return res.sendStatus(404); next(error); }
    });
  }));
  router.get('/:id/edit', asyncRoute(async (req, res) => {
    const entry = (await store.getExpenses()).find((expense) => expense.id === req.params.id);
    return entry ? renderExpenseEditor(req, res, entry) : res.status(404).send('Расход не найден.');
  }));
  async function persistExpense(req, res) {
    const body = req.body || {};
    const values = { categoryId: body.categoryId, contractId: body.contractId || '', date: body.date, amount: body.amount, description: body.description || '' };
    const revision = revisionOf(body.revision);
    if (req.params.id && !revision) return renderExpenseEditor(req, res, { ...values, id: req.params.id, revision: body.revision }, { status: 422, error: 'Обновите страницу: не указана версия расхода.' });
    const result = await store.saveExpense(req.params.id, revision, values, { actor: await actorResolver(req) });
    if (result.status) return renderExpenseEditor(req, res, { ...values, id: req.params.id || '', revision: body.revision || '' }, { status: result.status, error: result.error || 'Расход не сохранён.' });
    return res.redirect(303, `${BASE}/${encodeURIComponent(result.id)}/edit?saved=1`);
  }
  router.post('/', asyncRoute(persistExpense));
  async function persistCategory(req, res) {
    const body = req.body || {};
    const draft = { id: req.params.id || '', revision: body.revision || '', title: body.title, archived: body.archived === '1' };
    const revision = revisionOf(body.revision);
    if (req.params.id && !revision) return renderCategories(req, res, draft, { status: 422, error: 'Обновите страницу: не указана версия статьи.' });
    const result = await store.saveExpenseCategory(req.params.id, revision, { title: body.title, archived: draft.archived }, { actor: await actorResolver(req) });
    if (result.status) return renderCategories(req, res, draft, { status: result.status, error: result.error || 'Статья не сохранена.' });
    return res.redirect(303, `${BASE}/categories?saved=1`);
  }
  router.post('/categories', asyncRoute(persistCategory));
  router.post('/categories/:id', asyncRoute(persistCategory));
  async function cleanupFile(file) {
    if (!file) return;
    try { await fileStore.deleteContractFile(file); }
    catch (error) { console.warn('Не удалось удалить прежний файл договора.', error.code || 'FILE_CLEANUP_FAILED'); }
  }
  async function persistContract(req, res) {
    const body = req.body || {};
    const current = req.params.id ? (await store.getContracts()).find((contract) => contract.id === req.params.id) : null;
    if (req.params.id && !current) return res.status(404).send('Договор не найден.');
    const values = { number: body.number, title: body.title, signedAt: body.signedAt, amount: body.amount || '', leadId: body.leadId, description: body.description || '' };
    const draft = { ...values, id: req.params.id || '', revision: body.revision || '', file: current?.file || null };
    const revision = revisionOf(body.revision);
    if (req.params.id && !revision) return renderContractEditor(req, res, draft, { status: 422, error: 'Обновите страницу: не указана версия договора.' });
    if (current && revision !== current.revision) return renderContractEditor(req, res, draft, { status: 409, error: 'Договор уже изменён. Обновите страницу.' });
    let uploaded;
    try {
      if (req.file) uploaded = await fileStore.saveContractFile(req.file);
      if (uploaded) values.file = uploaded;
      else if (body.removeFile === '1') values.file = null;
      const result = await store.saveContract(req.params.id, revision, values, { actor: await actorResolver(req) });
      if (result.status) {
        await cleanupFile(uploaded);
        return renderContractEditor(req, res, draft, { status: result.status, error: `${result.error || 'Договор не сохранён.'}${uploaded ? ' Повторно выберите файл договора.' : ''}` });
      }
      if (current?.file && (uploaded || values.file === null)) await cleanupFile(current.file);
      return res.redirect(303, `${BASE}/contracts/${encodeURIComponent(result.id)}/edit?saved=1`);
    } catch (error) {
      await cleanupFile(uploaded);
      if (error.status === 422) return renderContractEditor(req, res, draft, { status: 422, error: error.message });
      throw error;
    }
  }
  function contractUpload(req, res, next) {
    upload(req, res, (error) => {
      if (!error) return asyncRoute(persistContract)(req, res, next);
      (async () => {
        const current = req.params.id ? (await store.getContracts()).find((entry) => entry.id === req.params.id) : null;
        const fields = req.body || {};
        const draft = { ...newContract(), ...current, ...Object.fromEntries(['number', 'title', 'signedAt', 'amount', 'leadId', 'description', 'revision'].filter((key) => typeof fields[key] === 'string').map((key) => [key, fields[key]])) };
        return renderContractEditor(req, res, draft, { status: 422, error: 'Прикрепите один файл PDF, DOC или DOCX размером до 20 МБ.' });
      })().catch(next);
    });
  }
  router.post('/contracts', contractUpload);
  router.post('/contracts/:id', contractUpload);
  router.post('/:id/delete', asyncRoute(async (req, res) => {
    const revision = revisionOf(req.body?.revision);
    if (!revision) return renderExpenses(req, res, { status: 422, error: 'Обновите страницу: не указана версия расхода.' });
    const result = await store.deleteExpense(req.params.id, revision);
    if (result.status) return renderExpenses(req, res, { status: result.status, error: result.error || 'Расход не удалён.' });
    return res.redirect(303, `${BASE}?deleted=1`);
  }));
  router.post('/categories/:id/delete', asyncRoute(async (req, res) => {
    const revision = revisionOf(req.body?.revision);
    if (!revision) return renderCategories(req, res, null, { status: 422, error: 'Обновите страницу: не указана версия статьи.' });
    const result = await store.deleteExpenseCategory(req.params.id, revision);
    if (result.status) return renderCategories(req, res, null, { status: result.status, error: result.error || 'Статья не удалена.' });
    return res.redirect(303, `${BASE}/categories?deleted=1`);
  }));
  router.post('/contracts/:id/delete', asyncRoute(async (req, res) => {
    const current = (await store.getContracts()).find((entry) => entry.id === req.params.id);
    const revision = revisionOf(req.body?.revision);
    if (!revision) return renderContracts(req, res, { status: 422, error: 'Обновите страницу: не указана версия договора.' });
    const result = await store.deleteContract(req.params.id, revision);
    if (result.status) return renderContracts(req, res, { status: result.status, error: result.error || 'Договор не удалён.' });
    await cleanupFile(current?.file);
    return res.redirect(303, `${BASE}/contracts?deleted=1`);
  }));
  router.post('/:id', asyncRoute(persistExpense));
  return router;
}

module.exports = { createExpensesRouter, money, dateLabel };
