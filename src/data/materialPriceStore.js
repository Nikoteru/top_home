const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const defaultDatabase = require('./database');
const defaultUnits = require('./estimateUnits');
const { materialMatchTitle } = require('../utils/materialPricePolicy');
const { normalizePriceDiagnostics } = require('../utils/materialPriceDiagnostics');
const { materialPriceSourceIdentity, sameMaterialPriceSourceIdentity } = require('../utils/materialPriceSourceIdentity');
const { normalizeMaterialPriceConversion } = require('../utils/materialPriceConversion');
const { ROBOT_ACTOR, buildPriceHistoryEvent, insertHistory, appendHistory, readFileHistory, commitFilePriceTransaction,
  acquireFileLease, withFilePriceWrite, recoverMaterialPriceTransaction } = require('./materialPriceHistory');

const DEFAULT_PRICE_SETTINGS = Object.freeze({ revision: 0, enabled: false, region: 'Московская область', timezone: 'Europe/Moscow',
  hours: Object.freeze([6, 10, 14, 18]), provider: 'ollama', model: 'qwen2.5:0.5b', minSources: 2, maxChangePercent: 50,
  minPriceToMedian: 0.65, maxMaterialsPerRun: 100, sourceDomains: Object.freeze(['elka-palka.ru', 'gostles.ru', 'emwoody.ru', 'shop.rvul.ru', 'gnature.ru', 'kraskivtsvet.ru', 'petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru']) });
const defaults = () => structuredClone(DEFAULT_PRICE_SETTINGS);
const LEGACY_DEFAULT_DOMAINS = [
  ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru'],
  ['elka-palka.ru', 'gostles.ru', 'petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru'],
  ['elka-palka.ru', 'gostles.ru', 'emwoody.ru', 'shop.rvul.ru', 'petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru'],
];
function runtimeSettings(values) {
  const saved = { ...defaults(), ...structuredClone(values) };
  if (Array.isArray(saved.sourceDomains) && LEGACY_DEFAULT_DOMAINS.some(domains => saved.sourceDomains.length === domains.length
    && domains.every(domain => saved.sourceDomains.includes(domain)))) saved.sourceDomains = [...DEFAULT_PRICE_SETTINGS.sourceDomains];
  return saved;
}
const schemaFile = path.join(__dirname, 'material-price-schema.sql');
const fail = (message) => { throw new Error(message); };
const invalid = (error) => ({ status: 422, error: error.message });
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
function conversionValue(value) {
  const saved = normalizeMaterialPriceConversion(value);
  if (!saved) fail('Некорректные данные пересчёта цены.');
  return saved;
}
function read(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return structuredClone(fallback); throw error; } }
function write(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function text(value, field, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) fail(`Некорректное поле: ${field}.`);
  return value.trim();
}
function timestamp(value) { const result = new Date(value); if (typeof value !== 'string' || !Number.isFinite(result.getTime())) fail('Некорректная дата проверки.'); return result.toISOString(); }
function decimal(value, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || value.length > 100 || !/^\d+(?:\.\d+)?$/u.test(value)) fail('Некорректная цена.');
  return value.replace(/^0+(?=\d)/u, '');
}
function httpsUrl(value) { const url = new URL(text(value, 'URL', 2048)); if (url.protocol !== 'https:' || url.username || url.password) fail('Источник должен использовать HTTPS.'); return url.href; }
function settingsValues(values) {
  if (!object(values) || typeof values.enabled !== 'boolean') fail('Проверьте настройки обновления цен.');
  const saved = { ...defaults(), enabled: values.enabled, model: text(values.model ?? DEFAULT_PRICE_SETTINGS.model, 'модель', 120) };
  if (!/^[a-zA-Z0-9._:/-]{1,120}$/u.test(saved.model) || /cloud/iu.test(saved.model)) fail('Укажите локальную модель Ollama без облачного режима.');
  for (const [field, minimum, maximum, integer] of [['minSources', 1, 5, true], ['maxChangePercent', 5, 200, false],
    ['minPriceToMedian', 0.5, 1, false], ['maxMaterialsPerRun', 1, 1000, true]]) {
    if (values[field] !== undefined && (!['number', 'string'].includes(typeof values[field]) || (typeof values[field] === 'string' && !values[field].trim()))) fail(`Некорректный параметр: ${field}.`);
    const value = values[field] === undefined ? saved[field] : Number(values[field]);
    if (!Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) fail(`Некорректный параметр: ${field}.`);
    saved[field] = value;
  }
  return saved;
}
function checkValues(check) {
  if (!object(check)) fail('Некорректная запись проверки.');
  const offers = check.offers ?? [];
  if (!Array.isArray(offers) || offers.length > 100 || JSON.stringify(offers).length > 250000) fail('Некорректные предложения поставщиков.');
  return { ...structuredClone(check), id: randomUUID(), runId: text(check.runId, 'запуск', 200), catalogId: text(check.catalogId, 'материал', 200),
    checkedAt: timestamp(check.checkedAt), status: text(check.status, 'статус', 80), reason: typeof check.reason === 'string' ? check.reason.slice(0, 3000) : '',
    oldPrice: decimal(check.oldPrice, true), newPrice: decimal(check.newPrice, true), offers: offers.map(offer => object(offer) && offer.conversion !== undefined
      ? { ...structuredClone(offer), conversion: conversionValue(offer.conversion) } : structuredClone(offer)),
    ...(check.conversion !== undefined ? { conversion: conversionValue(check.conversion) } : {}) };
}
function priceWindowError(input) {
  if (input.signal?.aborted) return { status: 422, error: 'Проверка отменена; цена не изменена.' };
  if (input.notAfter === undefined) return null;
  try {
    if (Date.now() >= new Date(timestamp(input.notAfter)).getTime()) return { status: 422, error: 'Время запуска истекло; цена не изменена.' };
  } catch (error) { return invalid(error); }
  return null;
}
function updatedMaterial(current, input, unitValue, settings) {
  const windowError = priceWindowError(input);
  if (windowError) return windowError;
  if (input.expectedSettingsRevision !== undefined && (!Number.isSafeInteger(input.expectedSettingsRevision)
    || input.expectedSettingsRevision !== settings.revision)) return { status: 409, error: 'Настройки обновления цен изменились после начала проверки.' };
  const minimum = settings.minSources;
  if (!Number.isSafeInteger(minimum) || minimum < 1 || minimum > 5) return { status: 422, error: 'Некорректный минимум подтверждённых поставщиков в настройках.' };
  if (!current) return { status: 404, error: 'Материал не найден.' };
  if (!Number.isSafeInteger(input.expectedRevision) || current.revision !== input.expectedRevision) return { status: 409, error: 'Материал изменился после начала проверки.' };
  if (current.type !== 'material' || current.archived) return { status: 422, error: 'Обновлять можно только активные материалы.' };
  if (current.priceTracking?.enabled === false) return { status: 422, error: 'Автоматическое обновление для материала отключено.' };
  try {
    const price = decimal(input.price);
    if (!/[1-9]/u.test(price)) fail('Автоматическая цена должна быть больше нуля.');
    const priceKey = (value) => { const [whole, fraction = ''] = value.split('.'); const tail = fraction.replace(/0+$/u, ''); return `${whole.replace(/^0+(?=\d)/u, '')}${tail ? `.${tail}` : ''}`; };
    const evidence = input.evidence;
    const sourceIdentity = materialPriceSourceIdentity(current, unitValue);
    if (evidence?.sourceIdentity && !sameMaterialPriceSourceIdentity(evidence.sourceIdentity, sourceIdentity)) return { status: 409, error: 'Товар, единица или источники изменились после начала проверки; цена не изменена.' };
    if (current.price !== undefined && current.price !== '' && priceKey(decimal(current.price)) === priceKey(price)) return { id: current.id, revision: current.revision, unchanged: true };
    if (input.confirmOnly === true) return { status: 409, error: 'Текущая цена изменилась после начала проверки; подтверждение не записано.' };
    const checkedAt = timestamp(input.checkedAt);
    if (!object(evidence) || !Array.isArray(evidence.offers) || !Number.isSafeInteger(evidence.offersCount)
      || evidence.offersCount < minimum || evidence.offersCount !== evidence.offers.length) fail(`Для обновления нужно не менее ${minimum} подтверждённых источников.`);
    const domains = new Set(evidence.offers.map((offer) => {
      if (!object(offer) || offer.verified !== true) fail('Предложение поставщика не подтверждено страницей источника.');
      const hostname = new URL(httpsUrl(offer.sourceUrl ?? offer.url)).hostname.toLowerCase();
      return DEFAULT_PRICE_SETTINGS.sourceDomains.find((domain) => hostname === domain || hostname.endsWith(`.${domain}`)) || hostname.split('.').slice(-2).join('.');
    }));
    if (domains.size < minimum) fail(`Нужно не менее ${minimum} независимых поставщиков.`);
    if (evidence.diagnostics !== undefined && !object(evidence.diagnostics)) fail('Некорректная диагностика источников.');
    if (evidence.taxStatus !== undefined && !['included', 'not-stated'].includes(evidence.taxStatus)) fail('Некорректная отметка НДС поставщика.');
    const observation = { runId: text(input.runId, 'запуск', 200), checkedAt, sourceUrl: httpsUrl(evidence.sourceUrl),
      sourceTitle: text(evidence.sourceTitle, 'название источника'), supplier: text(evidence.supplier, 'поставщик'),
      offersCount: evidence.offersCount, offers: structuredClone(evidence.offers), sourceIdentity,
      ...(evidence.taxStatus ? { taxStatus: evidence.taxStatus } : {}),
      ...(evidence.conversion !== undefined ? { conversion: conversionValue(evidence.conversion) } : {}),
      ...(evidence.diagnostics ? { diagnostics: normalizePriceDiagnostics(evidence.diagnostics) } : {}) };
    const check = checkValues({ runId: input.runId, catalogId: current.id, checkedAt, status: 'updated', reason: '',
      oldPrice: current.price ?? '', newPrice: price, offers: observation.offers, catalogTitle: current.title, matchTitle: materialMatchTitle(current), unitId: current.unitId, unitValue, sourceIdentity,
      sourceUrl: observation.sourceUrl, sourceTitle: observation.sourceTitle, supplier: observation.supplier,
      ...(observation.taxStatus ? { taxStatus: observation.taxStatus } : {}),
      ...(observation.conversion ? { conversion: observation.conversion } : {}),
      ...(observation.diagnostics ? { diagnostics: observation.diagnostics } : {}) });
    observation.offers = structuredClone(check.offers);
    return { entry: { ...current, price, revision: current.revision + 1, priceObservation: observation }, check };
  } catch (error) { return invalid(error); }
}
function runValues(values) {
  if (!object(values)) fail('Некорректный запуск.');
  return { id: randomUUID(), slotKey: text(values.slotKey, 'интервал запуска', 200), startedAt: timestamp(values.startedAt),
    mode: text(values.mode, 'режим', 40), status: 'running' };
}
function finishedRun(current, summary) {
  if (!object(summary) || JSON.stringify(summary).length > 100000) fail('Некорректный итог запуска.');
  return { ...current, ...structuredClone(summary), id: current.id, slotKey: current.slotKey, startedAt: current.startedAt,
    mode: current.mode, status: text(summary.status ?? 'completed', 'статус', 80), finishedAt: timestamp(summary.finishedAt ?? new Date().toISOString()) };
}
function limitValue(value, fallback = 50) { return Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Math.min(Number(value), 1000) : fallback; }
function createFileMaterialPriceStore(directory) {
  const file = (name) => path.join(directory, `material-price-${name}.json`);
  const checks = () => recoverMaterialPriceTransaction(directory)?.checks || read(file('checks'), []);
  const getPriceSettings = () => runtimeSettings(read(file('settings'), defaults()));
  function savePriceSettings(values, revision) {
    let saved; try { saved = settingsValues(values); } catch (error) { return invalid(error); }
    return withFilePriceWrite(directory, () => {
      const current = getPriceSettings();
      if (!Number.isSafeInteger(revision) || current.revision !== revision) return { status: 409 };
      saved.revision = current.revision + 1; write(file('settings'), saved); return saved;
    });
  }
  async function runWithPriceLock(work) {
    const release = acquireFileLease(path.join(directory, 'material-price-run.lock'));
    if (!release) return { locked: false };
    try { return await work(); } finally { release(); }
  }
  function createPriceRun(values) {
    let run; try { run = runValues(values); } catch (error) { return invalid(error); }
    return withFilePriceWrite(directory, () => {
      const runs = read(file('runs'), []);
      if (runs.some((entry) => entry.slotKey === run.slotKey)) return { status: 409 };
      write(file('runs'), [run, ...runs]); return run;
    });
  }
  function finishPriceRun(id, summary) {
    return withFilePriceWrite(directory, () => {
      const runs = read(file('runs'), []); const index = runs.findIndex((run) => run.id === id);
      if (index < 0) return { status: 404 };
      try { runs[index] = finishedRun(runs[index], summary); } catch (error) { return invalid(error); }
      write(file('runs'), runs); return runs[index];
    });
  }
  function recordPriceCheck(value) {
    let check; try { check = checkValues(value); } catch (error) { return invalid(error); }
    return withFilePriceWrite(directory, () => {
      if (!read(file('runs'), []).some((run) => run.id === check.runId)) return { status: 404 };
      write(file('checks'), [check, ...checks()]); return check;
    });
  }
  function applyMaterialPrice(input) {
    if (!object(input)) return { status: 422, error: 'Некорректная проверка цены.' };
    return withFilePriceWrite(directory, () => {
      if (!read(file('runs'), []).some((run) => run.id === input.runId)) return { status: 404, error: 'Запуск не найден.' };
      const catalog = read(path.join(directory, 'estimate-catalog.json'), []);
      const index = catalog.findIndex((entry) => entry.id === input.catalogId);
      const current = catalog[index];
      const units = read(path.join(directory, 'estimate-units.json'), defaultUnits.map((unit, position) => ({ ...unit, id: String(position + 1) })));
      const unitValue = units.find((unit) => unit.id === current?.unitId)?.value || '';
      const result = updatedMaterial(current, input, unitValue, getPriceSettings());
      if (result.status || result.unchanged) return result;
      catalog[index] = result.entry;
      const event = buildPriceHistoryEvent({ current, saved: result.entry, actor: ROBOT_ACTOR, unitValue, oldUnitValue: unitValue,
        runId: input.runId, sourceUrl: result.entry.priceObservation.sourceUrl, sourceTitle: result.entry.priceObservation.sourceTitle,
        conversion: result.entry.priceObservation.conversion,
        taxStatus: result.entry.priceObservation.taxStatus,
        originKey: `check:${result.check.id}`, reason: 'Автоматическое обновление цены.' });
      if (!event) fail('Изменение цены должно содержать событие истории.');
      Object.assign(result.check, { unitValue, catalogRevision: result.entry.revision, appliedAt: event.changedAt });
      const history = appendHistory(readFileHistory(directory), event);
      const auditChecks = [result.check, ...checks()];
      const windowError = priceWindowError(input);
      if (windowError) return windowError;
      commitFilePriceTransaction(directory, { catalog, checks: auditChecks, history });
      return { id: result.entry.id, revision: result.entry.revision, checkId: result.check.id };
    });
  }
  const confirmMaterialPrice = input => applyMaterialPrice({ ...input, confirmOnly: true });
  return { getPriceSettings, savePriceSettings, runWithPriceLock, createPriceRun, finishPriceRun, recordPriceCheck, applyMaterialPrice, confirmMaterialPrice,
    getPriceRuns: ({ limit } = {}) => read(file('runs'), []).sort((left, right) => right.startedAt.localeCompare(left.startedAt) || left.id.localeCompare(right.id)).slice(0, limitValue(limit)),
    getPriceChecks: ({ runId, catalogId, limit } = {}) => checks().filter((check) => (!runId || check.runId === runId) && (!catalogId || check.catalogId === catalogId))
      .sort((left, right) => right.checkedAt.localeCompare(left.checkedAt) || left.id.localeCompare(right.id)).slice(0, limitValue(limit)),
    ensurePriceSchema: async () => ({ ready: true }) };
}

function createPostgresMaterialPriceStore(database) {
  const mutate = (work) => database.transaction(async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '15s'");
    return work(client);
  });
  async function exists(client = database) { return (await client.query("SELECT to_regclass('top_home.material_price_settings') IS NOT NULL AS ready")).rows[0].ready; }
  async function getPriceSettings() {
    if (!await exists()) return defaults();
    return runtimeSettings((await database.query('SELECT data FROM material_price_settings WHERE singleton')).rows[0]?.data || defaults());
  }
  async function savePriceSettings(values, revision) {
    let saved; try { saved = settingsValues(values); } catch (error) { return invalid(error); }
    return mutate(async (client) => {
      if (!await exists(client)) return { status: 422, error: 'Сначала выполните миграцию обновления цен.' };
      await client.query('LOCK TABLE material_price_settings IN SHARE ROW EXCLUSIVE MODE');
      const current = (await client.query('SELECT data FROM material_price_settings WHERE singleton')).rows[0]?.data || defaults();
      if (!Number.isSafeInteger(revision) || current.revision !== revision) return { status: 409 };
      saved.revision = current.revision + 1;
      await client.query(`INSERT INTO material_price_settings (singleton, data, revision) VALUES (true, $1, $2)
        ON CONFLICT (singleton) DO UPDATE SET data = EXCLUDED.data, revision = EXCLUDED.revision`, [saved, saved.revision]);
      return saved;
    });
  }
  async function runWithPriceLock(work) {
    const client = await database.getPool().connect(); let locked = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(715640829, 1) AS locked')).rows[0].locked;
      if (!locked) return { locked: false };
      return await work();
    } finally {
      let releaseError;
      try { if (locked) await client.query('SELECT pg_advisory_unlock(715640829, 1)'); }
      catch (error) { releaseError = error; throw error; }
      finally { client.release(releaseError); }
    }
  }
  async function createPriceRun(values) {
    let run; try { run = runValues(values); } catch (error) { return invalid(error); }
    const result = await mutate((client) => client.query(`INSERT INTO material_price_runs (id, slot_key, data, started_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (slot_key) DO NOTHING`, [run.id, run.slotKey, run, run.startedAt]));
    return result.rowCount ? run : { status: 409 };
  }
  async function finishPriceRun(id, summary) {
    return mutate(async (client) => {
      const current = (await client.query('SELECT data FROM material_price_runs WHERE id = $1 FOR UPDATE', [id])).rows[0]?.data;
      if (!current) return { status: 404 };
      let saved; try { saved = finishedRun(current, summary); } catch (error) { return invalid(error); }
      await client.query('UPDATE material_price_runs SET data = $2 WHERE id = $1', [id, saved]); return saved;
    });
  }
  const insertCheck = (client, check) => client.query(`INSERT INTO material_price_checks (id, run_id, catalog_id, data, checked_at)
    VALUES ($1, $2, $3, $4, $5)`, [check.id, check.runId, check.catalogId, check, check.checkedAt]);
  async function recordPriceCheck(value) {
    let check; try { check = checkValues(value); } catch (error) { return invalid(error); }
    try { await mutate((client) => insertCheck(client, check)); return check; } catch (error) { if (error.code === '23503') return { status: 404 }; throw error; }
  }
  function applyMaterialPrice(input) {
    if (!object(input)) return Promise.resolve({ status: 422, error: 'Некорректная проверка цены.' });
    return mutate(async (client) => {
      const run = await client.query('SELECT id FROM material_price_runs WHERE id = $1 FOR SHARE', [input.runId]);
      if (!run.rowCount) return { status: 404, error: 'Запуск не найден.' };
      let settingsRows = (await client.query('SELECT data FROM material_price_settings WHERE singleton FOR SHARE')).rows;
      if (!settingsRows.length) {
        // A missing singleton has no row to lock. Hold its table against a first
        // settings INSERT, then reread in case a concurrent save completed.
        await client.query('LOCK TABLE material_price_settings IN SHARE MODE');
        settingsRows = (await client.query('SELECT data FROM material_price_settings WHERE singleton FOR SHARE')).rows;
      }
      const settings = runtimeSettings(settingsRows[0]?.data || defaults());
      await client.query('LOCK TABLE estimate_catalog IN SHARE ROW EXCLUSIVE MODE');
      const current = (await client.query('SELECT data FROM estimate_catalog WHERE id = $1', [input.catalogId])).rows[0]?.data;
      const unitValue = current ? (await client.query('SELECT data FROM estimate_units WHERE id = $1 FOR SHARE', [current.unitId])).rows[0]?.data?.value || '' : '';
      const result = updatedMaterial(current, input, unitValue, settings);
      if (result.status || result.unchanged) return result;
      const values = [input.catalogId, result.entry, result.entry.revision, input.expectedRevision];
      const cutoff = input.notAfter === undefined ? '' : ' AND clock_timestamp() < $5::timestamptz';
      if (cutoff) values.push(timestamp(input.notAfter));
      input.signal?.throwIfAborted();
      const updated = await client.query(`UPDATE estimate_catalog SET data = $2, revision = $3 WHERE id = $1 AND revision = $4${cutoff}`, values);
      if (!updated.rowCount) return cutoff ? { status: 422, error: 'Время запуска истекло; цена не изменена.' } : { status: 409 };
      const event = buildPriceHistoryEvent({ current, saved: result.entry, actor: ROBOT_ACTOR, unitValue, oldUnitValue: unitValue,
        runId: input.runId, sourceUrl: result.entry.priceObservation.sourceUrl, sourceTitle: result.entry.priceObservation.sourceTitle,
        conversion: result.entry.priceObservation.conversion,
        taxStatus: result.entry.priceObservation.taxStatus,
        originKey: `check:${result.check.id}`, reason: 'Автоматическое обновление цены.' });
      if (!event) fail('Изменение цены должно содержать событие истории.');
      Object.assign(result.check, { unitValue, catalogRevision: result.entry.revision, appliedAt: event.changedAt });
      await insertCheck(client, result.check);
      await insertHistory(client, event);
      input.signal?.throwIfAborted();
      const finalWindowError = priceWindowError(input);
      if (finalWindowError) throw Object.assign(new Error(finalWindowError.error), { code: 'PRICE_WINDOW_EXPIRED' });
      return { id: input.catalogId, revision: result.entry.revision, checkId: result.check.id };
    });
  }
  async function getPriceRuns({ limit } = {}) {
    if (!await exists()) return [];
    return (await database.query('SELECT data FROM material_price_runs ORDER BY started_at DESC, id LIMIT $1', [limitValue(limit)])).rows.map(({ data }) => data);
  }
  async function getPriceChecks({ runId, catalogId, limit } = {}) {
    if (!await exists()) return [];
    return (await database.query(`SELECT data FROM material_price_checks WHERE ($1::text IS NULL OR run_id = $1)
      AND ($2::text IS NULL OR catalog_id = $2) ORDER BY checked_at DESC, id LIMIT $3`, [runId || null, catalogId || null, limitValue(limit)])).rows.map(({ data }) => data);
  }
  const confirmMaterialPrice = input => applyMaterialPrice({ ...input, confirmOnly: true });
  return { getPriceSettings, savePriceSettings, runWithPriceLock, createPriceRun, finishPriceRun, getPriceRuns, getPriceChecks, recordPriceCheck, applyMaterialPrice, confirmMaterialPrice,
    ensurePriceSchema: () => mutate(async (client) => { await client.query(fs.readFileSync(schemaFile, 'utf8')); return { ready: true }; }) };
}

const store = defaultDatabase.enabled ? createPostgresMaterialPriceStore(defaultDatabase) : createFileMaterialPriceStore(__dirname);
module.exports = { ...store, DEFAULT_PRICE_SETTINGS, createFileMaterialPriceStore, createPostgresMaterialPriceStore, withFilePriceWrite, recoverMaterialPriceTransaction };
