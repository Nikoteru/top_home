const express = require('express');
const multer = require('multer');
const path = require('node:path');
const asyncRoute = require('../middleware/asyncRoute');
const { requireAuth } = require('../middleware/auth');
const branding = require('../data/branding');
const defaultCatalogStore = require('../data/estimateCatalogStore');
const defaultUnitsStore = require('../data/estimatesStore');
const { parseEstimateCatalogWorkbook, EstimateCatalogImportError } = require('../utils/estimateCatalogImport');

const BASE = '/admin/estimate-catalog';
const emptyEntry = () => ({ id: '', revision: '', type: 'material', title: '', category: '', unitId: '', price: '', description: '', archived: false });
const searchKey = (value) => String(value || '').normalize('NFC').toLocaleLowerCase('ru').replace(/ё/g, 'е');

function createEstimateCatalogRouter({ catalogStore = defaultCatalogStore, unitsStore = defaultUnitsStore, countNewLeads = async () => 0 } = {}) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } }).single('workbook');
  router.use(requireAuth, (req, res, next) => {
    res.locals.branding = branding;
    res.locals.isSuperadmin = req.session?.adminRole === 'superadmin';
    next();
  });

  async function renderList(req, res, { status = 200, error = null } = {}) {
    const [all, units, newRequestsCount] = await Promise.all([
      catalogStore.getCatalogEntries(), unitsStore.getEstimateUnits(), countNewLeads(),
    ]);
    const filters = {
      q: typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '',
      type: ['material', 'work'].includes(req.query.type) ? req.query.type : '',
      unitId: units.some((unit) => unit.id === req.query.unitId) ? req.query.unitId : '',
      archived: ['all', '1'].includes(req.query.archived) ? req.query.archived : '',
    };
    const unitMap = new Map(units.map((unit) => [unit.id, unit]));
    const entries = all.filter((entry) => {
      if (filters.archived === '1' ? !entry.archived : filters.archived !== 'all' && entry.archived) return false;
      if (filters.type && entry.type !== filters.type) return false;
      if (filters.unitId && entry.unitId !== filters.unitId) return false;
      return !filters.q || searchKey([entry.title, entry.category, entry.description].join(' ')).includes(searchKey(filters.q));
    }).map((entry) => ({ ...entry, unit: unitMap.get(entry.unitId) || { value: '—', label: 'Единица не найдена' } }));
    const active = all.filter((entry) => !entry.archived);
    const count = (value) => typeof value === 'string' && /^\d{1,8}$/.test(value) ? Number(value) : 0;
    return res.status(status).render('admin/estimate-catalog', {
      entries, units, filters, counts: { material: active.filter((entry) => entry.type === 'material').length, work: active.filter((entry) => entry.type === 'work').length, total: active.length },
      newRequestsCount, error, saved: req.query.saved === '1',
      imported: req.query.imported === '1' ? { created: count(req.query.created), skipped: count(req.query.skipped), unitsCreated: count(req.query.unitsCreated) } : null,
    });
  }

  async function renderEditor(req, res, entry, { status = 200, error = null } = {}) {
    const [units, newRequestsCount] = await Promise.all([unitsStore.getEstimateUnits(), countNewLeads()]);
    return res.status(status).render('admin/estimate-catalog-editor', { entry: { ...emptyEntry(), ...entry }, units, newRequestsCount, error, saved: req.query.saved === '1' });
  }

  router.get('/', asyncRoute(renderList));
  router.get('/new', asyncRoute((req, res) => renderEditor(req, res, emptyEntry())));
  router.get('/:id/edit', asyncRoute(async (req, res) => {
    const entry = (await catalogStore.getCatalogEntries()).find((item) => item.id === req.params.id);
    if (!entry) return res.status(404).send('Позиция справочника не найдена.');
    return renderEditor(req, res, entry);
  }));

  router.post('/import', (req, res, next) => {
    upload(req, res, (uploadError) => {
      (async () => {
        if (uploadError) return renderList(req, res, { status: 422, error: 'Выберите один XLSX-файл размером до 8 МБ.' });
        if (!req.file || path.extname(req.file.originalname).toLowerCase() !== '.xlsx') {
          return renderList(req, res, { status: 422, error: 'Выберите файл сметы в формате XLSX.' });
        }
        let sourceName = path.basename(req.file.originalname);
        if (Array.from(sourceName).every((character) => character.charCodeAt(0) <= 255)) {
          const decoded = Buffer.from(sourceName, 'latin1').toString('utf8');
          if (!decoded.includes('\ufffd')) sourceName = decoded;
        }
        try {
          const parsed = await parseEstimateCatalogWorkbook(req.file.buffer, { sourceName });
          const result = await catalogStore.importCatalogEntries(parsed.rows, { apply: true, sourceName });
          if (result.status) return renderList(req, res, { status: result.status, error: result.errors?.[0] ? `${result.error} Строка ${result.errors[0].row}: ${result.errors[0].error}` : result.error });
          const query = new URLSearchParams({ imported: '1', created: String(result.created), skipped: String(result.skipped), unitsCreated: String(result.unitsCreated) });
          return res.redirect(303, `${BASE}?${query}`);
        } catch (error) {
          if (error instanceof EstimateCatalogImportError) return renderList(req, res, { status: 422, error: error.message });
          throw error;
        }
      })().catch(next);
    });
  });

  async function persist(req, res) {
    const body = req.body || {};
    const values = { type: body.type, title: body.title, category: body.category ?? '', unitId: body.unitId, price: typeof body.price === 'string' ? body.price.trim() : body.price, description: body.description ?? '', archived: body.archived === '1' || body.archived === true };
    let revision;
    if (req.params.id) {
      revision = typeof body.revision === 'string' && /^\d+$/.test(body.revision) ? Number(body.revision) : body.revision;
      if (!Number.isSafeInteger(revision) || revision < 1) return renderEditor(req, res, { ...values, id: req.params.id, revision: body.revision }, { status: 422, error: 'Обновите страницу: не указана версия записи.' });
    }
    const result = await catalogStore.saveCatalogEntry(req.params.id, revision, values);
    if (result.status === 404) return res.status(404).send('Позиция справочника не найдена.');
    if (result.status) return renderEditor(req, res, { ...values, id: req.params.id || '', revision: body.revision || '' }, { status: result.status, error: result.error || 'Не удалось сохранить позицию.' });
    return res.redirect(303, `${BASE}/${encodeURIComponent(result.id)}/edit?saved=1`);
  }
  router.post('/', asyncRoute(persist));
  router.post('/:id', asyncRoute(persist));
  return router;
}

module.exports = { createEstimateCatalogRouter };
