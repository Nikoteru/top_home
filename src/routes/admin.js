const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const rateLimit = require('express-rate-limit');
const asyncRoute = require('../middleware/asyncRoute');
const { ADMIN_SESSION_COOKIE } = require('../middleware/adminSession');
const { getContent, saveContent } = require('../data/store');
const { DEFAULT_HOME_HEADINGS, getHomeHeadings } = require('../data/homeHeadings');
const { MATERIAL_TYPES, getOptionMaterial, isWallBlock } = require('../data/projectMaterialTypes');
const branding = require('../data/branding');
const { getHomePage } = require('../utils/homePage');
const { getOfficeContacts, normalizeOfficeContacts, OfficeContactsValidationError } = require('../utils/officeContacts');
const { getLeads, addLead, updateLeadStatus, updateLeadComment, deleteLead } = require('../data/leadsStore');
const { normalizeManualRequest, manualRequestDraft, ManualRequestValidationError } = require('../utils/manualRequest');
const { resolveMaterialPriceActor: resolveRequestAuthor } = require('../utils/materialPriceActor');
const { getAdmin, verifyLogin, updateCredentials, updateProfile } = require('../data/adminStore');
const {
  getEstimates, saveEstimate, deleteEstimate, getEstimateRuns, saveEstimateRun, getEstimateUnits, saveEstimateUnit,
} = require('../data/estimatesStore');
const estimateCatalogStore = require('../data/estimateCatalogStore');
const {
  EstimateValidationError, normalizeEstimateUnit, normalizeEstimateTemplate, asEstimateTemplate, copyEstimateTemplate,
  getEstimateEditorDraft, normalizeEstimateRun,
} = require('../utils/estimates');
const { normalizeEstimateRunSheet, hasEstimateRunRowChanges } = require('../utils/estimateRunSheet');
const { prepareEstimateRunPrices } = require('../utils/estimateRunPrices');
const { buildEstimateWorkbook } = require('../utils/estimateWorkbook');
const { buildProjectPdf } = require('../utils/projectPresentation');
const { formatTotal } = require('../../public/js/estimate-totals');
const { isBaseCell } = require('../../public/js/estimate-formulas');
const { requireAuth } = require('../middleware/auth');
const { ADMIN_ROLES, adminRole, adminLandingPath, restrictAdminAccess } = require('../middleware/adminAccess');
const { sameOrigin, equal } = require('../middleware/supportChatIdentity');
const { ICONS, DEFAULT_ICON } = require('../data/calcIcons');
const { normalizeHouseParameters, getHouseParameterFields } = require('../utils/houseParameters');
const { DEFAULT_PROJECT_COVER, projectMedia, portfolioMedia, stageGallery } = require('../utils/publicMedia');
const { normalizeProjectPhotoSeasons } = require('../utils/projectPhotoSeasons');
const {
  HouseInclusionsError, getHouseInclusions, normalizeHouseInclusions, updateHouseInclusionStage,
} = require('../utils/houseInclusions');

const STATUS_LABELS = { new: 'Новая', completed: 'Выполнена', rejected: 'Отклонена' };
const ESTIMATE_TEMPLATE_CHANGED = 'Шаблон изменился. Откройте смету по актуальной версии шаблона.';
const ESTIMATE_TEMPLATE_DUPLICATE = 'Шаблон с таким названием уже существует.';

const UPLOAD_DIR = path.join(__dirname, '..', '..', 'public', 'uploads');
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

// Не даём подбирать пароль администратора перебором: 10 попыток за 15 минут с одного IP.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много попыток входа. Попробуйте снова через 15 минут.' },
});

// Удаляет файл картинки, только если он был загружен через админку
// (лежит в /uploads) — картинки-заглушки из /images трогать нельзя.
// Дополнительно проверяем, что итоговый путь не убежал за пределы public/
// через "../" — сейчас imagePath всегда приходит из наших же данных, но
// это дешёвая защита на случай, если логика когда-нибудь изменится.
function deleteUploadedImage(imagePath) {
  if (typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) return;
  const filePath = path.join(PUBLIC_DIR, imagePath);
  if (!filePath.startsWith(UPLOAD_DIR + path.sep)) return;
  fs.unlink(filePath, () => {}); // не страшно, если файла уже нет
}

function nextHouseId(houses) {
  return houses.reduce((max, h) => Math.max(max, Number(h.id) || 0), 0) + 1;
}

function attachmentName(prefix, title, extension, suffix = '') {
  const safeTitle = Array.from(title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 100).join('').trim();
  return `${prefix} — ${Buffer.from(safeTitle).toString('utf8')}${suffix}.${extension}`;
}

const exportDateFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function exportDateTime(date) {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    exportDateFormat.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return `${year}-${month}-${day}_${hour}-${minute}-${second}`;
}

// Характеристики дома редактируются одним textarea — по строке на пункт,
// в формате "Метка: Значение". Так проще, чем городить динамическую форму.
function parseSpecs(text) {
  if (!text) return [];
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf(':');
      if (idx === -1) return { label: line, value: '' };
      return { label: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
    })
    .filter((spec) => spec.label);
}

function serializeSpecs(specs) {
  if (!specs || !specs.length) return '';
  return specs.map((s) => `${s.label}: ${s.value}`).join('\n');
}

const router = express.Router();

router.use((req, res, next) => {
  res.locals.branding = branding;
  res.locals.isSuperadmin = req.session?.isAdmin === true && req.session.adminRole === 'superadmin';
  res.locals.isRequestsManager = adminRole(req.session) === 'manager';
  res.locals.chatAllowed = require('./supportChat').canUseSupportChat(req.session);
  next();
});

router.use(restrictAdminAccess);

router.use('/estimate-catalog', require('./estimateCatalogAdmin').createEstimateCatalogRouter({ countNewLeads }));
router.use('/expenses', require('./expensesAdmin').createExpensesRouter({ countNewLeads }));
router.use('/support-chat', require('./supportChat').createAdminSupportChatRouter({ countNewLeads }));

router.use('/estimates', requireAuth, (req, res, next) => {
  const isUnitUpdate = req.method === 'POST' && /^\/units(?:\/[^/]+)?\/?$/.test(req.path);
  if (!res.locals.isSuperadmin && !isUnitUpdate) return res.sendStatus(403);
  next();
});

async function renderEstimateList(res, templates, { status = 200, copyError = null, deleteError = null, deleted = false } = {}) {
  const estimates = templates.map(({ id, title, revision }) => ({ id, title, revision }));
  return res.status(status).render('admin/estimates', { estimates, copyError, deleteError, deleted, newRequestsCount: await countNewLeads() });
}

router.get('/estimates', asyncRoute(async (req, res) => {
  return renderEstimateList(res, await getEstimates(), { deleted: req.query.deleted === '1' });
}));

async function renderEstimateEditor(req, res, estimate) {
  const constructionStages = (await getContent()).stages || [];
  const [catalogEntries, estimateUnits] = await Promise.all([
    estimateCatalogStore.getCatalogEntries(), getEstimateUnits(),
  ]);
  res.render('admin/estimate-editor', {
    estimate: getEstimateEditorDraft(estimate, constructionStages, { catalogEntries, estimateUnits }),
    constructionStages,
    estimateUnits,
    catalogEntries,
    saved: req.query.saved === '1',
    newRequestsCount: await countNewLeads(),
  });
}

router.get('/estimates/new', asyncRoute(async (req, res) => {
  return renderEstimateEditor(req, res, { title: '', stages: [] });
}));

router.get('/estimates/:id', asyncRoute(async (req, res) => {
  const estimate = (await getEstimates()).find((entry) => entry.id === req.params.id);
  if (!estimate) return res.sendStatus(404);
  return renderEstimateEditor(req, res, estimate);
}));

async function persistEstimate(req, res) {
  const existing = req.params.id && (await getEstimates()).find((estimate) => estimate.id === req.params.id);
  if (req.params.id && !existing) return res.status(404).json({ error: 'Шаблон не найден.' });
  let values;
  try {
    const [content, catalogEntries, estimateUnits] = await Promise.all([
      getContent(), estimateCatalogStore.getCatalogEntries(), getEstimateUnits(),
    ]);
    values = normalizeEstimateTemplate(req.body, existing, content.stages || [], { catalogEntries, estimateUnits });
  } catch (error) {
    if (!(error instanceof EstimateValidationError)) throw error;
    return res.status(422).json({ error: error.message });
  }

  const result = await saveEstimate(req.params.id, req.body.revision, values);
  if (result.status === 404) return res.status(404).json({ error: 'Шаблон не найден.' });
  if (result.duplicateTitle) {
    return res.status(409).json({ error: ESTIMATE_TEMPLATE_DUPLICATE });
  }
  if (result.status === 409) {
    return res.status(409).json({
      error: 'Шаблон уже изменён в другой вкладке. Откройте актуальную версию перед повторным сохранением.',
    });
  }
  res.status(req.params.id ? 200 : 201).json({ url: `/admin/estimates/${result.id}?saved=1` });
}

async function persistEstimateCopy(req, res) {
  const templates = await getEstimates();
  const source = templates.find((template) => template.id === req.params.id);
  if (!source) return res.sendStatus(404);

  const title = typeof req.body?.title === 'string' ? req.body.title : '';
  let values;
  try {
    values = copyEstimateTemplate(source, title);
  } catch (error) {
    if (!(error instanceof EstimateValidationError)) throw error;
    return renderEstimateList(res, templates, { status: 422, copyError: { id: source.id, title, message: error.message } });
  }

  const result = await saveEstimate(undefined, undefined, values);
  if (result.duplicateTitle) {
    return renderEstimateList(res, templates, {
      status: 409,
      copyError: { id: source.id, title, message: ESTIMATE_TEMPLATE_DUPLICATE },
    });
  }
  return res.redirect(303, `/admin/estimates/${result.id}?saved=1`);
}

async function persistEstimateUnit(req, res) {
  let unit;
  try {
    unit = normalizeEstimateUnit(req.body);
  } catch (error) {
    if (!(error instanceof EstimateValidationError)) throw error;
    return renderPageError(req, res, 'calculatorDirectory', error.message);
  }
  const status = await saveEstimateUnit(req.params.id, unit);
  if (status === 404) return res.sendStatus(404);
  if (status === 409) return renderPageError(req, res, 'calculatorDirectory', 'Такое обозначение уже есть в справочнике.');
  res.redirect('/admin/calculator/directory?saved=1#estimate-units');
}

async function removeEstimate(req, res) {
  const supplied = req.body?.revision;
  const revision = typeof supplied === 'string' && /^[1-9]\d*$/.test(supplied) ? Number(supplied) : supplied;
  let result;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    result = { status: 422, message: 'Не указана версия шаблона. Обновите страницу перед удалением.' };
  } else {
    result = await deleteEstimate(req.params.id, revision);
  }
  if (result.status) {
    const message = result.message || (result.status === 404 ? 'Шаблон не найден.'
      : 'Шаблон уже изменён в другой вкладке. Проверьте актуальную версию перед удалением.');
    return renderEstimateList(res, await getEstimates(), {
      status: result.status, deleteError: { id: req.params.id, message },
    });
  }
  return res.redirect(303, '/admin/estimates?deleted=1');
}

router.post('/estimates/units', asyncRoute(persistEstimateUnit));
router.post('/estimates/units/:id', asyncRoute(persistEstimateUnit));
router.post('/estimates/:id/copy', asyncRoute(persistEstimateCopy));
router.post('/estimates/:id/delete', asyncRoute(removeEstimate));
router.post('/estimates', asyncRoute(persistEstimate));
router.post('/estimates/:id', asyncRoute(persistEstimate));

router.use('/estimate-runs', requireAuth);

router.get('/estimate-runs', asyncRoute(async (req, res) => {
  const templates = (await getEstimates()).map(({ id, title }) => ({ id, title }));
  const runs = (await getEstimateRuns()).map(({ id, title, totalCents }) => ({
    id, title, total: formatTotal(BigInt(totalCents)),
  }));
  res.render('admin/estimate-runs', { templates, runs, newRequestsCount: await countNewLeads() });
}));

async function renderEstimateRun(req, res, template, run) {
  const [catalogEntries, estimateUnits] = await Promise.all([
    estimateCatalogStore.getCatalogEntries(), getEstimateUnits(),
  ]);
  const { entries } = prepareEstimateRunPrices(template, run.entries || {}, { catalogEntries, estimateUnits });
  res.render('admin/estimate-run-editor', {
    template,
    run: { ...run, entries },
    catalogEntries,
    estimateUnits,
    isBaseCell,
    saved: req.query.saved === '1',
    newRequestsCount: await countNewLeads(),
  });
}

router.get('/estimate-runs/new', asyncRoute(async (req, res) => {
  const template = (await getEstimates()).find((entry) => entry.id === req.query.template);
  if (!template) return res.sendStatus(404);
  const prepared = asEstimateTemplate(template);
  return renderEstimateRun(req, res, prepared, { title: '', entries: {} });
}));

router.get('/estimate-runs/:id/export.xlsx', async (req, res, next) => {
  try {
    const run = (await getEstimateRuns()).find((entry) => entry.id === req.params.id);
    if (!run) return res.sendStatus(404);
    const workbook = buildEstimateWorkbook(run, { includeAppendices: true });
    const buffer = await workbook.xlsx.writeBuffer();
    res.set('Cache-Control', 'private, no-store');
    res.attachment(attachmentName('Смета', run.title, 'xlsx', ` — ${exportDateTime(new Date())}`));
    return res.send(buffer);
  } catch (error) {
    return next(error);
  }
});

router.get('/estimate-runs/:id', asyncRoute(async (req, res) => {
  const run = (await getEstimateRuns()).find((entry) => entry.id === req.params.id);
  if (!run) return res.sendStatus(404);
  return renderEstimateRun(req, res, run.template, run);
}));

async function persistEstimateRun(req, res) {
  const draft = req.body;
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    return res.status(422).json({ error: 'Проверьте структуру данных сметы.' });
  }
  const allowedFields = req.params.id
    ? ['title', 'entries', 'revision', 'sheet']
    : ['title', 'entries', 'templateId', 'templateRevision', 'sheet'];
  if (Object.keys(draft).some((field) => !allowedFields.includes(field))) {
    return res.status(422).json({ error: 'В расчёте можно менять название, строки, формулы и значения ячеек.' });
  }

  const existing = req.params.id && (await getEstimateRuns()).find((entry) => entry.id === req.params.id);
  if (req.params.id && !existing) return res.status(404).json({ error: 'Смета не найдена.' });
  const template = existing?.template || (await getEstimates()).find((entry) => entry.id === draft.templateId);
  if (!template) return res.status(404).json({ error: 'Шаблон не найден.' });
  if (!existing && template.revision !== draft.templateRevision) {
    return res.status(409).json({ error: ESTIMATE_TEMPLATE_CHANGED });
  }

  let values;
  try {
    const source = asEstimateTemplate(template);
    let prepared = source;
    if (Object.hasOwn(draft, 'sheet')) {
      const [catalogEntries, estimateUnits] = await Promise.all([
        estimateCatalogStore.getCatalogEntries(), getEstimateUnits(),
      ]);
      prepared = normalizeEstimateRunSheet(draft.sheet, prepared, { catalogEntries, estimateUnits });
    }
    values = {
      template: prepared,
      ...normalizeEstimateRun(draft, prepared),
      ...((existing?.customRows === true || hasEstimateRunRowChanges(source, prepared)) && { customRows: true }),
      ...(existing?.referencePaymentSchedule && { referencePaymentSchedule: existing.referencePaymentSchedule }),
      ...(existing?.referenceConstructionSchedule && { referenceConstructionSchedule: existing.referenceConstructionSchedule }),
      ...(existing?.referenceProfit && { referenceProfit: existing.referenceProfit }),
    };
  } catch (error) {
    if (!(error instanceof EstimateValidationError)) throw error;
    return res.status(422).json({ error: error.message });
  }

  const result = await saveEstimateRun(req.params.id, draft.revision, values);
  if (result.templateMissing) return res.status(404).json({ error: 'Шаблон не найден.' });
  if (result.templateChanged) return res.status(409).json({ error: ESTIMATE_TEMPLATE_CHANGED });
  if (result.status === 404) return res.status(404).json({ error: 'Смета не найдена.' });
  if (result.duplicateTitle) {
    return res.status(409).json({ error: 'Расчёт с таким названием уже существует.' });
  }
  if (result.status === 409) return res.status(409).json({ error: 'Смета уже изменена в другой вкладке.' });
  res.status(req.params.id ? 200 : 201).json({ url: `/admin/estimate-runs/${result.id}?saved=1` });
}

router.post('/estimate-runs', asyncRoute(persistEstimateRun));
router.post('/estimate-runs/:id', asyncRoute(persistEstimateRun));

// Расширение сохранённого файла берём из проверенного MIME-типа, а не из
// имени файла, которое прислал браузер — оно полностью подконтрольно
// пользователю и его нельзя использовать напрямую (иначе можно было бы,
// подделав заголовок Content-Type, сохранить .html-файл под видом фото и
// получить его же обратно по прямой ссылке из /uploads).
// SVG сюда намеренно не входит: SVG может содержать <script> и выполнится,
// если кто-то откроет файл по прямой ссылке — а фото домов должны быть
// растровыми, так что этим ничем не жертвуем.
const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const ALLOWED_TYPES = new Set(Object.keys(MIME_TO_EXT));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = MIME_TO_EXT[file.mimetype] || '';
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 МБ на файл
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_TYPES.has(file.mimetype)) {
      return cb(new Error('Разрешены только изображения (jpg, png, webp, gif)'));
    }
    cb(null, true);
  },
});

function withUpload(middleware, handler) {
  return asyncRoute(async (req, res) => {
    try {
      const error = await new Promise((resolve) => middleware(req, res, resolve));
      await handler(req, res, error);
    } finally {
      if (!res.headersSent || res.statusCode >= 400) {
        const files = req.file ? [req.file] : req.files || [];
        for (const file of files) deleteUploadedImage(`/uploads/${file.filename}`);
      }
    }
  });
}

// ---- Вход / выход ----

router.get('/login', (req, res) => {
  if (req.session.isAdmin) return res.redirect(adminRole(req.session) === 'manager' ? '/admin/requests' : '/admin');
  res.render('admin/login', { error: null });
});

router.post('/login', loginLimiter, asyncRoute(async (req, res, next) => {
  const { username, password } = req.body;
  const role = await verifyLogin(username, password);
  if (ADMIN_ROLES.includes(role)) {
    const redirectTo = role === 'manager' ? '/admin/requests' : req.session.redirectTo || '/admin';
    return req.session.regenerate((error) => {
      if (error) return next(error);
      req.session.isAdmin = true;
      req.session.adminRole = role;
      req.session.adminUsername = username;
      req.session.save((saveError) => {
        if (saveError) return next(saveError);
        res.redirect(redirectTo);
      });
    });
  }
  res.status(401).render('admin/login', { error: 'Неверный логин или пароль' });
}));

router.post('/logout', (req, res, next) => {
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie(ADMIN_SESSION_COOKIE, { path: '/' });
    res.redirect('/admin/login');
  });
});

// ---- Панель управления (всё, что ниже, требует входа) ----

async function countNewLeads() {
  return (await getLeads()).filter((l) => l.status === 'new').length;
}

// Админка разбита на страницы по блокам сайта. Для каждой страницы —
// свой шаблон и подпись в меню; /admin ведёт на «Проекты».
const CONTENT_PAGES = {
  houses: 'admin/houses',
  home: 'admin/home',
  contacts: 'admin/contacts',
  portfolio: 'admin/portfolio',
  stages: 'admin/stages',
  calculator: 'admin/calculator',
  calculatorDirectory: 'admin/calculator-directory',
};

async function renderContentPage(req, res, page, { error = null, status = 200 } = {}) {
  const content = await getContent();
  if (page === 'houses' && !req.session.housePhotoCsrfToken) req.session.housePhotoCsrfToken = crypto.randomBytes(32).toString('base64url');
  res.status(status).render(CONTENT_PAGES[page], {
    content,
    estimateUnits: page === 'calculatorDirectory' ? await getEstimateUnits() : [],
    estimateRuns: page === 'houses' ? (await getEstimateRuns()).map(({ id, title }) => ({ id, title })) : [],
    homepage: page === 'home' ? getHomePage(content) : null,
    ...(page === 'calculatorDirectory' ? { materialTypes: MATERIAL_TYPES, getOptionMaterial, isWallBlock } : {}),
    ...(page === 'contacts' ? { officeContacts: getOfficeContacts(content) } : {}),
    saved: !error && req.query.saved === '1',
    error,
    newRequestsCount: await countNewLeads(),
    icons: ICONS,
    getHouseParameterFields,
    projectMedia,
    portfolioMedia,
    stageGallery,
    housePhotoCsrfToken: page === 'houses' ? req.session.housePhotoCsrfToken : undefined,
  });
}

router.get('/', requireAuth, (req, res) => res.redirect(adminLandingPath(req.session)));
router.get('/houses', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'houses')));
router.get('/home', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'home')));
router.post('/home/headings', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const current = getHomeHeadings(content);
  const existingFields = new Set(['advantages', 'projects', 'request']);
  const headings = Object.entries(DEFAULT_HOME_HEADINGS).map(([key]) => {
    const value = req.body?.[key];
    // Формы, открытые до появления новых блоков, присылают три поля.
    if (value === undefined && !existingFields.has(key)) return [key, current[key]];
    return [key, typeof value === 'string' ? value.trim() : ''];
  });
  if (headings.some(([, value]) => !value)) {
    return renderPageError(req, res, 'home', 'Заполните все заголовки блоков.');
  }

  content.homeHeadings = Object.fromEntries(headings);
  await saveContent(content);
  res.redirect('/admin/home?saved=1');
}));
router.post('/home/design', requireAuth, withUpload(upload.single('image'), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'home', err.message);

  const text = req.body?.text;
  const newImage = req.file ? `/uploads/${req.file.filename}` : null;
  if (typeof text !== 'string') {
    return renderPageError(req, res, 'home', 'Проверьте текст блока проектирования.');
  }

  const content = await getContent();
  const previousImage = content.homeDesign?.image;
  content.homeDesign = { ...content.homeDesign, text: text.trim() };
  if (newImage) content.homeDesign.image = newImage;
  await saveContent(content);
  if (newImage) deleteUploadedImage(previousImage);
  res.redirect('/admin/home?saved=1');
}));
router.get('/contacts', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'contacts')));
router.get('/portfolio', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'portfolio')));
router.get('/stages', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'stages')));
router.get('/calculator', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'calculator')));
router.get('/calculator/directory', requireAuth, asyncRoute((req, res) => renderContentPage(req, res, 'calculatorDirectory')));

// ---- Обращения (заявки с формы на сайте) ----

async function renderRequests(req, res, { status = 200, error = null } = {}) {
  const leads = await getLeads();
  const contracts = res.locals.isSuperadmin ? await require('../data/expensesStore').getContracts() : [];
  res.status(status).render('admin/requests', {
    leads,
    contracts,
    error,
    added: !error && req.query.added === '1',
    newRequestsCount: leads.filter((lead) => lead.status === 'new').length,
  });
}
router.get('/requests', requireAuth, asyncRoute(renderRequests));

async function renderNewRequest(req, res, draft = manualRequestDraft(), { status = 200, error = null } = {}) {
  return res.status(status).render('admin/request-new', { draft, error, newRequestsCount: await countNewLeads() });
}
router.get('/requests/new', requireAuth, asyncRoute((req, res) => renderNewRequest(req, res)));
router.post('/requests', requireAuth, asyncRoute(async (req, res) => {
  let values;
  try { values = normalizeManualRequest(req.body); }
  catch (error) {
    if (!(error instanceof ManualRequestValidationError)) throw error;
    return renderNewRequest(req, res, manualRequestDraft(req.body), { status: 422, error: error.message });
  }
  const lead = await addLead(values, { source: 'manual', actor: await resolveRequestAuthor(req) });
  return res.redirect(303, `/admin/requests?added=1#request-${encodeURIComponent(lead.id)}`);
}));

router.post('/requests/:id/status', requireAuth, asyncRoute(async (req, res) => {
  const { status } = req.body;
  await updateLeadStatus(req.params.id, status);
  res.redirect('/admin/requests');
}));

router.post('/requests/:id/comment', requireAuth, asyncRoute(async (req, res) => {
  const { comment } = req.body;
  await updateLeadComment(req.params.id, (comment || '').trim());
  res.redirect('/admin/requests');
}));

router.post('/requests/:id/delete', requireAuth, asyncRoute(async (req, res) => {
  const result = await deleteLead(req.params.id);
  if (result?.status) return renderRequests(req, res, { status: result.status, error: result.error });
  res.redirect('/admin/requests');
}));

// Выгрузка всех обращений в Excel (.xlsx)
// Express 4 не ловит отклонённые промисы сам — оборачиваем в try/catch
// и передаём ошибку дальше через next(), иначе она уйдёт "в никуда".
router.get('/requests/export.xlsx', requireAuth, async (req, res, next) => {
  try {
    const leads = await getLeads();

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Обращения');
    sheet.columns = [
      { header: 'Дата', key: 'date', width: 20 },
      { header: 'Имя', key: 'name', width: 24 },
      { header: 'Телефон', key: 'phone', width: 20 },
      { header: 'E-mail', key: 'email', width: 26 },
      { header: 'Статус', key: 'status', width: 16 },
      { header: 'Комментарий', key: 'comment', width: 40 },
      { header: 'Параметры подбора проекта', key: 'details', width: 60 },
    ];
    sheet.getRow(1).font = { bold: true };

    leads.forEach((lead) => {
      sheet.addRow({
        date: new Date(lead.createdAt).toLocaleString('ru-RU'),
        name: lead.name,
        phone: lead.phone || '',
        email: lead.email || '',
        status: STATUS_LABELS[lead.status] || lead.status,
        comment: lead.comment || '',
        details: lead.details || '',
      });
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `Обращения-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ---- Настройки: смена логина и пароля администратора ----

async function renderSettings(req, res, { status = 200, error = null, profileError = null, displayName } = {}) {
  const admin = await getAdmin(adminRole(req.session));
  if (!admin) return res.status(404).send('Учётная запись не найдена.');
  if (!req.session.profileCsrfToken) req.session.profileCsrfToken = crypto.randomBytes(32).toString('base64url');
  return res.status(status).render('admin/settings', {
    username: admin.username,
    displayName: displayName === undefined ? admin.displayName || '' : displayName,
    profileCsrfToken: req.session.profileCsrfToken,
    error, profileError,
    saved: !error && !profileError && req.query.saved === '1',
    profileSaved: !error && !profileError && req.query.profileSaved === '1',
    newRequestsCount: await countNewLeads(),
  });
}
router.get('/settings', requireAuth, asyncRoute(renderSettings));

router.post('/settings/profile', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  if (!equal(req.body?.csrfToken, req.session.profileCsrfToken)) return res.status(403).send('Обновите страницу настроек перед сохранением.');
  const result = await updateProfile(adminRole(req.session), { displayName: req.body?.displayName });
  if (result.status) return renderSettings(req, res, { status: result.status, profileError: result.error,
    displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : '' });
  return res.redirect(303, '/admin/settings?profileSaved=1');
}));

router.post('/settings/credentials', requireAuth, asyncRoute(async (req, res) => {
  const { currentPassword, newUsername, newPassword, newPasswordConfirm } = req.body;
  const role = req.session.adminRole || 'admin';
  const admin = await getAdmin(role);

  async function fail(message) {
    return renderSettings(req, res, { status: 400, error: message });
  }

  if (await verifyLogin(admin.username, currentPassword) !== role) {
    return fail('Текущий пароль указан неверно');
  }
  if (typeof newUsername !== 'string' || !newUsername.trim()) {
    return fail('Логин не может быть пустым');
  }
  const wantsPasswordChange = newPassword || newPasswordConfirm;
  if (wantsPasswordChange) {
    if (typeof newPassword !== 'string' || newPassword !== newPasswordConfirm) {
      return fail('Новый пароль и подтверждение не совпадают');
    }
    if (newPassword.length < 8) {
      return fail('Новый пароль должен быть не короче 8 символов');
    }
  }

  const updated = await updateCredentials(role, {
    username: newUsername,
    password: wantsPasswordChange ? newPassword : undefined,
    currentPassword,
  });
  if (updated === 'invalid-current-password') return fail('Текущий пароль указан неверно');
  if (!updated) return fail('Этот логин уже занят');
  req.session.adminUsername = newUsername.trim();
  res.redirect('/admin/settings?saved=1');
}));

// Загрузка/замена картинки hero-баннера
router.post('/hero', requireAuth, withUpload(upload.single('image'), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'home', err.message);

  const { title, subtitle } = req.body;
  if (!title || !title.trim()) {
    return renderPageError(req, res, 'home', 'Заголовок не может быть пустым');
  }

  const content = await getContent();
  content.hero.title = title.trim();
  content.hero.subtitle = (subtitle || '').trim();
  const previousImage = content.hero.image;
  if (req.file) {
    content.hero.image = `/uploads/${req.file.filename}`;
  }

  await saveContent(content);
  if (req.file) deleteUploadedImage(previousImage);
  res.redirect('/admin/home?saved=1');
}));

// Правка одного пункта блока «Преимущества» (текст + картинка)
router.post('/advantage/:id', requireAuth, withUpload(upload.single('image'), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'home', err.message);

  const content = await getContent();
  const advantage = content.advantages.find((a) => String(a.id) === req.params.id);
  if (!advantage) return renderPageError(req, res, 'home', 'Пункт преимуществ не найден');

  const { title, text } = req.body;
  if (title) advantage.title = title;
  if (text) advantage.text = text;
  const previousImage = advantage.image;
  if (req.file) {
    advantage.image = `/uploads/${req.file.filename}`;
  }

  await saveContent(content);
  if (req.file) deleteUploadedImage(previousImage);
  res.redirect('/admin/home?saved=1');
}));

// Контакты офиса, карта, маршруты и реквизиты физического лица.
router.post('/contacts', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  try {
    content.contacts = normalizeOfficeContacts(req.body, content.contacts);
  } catch (error) {
    if (!(error instanceof OfficeContactsValidationError)) throw error;
    return renderPageError(req, res, 'contacts', error.message);
  }
  await saveContent(content);
  res.redirect('/admin/contacts?saved=1');
}));

async function isValidEstimateRunSelection(id) {
  return id === undefined || id === ''
    || (typeof id === 'string' && (await getEstimateRuns()).some((run) => run.id === id));
}

function setHouseEstimateRun(house, id) {
  if (id === '') delete house.estimateRunId;
  else if (id !== undefined) house.estimateRunId = id;
}

router.get('/house/:id/presentation.zip', requireAuth, async (req, res, next) => {
  try {
    const content = await getContent();
    const house = content.houses.find((entry) => String(entry.id) === req.params.id);
    if (!house) return res.sendStatus(404);

    const run = house.estimateRunId && (await getEstimateRuns()).find((entry) => entry.id === house.estimateRunId);
    if (house.estimateRunId && !run) {
      return await renderContentPage(req, res, 'houses', {
        error: 'Закреплённый расчёт не найден. Выберите сохранённый расчёт в карточке проекта.',
        status: 409,
      });
    }

    const [pdf, estimate] = await Promise.all([
      buildProjectPdf(house, content.calculator, PUBLIC_DIR, content.stages),
      run ? buildEstimateWorkbook(run).xlsx.writeBuffer() : null,
    ]);
    const zip = new JSZip();
    zip.file('Презентация.pdf', pdf);
    if (estimate) zip.file('Смета.xlsx', estimate);
    const archive = await zip.generateAsync({ type: 'nodebuffer' });

    res.set('Cache-Control', 'private, no-store');
    res.attachment(attachmentName('Презентация', house.title, 'zip'));
    return res.send(archive);
  } catch (error) {
    return next(error);
  }
});

router.post('/house/:id/estimate', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const house = content.houses.find((entry) => String(entry.id) === req.params.id);
  if (!house) return renderPageError(req, res, 'houses', 'Дом не найден');

  const id = req.body?.estimateRunId;
  if (typeof id !== 'string' || !await isValidEstimateRunSelection(id)) {
    return renderPageError(req, res, 'houses', 'Выберите сохранённый расчёт или пункт «Без расчёта».');
  }

  setHouseEstimateRun(house, id);
  await saveContent(content);
  res.redirect(`/admin/houses?saved=1&open=${encodeURIComponent(house.id)}`);
}));

function housePhotoUrls(house) {
  return [...new Set([house.image, ...(Array.isArray(house.gallery) ? house.gallery : [])]
    .filter(photo => typeof photo === 'string' && photo))];
}

function cleanHousePhotoSeasons(house) {
  const seasons = normalizeProjectPhotoSeasons(house.photoSeasons, housePhotoUrls(house));
  if (Object.keys(seasons).length) house.photoSeasons = seasons;
  else delete house.photoSeasons;
}

router.post('/house/:id/photo-seasons', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  if (!equal(req.body?.csrfToken, req.session.housePhotoCsrfToken)) {
    return res.status(403).send('Обновите страницу проектов перед сохранением.');
  }
  const content = await getContent();
  const house = content.houses.find(entry => String(entry.id) === req.params.id);
  if (!house) return res.sendStatus(404);
  const photos = housePhotoUrls(house);
  const count = req.body?.photoCount;
  if (typeof count !== 'string' || !/^(?:0|[1-9]\d{0,3})$/u.test(count) || Number(count) !== photos.length) {
    return renderContentPage(req, res, 'houses', { status: 409, error: 'Список фотографий изменился. Обновите страницу и выберите сезоны заново.' });
  }
  const values = {}, known = new Set(photos), seen = new Set();
  for (let index = 0; index < photos.length; index++) {
    const url = req.body['photoUrl' + index], season = req.body['photoSeason' + index];
    if (typeof url !== 'string' || !known.has(url) || seen.has(url) || !['', 'summer', 'winter'].includes(season)) {
      return renderContentPage(req, res, 'houses', { status: 422, error: 'Выберите сезон только для существующих изображений проекта.' });
    }
    seen.add(url);
    if (season) values[url] = season;
  }
  house.photoSeasons = normalizeProjectPhotoSeasons(values, photos);
  cleanHousePhotoSeasons(house);
  await saveContent(content);
  res.redirect(`/admin/houses?saved=1&open=${encodeURIComponent(house.id)}`);
}));

router.get('/house/:id/inclusions', requireAuth, asyncRoute(async (req, res) => {
  const { houses, stages } = await getContent();
  const house = houses.find((entry) => String(entry.id) === req.params.id);
  if (!house) return res.sendStatus(404);

  res.render('admin/house-inclusions', {
    house,
    stages: stages || [],
    inclusions: getHouseInclusions(house, stages),
    saved: req.query.saved === '1',
    newRequestsCount: await countNewLeads(),
  });
}));

router.post('/house/:id/inclusions', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const house = content.houses.find((entry) => String(entry.id) === req.params.id);
  if (!house) return res.status(404).json({ error: 'Проект не найден.' });

  try {
    house.inclusions = normalizeHouseInclusions(req.body, content.stages || [], house);
  } catch (error) {
    if (!(error instanceof HouseInclusionsError)) throw error;
    return res.status(422).json({ error: error.message });
  }

  await saveContent(content);
  res.json({ url: `/admin/house/${encodeURIComponent(house.id)}/inclusions?saved=1` });
}));

// Добавление нового дома
router.post('/house', requireAuth, withUpload(upload.single('image'), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'houses', err.message);

  const { title, area, price, description, fullDescription, specs, estimateRunId } = req.body;
  if (!title || !title.trim()) {
    return renderPageError(req, res, 'houses', 'Укажите название дома');
  }
  if (!await isValidEstimateRunSelection(estimateRunId)) {
    return renderPageError(req, res, 'houses', 'Выбранный расчёт сметы не найден.');
  }

  const content = await getContent();
  const house = {
    id: nextHouseId(content.houses),
    title: title.trim(),
    area: (area || '').trim(),
    price: (price || '').trim(),
    description: (description || '').trim(),
    fullDescription: (fullDescription || '').trim(),
    image: req.file ? `/uploads/${req.file.filename}` : DEFAULT_PROJECT_COVER,
    gallery: [],
    specs: parseSpecs(specs),
    parameters: normalizeHouseParameters(content.calculator, req.body.parameters),
    showOnHome: req.body.showOnHome === '1',
    ...(estimateRunId ? { estimateRunId } : {}),
  };
  content.houses.push(house);
  await saveContent(content);
  res.redirect(`/admin/houses?saved=1&open=${encodeURIComponent(house.id)}`);
}));

// Загрузка/замена картинки конкретного дома + правка текстовых полей
router.post('/house/:id', requireAuth, withUpload(upload.single('image'), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'houses', err.message);

  const content = await getContent();
  const house = content.houses.find((h) => String(h.id) === req.params.id);
  if (!house) return renderPageError(req, res, 'houses', 'Дом не найден');

  const { title, area, price, description, fullDescription, specs, estimateRunId } = req.body;
  if (!await isValidEstimateRunSelection(estimateRunId)) {
    return renderPageError(req, res, 'houses', 'Выбранный расчёт сметы не найден.');
  }
  if (title) house.title = title;
  if (area) house.area = area;
  if (price) house.price = price;
  if (description) house.description = description;
  if (fullDescription !== undefined) house.fullDescription = fullDescription.trim();
  if (specs !== undefined) house.specs = parseSpecs(specs);
  if (req.body.parametersPresent === '1') {
    house.parameters = normalizeHouseParameters(content.calculator, req.body.parameters);
  }
  setHouseEstimateRun(house, estimateRunId);
  // Снятая галочка в форму не отправляется вовсе, поэтому ориентируемся на
  // скрытый маркер: он говорит, что поле в форме было, и тогда отсутствие
  // showOnHome означает «убрать с главной».
  if (req.body.showOnHomeField === '1') house.showOnHome = req.body.showOnHome === '1';
  const previousImage = house.image;
  if (req.file) {
    house.image = `/uploads/${req.file.filename}`;
  }
  cleanHousePhotoSeasons(house);

  await saveContent(content);
  if (req.file && !housePhotoUrls(house).includes(previousImage)) deleteUploadedImage(previousImage);
  res.redirect('/admin/houses?saved=1');
}));

// Добавление фотографий в галерею дома (можно выбрать сразу несколько файлов)
router.post('/house/:id/gallery', requireAuth, withUpload(upload.array('images', 10), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'houses', err.message);

  const content = await getContent();
  const house = content.houses.find((h) => String(h.id) === req.params.id);
  if (!house) return renderPageError(req, res, 'houses', 'Дом не найден');

  if (!req.files || req.files.length === 0) {
    return renderPageError(req, res, 'houses', 'Выберите хотя бы одну фотографию');
  }

  if (!house.gallery) house.gallery = [];
  house.gallery.push(...req.files.map((f) => `/uploads/${f.filename}`));
  cleanHousePhotoSeasons(house);

  await saveContent(content);
  res.redirect('/admin/houses?saved=1');
}));

// Удаление одной фотографии из галереи дома
router.post('/house/:id/gallery/:index/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const house = content.houses.find((h) => String(h.id) === req.params.id);
  if (!house) return renderPageError(req, res, 'houses', 'Дом не найден');

  const index = Number(req.params.index);
  if (!house.gallery || !Number.isInteger(index) || index < 0 || index >= house.gallery.length) {
    return renderPageError(req, res, 'houses', 'Фотография не найдена');
  }

  const [removed] = house.gallery.splice(index, 1);
  cleanHousePhotoSeasons(house);
  await saveContent(content);
  if (!housePhotoUrls(house).includes(removed)) deleteUploadedImage(removed);
  res.redirect('/admin/houses?saved=1');
}));

// Удаление дома
router.post('/house/:id/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const index = content.houses.findIndex((h) => String(h.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'houses', 'Дом не найден');

  const [removed] = content.houses.splice(index, 1);
  await saveContent(content);
  deleteUploadedImage(removed.image);
  (removed.gallery || []).forEach(deleteUploadedImage);
  res.redirect('/admin/houses?saved=1');
}));

// ---- Портфолио (реализованные объекты: фото, описание, стоимость, адрес) ----

function findPortfolioItem(content, id) {
  return (content.portfolio || []).find((p) => String(p.id) === String(id));
}

function portfolioRedirect(res, id) {
  res.redirect(`/admin/portfolio?saved=1${id ? `&open=${encodeURIComponent(id)}` : ''}`);
}

// Новый объект: текстовые поля + сразу можно загрузить пачку фото.
router.post('/portfolio', requireAuth, withUpload(upload.array('photos', 30), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'portfolio', err.message);

  const uploaded = (req.files || []).map((f) => `/uploads/${f.filename}`);
  const { title, area, price, address, description, specs } = req.body;
  if (!title || !title.trim()) {
    return renderPageError(req, res, 'portfolio', 'Укажите название объекта');
  }

  const content = await getContent();
  if (!Array.isArray(content.portfolio)) content.portfolio = [];
  const item = {
    id: nextHouseId(content.portfolio),
    title: title.trim(),
    area: (area || '').trim(),
    price: (price || '').trim(),
    address: (address || '').trim(),
    description: (description || '').trim(),
    photos: uploaded,
    specs: parseSpecs(specs),
    parameters: normalizeHouseParameters(content.calculator, req.body.parameters),
  };
  content.portfolio.push(item);
  await saveContent(content);
  portfolioRedirect(res, item.id);
}));

// Правка текстовых полей объекта. Пустые поля (кроме названия) можно
// очистить намеренно — например, убрать цену.
router.post('/portfolio/:id', requireAuth, withUpload(upload.none(), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'portfolio', err.message);
  const content = await getContent();
  const item = findPortfolioItem(content, req.params.id);
  if (!item) return renderPageError(req, res, 'portfolio', 'Объект не найден');

  const { title, area, price, address, description, specs } = req.body;
  if (!title || !title.trim()) {
    return renderPageError(req, res, 'portfolio', 'Название объекта не может быть пустым');
  }
  item.title = title.trim();
  item.price = (price || '').trim();
  item.address = (address || '').trim();
  item.description = (description || '').trim();
  if (area !== undefined) item.area = area.trim();
  if (specs !== undefined) item.specs = parseSpecs(specs);
  if (req.body.parametersPresent === '1') {
    item.parameters = normalizeHouseParameters(content.calculator, req.body.parameters);
  }
  await saveContent(content);
  portfolioRedirect(res, item.id);
}));

// Догрузка фотографий к объекту (можно выбрать сразу несколько).
router.post('/portfolio/:id/photos', requireAuth, withUpload(upload.array('photos', 30), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'portfolio', err.message);

  const uploaded = (req.files || []).map((f) => `/uploads/${f.filename}`);
  const content = await getContent();
  const item = findPortfolioItem(content, req.params.id);
  if (!item) {
    return renderPageError(req, res, 'portfolio', 'Объект не найден');
  }
  if (uploaded.length === 0) {
    return renderPageError(req, res, 'portfolio', 'Выберите хотя бы одну фотографию');
  }

  if (!Array.isArray(item.photos)) item.photos = [];
  item.photos.push(...uploaded);
  await saveContent(content);
  portfolioRedirect(res, item.id);
}));

function getPhotoIndex(item, rawIndex) {
  const index = Number(rawIndex);
  if (!item || !Array.isArray(item.photos)) return -1;
  return Number.isInteger(index) && index >= 0 && index < item.photos.length ? index : -1;
}

// Сделать фото обложкой — переносим его в начало списка.
router.post('/portfolio/:id/photos/:index/cover', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const item = findPortfolioItem(content, req.params.id);
  const index = getPhotoIndex(item, req.params.index);
  if (index === -1) return renderPageError(req, res, 'portfolio', 'Фотография не найдена');

  const [photo] = item.photos.splice(index, 1);
  item.photos.unshift(photo);
  await saveContent(content);
  portfolioRedirect(res, item.id);
}));

router.post('/portfolio/:id/photos/:index/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const item = findPortfolioItem(content, req.params.id);
  const index = getPhotoIndex(item, req.params.index);
  if (index === -1) return renderPageError(req, res, 'portfolio', 'Фотография не найдена');

  const [removed] = item.photos.splice(index, 1);
  await saveContent(content);
  deleteUploadedImage(removed);
  portfolioRedirect(res, item.id);
}));

router.post('/portfolio/:id/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const list = content.portfolio || [];
  const index = list.findIndex((p) => String(p.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'portfolio', 'Объект не найден');

  const [removed] = list.splice(index, 1);
  await saveContent(content);
  (removed.photos || []).forEach(deleteUploadedImage);
  portfolioRedirect(res);
}));

// ---- Этапы стройки (вертикальная лента этапов, у каждого — свои фото) ----
// Порядок этапов на сайте = порядок в массиве content.stages.

function findStage(content, id) {
  return (content.stages || []).find((s) => String(s.id) === String(id));
}

function stagesRedirect(res, id) {
  const open = id ? `&open=${encodeURIComponent(id)}#stage-${encodeURIComponent(id)}` : '';
  res.redirect(`/admin/stages?saved=1${open}`);
}

router.post('/stages', requireAuth, asyncRoute(async (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return renderPageError(req, res, 'stages', 'Укажите название этапа');

  const content = await getContent();
  if (!Array.isArray(content.stages)) content.stages = [];
  const id = Math.max(nextHouseId(content.stages), content.nextStageId || 0);
  const stage = { id, title, description: '', photos: [] };
  content.stages.push(stage);
  await saveContent(content);
  stagesRedirect(res, stage.id);
}));

router.post('/stages/:id', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const stage = findStage(content, req.params.id);
  if (!stage) return renderPageError(req, res, 'stages', 'Этап не найден');

  const title = (req.body.title || '').trim();
  if (!title) return renderPageError(req, res, 'stages', 'Название этапа не может быть пустым');
  if (title !== stage.title) updateHouseInclusionStage(content.houses, content.stages, stage, String(stage.id), title);
  stage.title = title;
  stage.description = (req.body.description || '').trim();
  await saveContent(content);
  stagesRedirect(res, stage.id);
}));

// Перемещение этапа на одну позицию вверх/вниз по ленте.
router.post('/stages/:id/move', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const list = content.stages || [];
  const index = list.findIndex((s) => String(s.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'stages', 'Этап не найден');

  const target = req.body.direction === 'up' ? index - 1 : index + 1;
  if (target >= 0 && target < list.length) {
    [list[index], list[target]] = [list[target], list[index]];
    await saveContent(content);
  }
  stagesRedirect(res, req.params.id);
}));

router.post('/stages/:id/photos', requireAuth, withUpload(upload.array('photos', 30), async (req, res, err) => {
  if (err) return renderPageError(req, res, 'stages', err.message);

  const uploaded = (req.files || []).map((f) => `/uploads/${f.filename}`);
  const content = await getContent();
  const stage = findStage(content, req.params.id);
  if (!stage) {
    return renderPageError(req, res, 'stages', 'Этап не найден');
  }
  if (uploaded.length === 0) {
    return renderPageError(req, res, 'stages', 'Выберите хотя бы одну фотографию');
  }

  if (!Array.isArray(stage.photos)) stage.photos = [];
  stage.photos.push(...uploaded);
  await saveContent(content);
  stagesRedirect(res, stage.id);
}));

router.post('/stages/:id/photos/:index/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const stage = findStage(content, req.params.id);
  const index = getPhotoIndex(stage, req.params.index);
  if (index === -1) return renderPageError(req, res, 'stages', 'Фотография не найдена');

  const [removed] = stage.photos.splice(index, 1);
  await saveContent(content);
  deleteUploadedImage(removed);
  stagesRedirect(res, stage.id);
}));

router.post('/stages/:id/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const list = content.stages || [];
  const index = list.findIndex((s) => String(s.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'stages', 'Этап не найден');

  const stage = list[index];
  // Номер удалённого этапа может храниться в шаблоне сметы.
  content.nextStageId = Math.max(nextHouseId(list), content.nextStageId || 0);
  updateHouseInclusionStage(content.houses, list, stage, null, stage.title);
  const [removed] = list.splice(index, 1);
  await saveContent(content);
  (removed.photos || []).forEach(deleteUploadedImage);
  stagesRedirect(res);
}));

// ---- Подбор проектов: общие настройки, блоки и варианты ----

function redirectToCalculatorDirectory(res, blockId) {
  const anchor = blockId ? `#calc-block-${encodeURIComponent(blockId)}` : '';
  res.redirect(`/admin/calculator/directory?saved=1${anchor}`);
}

function getCalc(content) {
  if (!content.calculator) {
    content.calculator = { title: 'Подбор проекта дома', intro: '', note: '', area: { min: 60, max: 400 }, blocks: [] };
  }
  if (!Array.isArray(content.calculator.blocks)) content.calculator.blocks = [];
  return content.calculator;
}

function nextOptionId(calc) {
  return calc.blocks.reduce((max, b) => (b.options || []).reduce((m, o) => Math.max(m, Number(o.id) || 0), max), 0) + 1;
}

// Удалённые варианты не должны вернуться у дома, если их id позднее
// переиспользуется для другого варианта или блока калькулятора.
function syncHouseParameters(content) {
  [...content.houses, ...(content.portfolio || [])].forEach((house) => {
    if (house.parameters) house.parameters = normalizeHouseParameters(content.calculator, house.parameters);
  });
}

router.post('/calculator/settings', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const calc = getCalc(content);
  const { title, intro, note, areaMin, areaMax } = req.body;
  const min = Number(areaMin);
  const max = Number(areaMax);
  if (![min, max].every(Number.isSafeInteger) || min < 1 || max <= min) {
    return renderPageError(req, res, 'calculator', 'Проверьте диапазон площади: минимум ≥ 1, максимум больше минимума, значения — целые числа');
  }

  calc.title = (title || '').trim() || 'Подбор проекта дома';
  calc.intro = (intro || '').trim();
  calc.note = (note || '').trim();
  calc.area = { min, max };
  await saveContent(content);
  res.redirect('/admin/calculator?saved=1');
}));

router.post('/calculator/blocks', requireAuth, asyncRoute(async (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return renderPageError(req, res, 'calculatorDirectory', 'Укажите название блока');

  const content = await getContent();
  const calc = getCalc(content);
  const block = {
    id: calc.blocks.reduce((m, b) => Math.max(m, Number(b.id) || 0), 0) + 1,
    title,
    multiple: req.body.multiple === '1',
    options: [],
  };
  calc.blocks.push(block);
  await saveContent(content);
  redirectToCalculatorDirectory(res, block.id);
}));

// Сохранение блока целиком: название, тип выбора и все варианты в нём
// (с иконками). Новый вариант добавляется, если заполнено его название.
router.post('/calculator/blocks/:id', requireAuth, withUpload(upload.any(), async (req, res, err) => {
  const uploadedFiles = (req.files || []).map((f) => ({ field: f.fieldname, path: `/uploads/${f.filename}` }));
  if (err) {
    return renderPageError(req, res, 'calculatorDirectory', err.message);
  }

  const content = await getContent();
  const calc = getCalc(content);
  const block = calc.blocks.find((b) => String(b.id) === req.params.id);
  if (!block) {
    return renderPageError(req, res, 'calculatorDirectory', 'Блок не найден');
  }

  const title = (req.body.title || '').trim();
  if (!title) {
    return renderPageError(req, res, 'calculatorDirectory', 'Название блока не может быть пустым');
  }

  const rows = Array.isArray(req.body.options) ? req.body.options : Object.values(req.body.options || {});
  const fresh = req.body.newOption || {};
  const materialValues = new Set(['', 'custom', ...MATERIAL_TYPES.map(({ id }) => id)]);
  const materialInvalid = [...rows, fresh].some((row) => row && Object.hasOwn(row, 'material') &&
    (typeof row.material !== 'string' || !materialValues.has(row.material)));
  if (materialInvalid) {
    uploadedFiles.forEach((file) => deleteUploadedImage(file.path));
    return renderPageError(req, res, 'calculatorDirectory', 'Выберите тип материала из списка, автоматическое определение или «Другой».');
  }

  const fileFor = (field) => {
    const f = uploadedFiles.find((u) => u.field === field);
    if (f) f.used = true;
    return f ? f.path : null;
  };

  const previousImages = [];
  function applyIcon(option, iconChoice, uploaded) {
    if (uploaded) {
      previousImages.push(option.image);
      option.image = uploaded;
      return;
    }
    if (iconChoice && iconChoice !== '__custom') {
      previousImages.push(option.image);
      option.image = '';
      option.icon = ICONS[iconChoice] ? iconChoice : DEFAULT_ICON;
    }
  }

  function applyMaterial(option, row, previousMaterial) {
    if (Object.hasOwn(row, 'material')) {
      if (row.material) option.material = row.material;
      else delete option.material;
    } else if (option.material === undefined && previousMaterial) {
      // Форма, открытая до появления селектора, не теряет тип при смене названия.
      option.material = previousMaterial;
    }
  }

  const kept = [];
  rows.forEach((row, i) => {
    if (!row) return;
    const option = (block.options || []).find((o) => String(o.id) === String(row.id));
    if (!option) return;
    if (row.remove === '1') {
      previousImages.push(option.image);
      return;
    }
    const previousMaterial = isWallBlock(block) ? getOptionMaterial(option) : null;
    option.title = (row.title || '').trim() || option.title;
    option.hint = (row.hint || '').trim();
    delete option.price;
    delete option.unit;
    applyIcon(option, row.icon, fileFor(`icon_${i}`));
    applyMaterial(option, row, previousMaterial);
    kept.push(option);
  });
  // Варианты, которых почему-то не было в форме, не теряем.
  (block.options || []).forEach((o) => {
    const inForm = rows.some((r) => r && String(r.id) === String(o.id));
    if (!inForm) kept.push(o);
  });

  const freshTitle = (fresh.title || '').trim();
  if (freshTitle) {
    const option = {
      id: nextOptionId(calc),
      title: freshTitle,
      hint: (fresh.hint || '').trim(),
      icon: ICONS[fresh.icon] ? fresh.icon : DEFAULT_ICON,
      image: '',
    };
    applyMaterial(option, fresh, isWallBlock(block) ? getOptionMaterial(option) : null);
    applyIcon(option, null, fileFor('icon_new'));
    kept.push(option);
  }

  block.title = title;
  block.multiple = req.body.multiple === '1';
  block.options = kept;
  syncHouseParameters(content);

  await saveContent(content);
  previousImages.forEach(deleteUploadedImage);
  uploadedFiles.filter((f) => !f.used).forEach((f) => deleteUploadedImage(f.path));
  redirectToCalculatorDirectory(res, block.id);
}));

router.post('/calculator/blocks/:id/move', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const list = getCalc(content).blocks;
  const index = list.findIndex((b) => String(b.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'calculatorDirectory', 'Блок не найден');

  const target = req.body.direction === 'up' ? index - 1 : index + 1;
  if (target >= 0 && target < list.length) {
    [list[index], list[target]] = [list[target], list[index]];
    await saveContent(content);
  }
  redirectToCalculatorDirectory(res, req.params.id);
}));

router.post('/calculator/blocks/:id/delete', requireAuth, asyncRoute(async (req, res) => {
  const content = await getContent();
  const list = getCalc(content).blocks;
  const index = list.findIndex((b) => String(b.id) === req.params.id);
  if (index === -1) return renderPageError(req, res, 'calculatorDirectory', 'Блок не найден');

  const [removed] = list.splice(index, 1);
  syncHouseParameters(content);
  await saveContent(content);
  (removed.options || []).forEach((o) => deleteUploadedImage(o.image));
  redirectToCalculatorDirectory(res);
}));

function renderPageError(req, res, page, message) {
  return renderContentPage(req, res, page, { error: message, status: 400 });
}

module.exports = router;
