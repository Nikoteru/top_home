const express = require('express');
const multer = require('multer');
const path = require('node:path');
const asyncRoute = require('../middleware/asyncRoute');
const { requireAuth } = require('../middleware/auth');
const branding = require('../data/branding');
const defaultCatalogStore = require('../data/estimateCatalogStore');
const defaultUnitsStore = require('../data/estimatesStore');
const defaultPriceStore = require('../data/materialPriceStore');
const defaultHistoryStore = require('../data/materialPriceHistory');
const { resolveMaterialPriceActor } = require('../utils/materialPriceActor');
const { parseEstimateCatalogWorkbook, EstimateCatalogImportError } = require('../utils/estimateCatalogImport');

const BASE = '/admin/estimate-catalog';
const emptyEntry = () => ({ id: '', revision: '', type: 'material', title: '', category: '', unitId: '', price: '', description: '', archived: false, priceTracking: { enabled: true, query: '', matchTitle: '', sourceUrls: [] } });
const searchKey = (value) => String(value || '').normalize('NFC').toLocaleLowerCase('ru').replace(/ё/g, 'е');
const priceTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' }).format(date);
};
function priceSource(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? { href: url.href, label: url.hostname } : null;
  } catch { return null; }
}
function priceObservation(entry) {
  const observation = entry.priceObservation;
  if (!observation) return null;
  return { time: priceTime(observation.checkedAt || observation.updatedAt), source: priceSource(observation.sourceUrl) };
}
function latestPriceChangeDisplay(change) {
  if (!change) return null;
  const actor = change.actor;
  const author = actor?.type === 'robot' ? 'Робот обновления цен'
    : actor?.type === 'user' ? actor.username || 'Пользователь (логин не сохранён)' : 'Автор не определён';
  return { author, changedAt: change.changedAt, time: priceTime(change.changedAt) };
}

function createEstimateCatalogRouter({ catalogStore = defaultCatalogStore, unitsStore = defaultUnitsStore, priceStore = defaultPriceStore, historyStore = defaultHistoryStore, actorResolver = resolveMaterialPriceActor, countNewLeads = async () => 0 } = {}) {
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
    const visible = all.filter((entry) => {
      if (filters.archived === '1' ? !entry.archived : filters.archived !== 'all' && entry.archived) return false;
      if (filters.type && entry.type !== filters.type) return false;
      if (filters.unitId && entry.unitId !== filters.unitId) return false;
      return !filters.q || searchKey([entry.title, entry.category, entry.description].join(' ')).includes(searchKey(filters.q));
    });
    const materialIds = visible.filter(entry => entry.type === 'material').map(entry => entry.id);
    const latestChanges = materialIds.length ? await historyStore.getLatestPriceChanges(materialIds) : [];
    const changesByMaterial = new Map(latestChanges.map(change => [change.catalogId, change]));
    const entries = visible.map((entry) => ({ ...entry,
      unit: unitMap.get(entry.unitId) || { value: '—', label: 'Единица не найдена' },
      priceObservationDisplay: priceObservation(entry),
      lastPriceChangeDisplay: entry.type === 'material' ? latestPriceChangeDisplay(changesByMaterial.get(entry.id)) : null,
    }));
    const active = all.filter((entry) => !entry.archived);
    const count = (value) => typeof value === 'string' && /^\d{1,8}$/.test(value) ? Number(value) : 0;
    return res.status(status).render('admin/estimate-catalog', {
      entries, units, filters, counts: { material: active.filter((entry) => entry.type === 'material').length, work: active.filter((entry) => entry.type === 'work').length, total: active.length },
      newRequestsCount, error, saved: req.query.saved === '1',
      imported: req.query.imported === '1' ? { created: count(req.query.created), skipped: count(req.query.skipped), unitsCreated: count(req.query.unitsCreated) } : null,
    });
  }

  async function renderEditor(req, res, entry, { status = 200, error = null } = {}) {
    const [units, newRequestsCount, previousChanges, latestChanges] = await Promise.all([
      unitsStore.getEstimateUnits(), countNewLeads(),
      entry.id && entry.type === 'work' ? historyStore.getPriceHistory(entry.id, { limit: 1 }) : [],
      entry.id && entry.type === 'material' ? historyStore.getLatestPriceChanges([entry.id]) : [],
    ]);
    return res.status(status).render('admin/estimate-catalog-editor', { entry: { ...emptyEntry(), ...entry }, units, newRequestsCount, error, saved: req.query.saved === '1', priceObservationDisplay: priceObservation(entry),
      lastPriceChangeDisplay: latestPriceChangeDisplay(latestChanges[0]), hasPriceHistory: Boolean(entry.id && (entry.type === 'material' || previousChanges.length)) });
  }

  async function renderPrices(req, res, { status = 200, error = null, submitted = null } = {}) {
    const [current, runs, all, newRequestsCount] = await Promise.all([
      priceStore.getPriceSettings(), priceStore.getPriceRuns({ limit: 20 }), catalogStore.getCatalogEntries(), countNewLeads(),
    ]);
    const filters = {
      runId: runs.some((run) => run.id === req.query.runId) ? req.query.runId : '',
      catalogId: all.some((entry) => entry.id === req.query.catalogId) ? req.query.catalogId : '',
    };
    const checks = await priceStore.getPriceChecks({ runId: filters.runId || undefined, catalogId: filters.catalogId || undefined, limit: 100 });
    const titles = new Map(all.map((entry) => [entry.id, entry.title]));
    const history = checks.map((check) => ({
      ...check,
      title: check.catalogTitle || titles.get(check.catalogId) || 'Позиция удалена из справочника',
      sources: (Array.isArray(check.offers) ? check.offers : []).filter((offer) => offer && typeof offer === 'object' && !Array.isArray(offer)).map((offer) => ({
        ...offer, link: priceSource(offer.url || offer.sourceUrl),
      })),
      source: priceSource(check.sourceUrl),
    }));
    return res.status(status).render('admin/estimate-prices', {
      settings: submitted ? { ...current, ...submitted } : current, updatesEnabled: current.enabled,
      runs, history, materials: all.filter((entry) => entry.type === 'material'), filters, priceTime,
      error, saved: req.query.saved === '1', newRequestsCount,
    });
  }

  router.get('/', asyncRoute(renderList));
  router.get('/new', asyncRoute((req, res) => renderEditor(req, res, emptyEntry())));
  router.get('/prices', asyncRoute(renderPrices));
  router.post('/prices/settings', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const values = {
      enabled: body.enabled === '1' || body.enabled === true,
      model: typeof body.model === 'string' ? body.model.trim() : body.model,
      minSources: body.minSources, maxChangePercent: body.maxChangePercent,
      minPriceToMedian: body.minPriceToMedian, maxMaterialsPerRun: body.maxMaterialsPerRun,
    };
    const revision = typeof body.revision === 'string' && /^\d+$/.test(body.revision) ? Number(body.revision) : body.revision;
    if (!Number.isSafeInteger(revision) || revision < 0) return renderPrices(req, res, {
      status: 422, error: 'Обновите страницу: не указана версия настроек.', submitted: { ...values, revision: body.revision ?? '' },
    });
    const result = await priceStore.savePriceSettings(values, revision);
    if (result.status) return renderPrices(req, res, {
      status: result.status, error: result.error || (result.status === 409 ? 'Настройки уже изменены. Обновите страницу перед сохранением.' : 'Не удалось сохранить настройки.'), submitted: { ...values, revision },
    });
    return res.redirect(303, `${BASE}/prices?saved=1`);
  }));
  router.get('/:id/edit', asyncRoute(async (req, res) => {
    const entry = (await catalogStore.getCatalogEntries()).find((item) => item.id === req.params.id);
    if (!entry) return res.status(404).send('Позиция справочника не найдена.');
    return renderEditor(req, res, entry);
  }));
  router.get('/:id/history', asyncRoute(async (req, res) => {
    const entry = (await catalogStore.getCatalogEntries()).find((item) => item.id === req.params.id);
    if (!entry) return res.status(404).send('Материал не найден.');
    const before = typeof req.query.before === 'string' && req.query.before.length <= 500 ? req.query.before : '';
    const [page, newRequestsCount, checks] = await Promise.all([
      historyStore.getPriceHistory(entry.id, { limit: 51, before: before || undefined }), countNewLeads(),
      priceStore.getPriceChecks({ catalogId: entry.id, limit: 1 }),
    ]);
    if (entry.type !== 'material' && !page.length) {
      const previousChanges = before ? await historyStore.getPriceHistory(entry.id, { limit: 1 }) : [];
      if (!previousChanges.length) return res.status(404).send('История цены не найдена.');
    }
    const history = page.slice(0, 50).map((change) => {
      const source = priceSource(change.sourceUrl);
      return { ...change, source: source?.href.startsWith('https://') ? source : null };
    });
    const last = history.at(-1);
    return res.render('admin/estimate-material-price-history', {
      entry, history, before, priceTime, newRequestsCount, latestCheck: checks[0] || null,
      nextBefore: page.length > 50 && last ? `${last.changedAt}|${last.id}` : null,
    });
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
          const result = await catalogStore.importCatalogEntries(parsed.rows, { apply: true, sourceName, actor: await actorResolver(req) });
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
    if (body.priceTrackingPresented === '1' || ['priceTrackingEnabled', 'priceTrackingQuery', 'priceTrackingMatchTitle', 'priceTrackingSourceUrls', 'priceTrackingPackageQuantity', 'priceTrackingAllowAnyDimensions', 'priceTrackingCoverageM2PerLitre', 'priceTrackingPackageSizeValue'].some((key) => Object.hasOwn(body, key))) {
      values.priceTracking = body.type === 'material' ? {
        enabled: body.priceTrackingEnabled === '1' || body.priceTrackingEnabled === true,
        query: typeof body.priceTrackingQuery === 'string' ? body.priceTrackingQuery.trim() : '',
        ...(Object.hasOwn(body, 'priceTrackingMatchTitle') ? { matchTitle: typeof body.priceTrackingMatchTitle === 'string' ? body.priceTrackingMatchTitle.trim() : body.priceTrackingMatchTitle } : {}),
        ...(Object.hasOwn(body, 'priceTrackingPackageQuantity') ? { packageQuantity: body.priceTrackingPackageQuantity } : {}),
        ...(body.priceTrackingDimensionsPresented === '1' || Object.hasOwn(body, 'priceTrackingAllowAnyDimensions') ? { allowAnyDimensions: body.priceTrackingAllowAnyDimensions === '1' || body.priceTrackingAllowAnyDimensions === true } : {}),
        ...(Object.hasOwn(body, 'priceTrackingCoverageM2PerLitre') ? { coverageM2PerLitre: body.priceTrackingCoverageM2PerLitre,
          coatingLayers: body.priceTrackingCoatingLayers, coverageSourceUrl: body.priceTrackingCoverageSourceUrl } : {}),
        ...(Object.hasOwn(body, 'priceTrackingPackageSizeValue') ? { packageSizeValue: body.priceTrackingPackageSizeValue,
          packageSizeUnits: Array.isArray(body.priceTrackingPackageSizeUnits) ? body.priceTrackingPackageSizeUnits : typeof body.priceTrackingPackageSizeUnits === 'string' ? [body.priceTrackingPackageSizeUnits] : [] } : {}),
        sourceUrls: typeof body.priceTrackingSourceUrls === 'string' ? body.priceTrackingSourceUrls.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean) : [],
      } : { enabled: false, query: '', matchTitle: '', sourceUrls: [] };
    }
    let revision;
    if (req.params.id) {
      revision = typeof body.revision === 'string' && /^\d+$/.test(body.revision) ? Number(body.revision) : body.revision;
      if (!Number.isSafeInteger(revision) || revision < 1) return renderEditor(req, res, { ...values, id: req.params.id, revision: body.revision }, { status: 422, error: 'Обновите страницу: не указана версия записи.' });
    }
    const result = await catalogStore.saveCatalogEntry(req.params.id, revision, values, { actor: await actorResolver(req) });
    if (result.status === 404) return res.status(404).send('Позиция справочника не найдена.');
    if (result.status) return renderEditor(req, res, { ...values, id: req.params.id || '', revision: body.revision || '' }, { status: result.status, error: result.error || 'Не удалось сохранить позицию.' });
    return res.redirect(303, `${BASE}/${encodeURIComponent(result.id)}/edit?saved=1`);
  }
  router.post('/', asyncRoute(persist));
  router.post('/:id', asyncRoute(persist));
  return router;
}

module.exports = { createEstimateCatalogRouter };
