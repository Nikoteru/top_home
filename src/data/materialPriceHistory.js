const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const database = require('./database');
const { normalizeMaterialPriceConversion } = require('../utils/materialPriceConversion');

const HISTORY_FILE = 'material-price-history.json';
const JOURNAL_FILE = 'material-price-transaction.json';
const ROBOT_ACTOR = Object.freeze({ type: 'robot', id: 'material-price-updater' });
const schemaFile = path.join(__dirname, 'material-price-history-schema.sql');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return structuredClone(fallback); throw error; } }
function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function text(value, field, max = 500, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) throw new Error(`Некорректное поле истории: ${field}.`);
  return value.trim();
}
// Snapshots mirror existing catalog/unit/account data. Do not introduce stricter
// limits here: units and account names predate this audit and may contain newlines.
function snapshot(value, field, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string') throw new Error(`Invalid history snapshot: ${field}.`);
  return value;
}
function price(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 100 || !/^\d+(?:[.,]\d+)?$/u.test(value)) throw new Error('Некорректная цена в истории.');
  return value.replace(',', '.');
}
function priceKey(value) {
  const source = price(value); if (!source) return '';
  const [whole, fraction = ''] = source.split('.'); const tail = fraction.replace(/0+$/u, '');
  return `${whole.replace(/^0+(?=\d)/u, '')}${tail ? `.${tail}` : ''}`;
}
function normalizeActor(actor) {
  if (!object(actor) || !actor.id) return { type: 'unknown', id: 'unknown' };
  if (actor.type === 'robot') return { ...ROBOT_ACTOR };
  if (!['user', 'unknown'].includes(actor.type)) throw new Error('Некорректный автор изменения цены.');
  return { type: actor.type, id: text(actor.id, 'автор', 200),
    ...(actor.username !== undefined ? { username: snapshot(actor.username, 'логин') } : {}),
    ...(actor.role !== undefined ? { role: text(actor.role, 'роль', 100) } : {}) };
}
function normalizeEvent(event) {
  if (!object(event)) throw new Error('Некорректное событие изменения цены.');
  const time = new Date(event.changedAt);
  if (typeof event.changedAt !== 'string' || !Number.isFinite(time.getTime())) throw new Error('Некорректная дата изменения цены.');
  if (event.catalogRevision !== null && (!Number.isSafeInteger(event.catalogRevision) || event.catalogRevision < 1)) throw new Error('Некорректная версия материала.');
  const saved = { id: event.id ? text(event.id, 'идентификатор', 200) : randomUUID(), catalogId: text(event.catalogId, 'материал', 200),
    changedAt: time.toISOString(), oldPrice: price(event.oldPrice), newPrice: price(event.newPrice), actor: normalizeActor(event.actor),
    catalogTitle: snapshot(event.catalogTitle, 'название', true), unitId: text(event.unitId, 'единица', 200, true),
    unitValue: snapshot(event.unitValue, 'обозначение единицы', true), catalogRevision: event.catalogRevision };
  for (const field of ['oldUnitValue', 'reason', 'sourceTitle']) {
    if (event[field] !== undefined) saved[field] = snapshot(event[field], field, true);
  }
  for (const [field, max] of [['oldUnitId', 200], ['oldType', 40], ['newType', 40],
    ['runId', 200], ['originKey', 600], ['timeBasis', 80]]) {
    if (event[field] !== undefined) saved[field] = text(event[field], field, max, true);
  }
  if (event.sourceUrl) {
    const url = new URL(text(event.sourceUrl, 'источник', 2048));
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('История принимает только HTTPS-источники.');
    saved.sourceUrl = url.href;
  }
  if (saved.actor.type === 'robot' && event.taxStatus !== undefined) {
    if (!['included', 'not-stated'].includes(event.taxStatus)) throw new Error('Некорректная отметка НДС в истории цены.');
    saved.taxStatus = event.taxStatus;
  }
  if (saved.actor.type === 'robot' && event.conversion !== undefined) {
    const conversion = normalizeMaterialPriceConversion(event.conversion);
    if (!conversion) throw new Error('Некорректные данные пересчёта цены в истории.');
    saved.conversion = conversion;
  }
  return saved;
}
function buildPriceHistoryEvent({ current, saved, actor, unitValue = '', oldUnitValue = '', changedAt = new Date().toISOString(), reason, sourceUrl, sourceTitle, runId, originKey, conversion, taxStatus }) {
  if (saved.type !== 'material') return null;
  const oldPrice = current?.type === 'material' ? current.price ?? '' : '';
  if (priceKey(oldPrice) === priceKey(saved.price)) return null;
  return normalizeEvent({ catalogId: saved.id, changedAt, oldPrice, newPrice: saved.price ?? '', actor, catalogTitle: saved.title,
    unitId: saved.unitId, unitValue, catalogRevision: saved.revision, oldUnitId: current?.unitId ?? '', oldUnitValue,
    oldType: current?.type ?? '', newType: saved.type, reason, sourceUrl, sourceTitle, runId,
    ...(conversion !== undefined ? { conversion } : {}),
    ...(taxStatus !== undefined ? { taxStatus } : {}),
    originKey: originKey || `catalog:${saved.id}:revision:${saved.revision}` });
}
async function insertHistory(client, event, { allowExisting = false } = {}) {
  const saved = normalizeEvent(event);
  const result = await client.query(`INSERT INTO material_price_history (id, catalog_id, changed_at, origin_key, data)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (origin_key) DO NOTHING`, [saved.id, saved.catalogId, saved.changedAt, saved.originKey || null, saved]);
  if (!result.rowCount && !allowExisting) throw Object.assign(new Error('Событие изменения цены уже существует.'), { code: 'PRICE_HISTORY_CONFLICT' });
  return { ...saved, inserted: Boolean(result.rowCount) };
}
function appendHistory(entries, event, { allowExisting = false } = {}) {
  const saved = normalizeEvent(event);
  if (saved.originKey && entries.some((entry) => entry.originKey === saved.originKey)) {
    if (allowExisting) return entries;
    throw new Error('Событие изменения цены уже существует.');
  }
  return [saved, ...entries];
}
function acquireFileLease(file) {
  const token = randomUUID();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return () => { if (readJson(file, null)?.token === token) fs.unlinkSync(file); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let original; try { original = fs.readFileSync(file, 'utf8'); } catch (failure) { if (failure.code === 'ENOENT') continue; throw failure; }
      let owner; try { owner = JSON.parse(original); } catch { /* A crashed creator may leave a partial lease. */ }
      if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) {
        try { if (Date.now() - fs.statSync(file).mtimeMs < 300000) return null; } catch (failure) { if (failure.code === 'ENOENT') continue; throw failure; }
      } else {
        try { process.kill(owner.pid, 0); return null; } catch (failure) { if (failure.code !== 'ESRCH') return null; }
      }
      try { if (fs.readFileSync(file, 'utf8') === original) fs.unlinkSync(file); } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    }
  }
  return null;
}
function pendingFileTransaction(directory) {
  const journal = readJson(path.join(directory, JOURNAL_FILE), null);
  if (journal && (![1, 2].includes(journal.version) || !Array.isArray(journal.catalog) || !Array.isArray(journal.checks)
    || (journal.version === 2 && !Array.isArray(journal.history))
    || (journal.history !== undefined && !Array.isArray(journal.history)))) throw new Error('Повреждён журнал обновления цен.');
  return journal;
}
function recoverFilePriceTransaction(directory) {
  const journal = pendingFileTransaction(directory); if (!journal) return null;
  if (journal.history !== undefined) writeJson(path.join(directory, HISTORY_FILE), journal.history);
  writeJson(path.join(directory, 'material-price-checks.json'), journal.checks);
  writeJson(path.join(directory, 'estimate-catalog.json'), journal.catalog);
  fs.unlinkSync(path.join(directory, JOURNAL_FILE)); return journal;
}
function withFilePriceWrite(directory, work) {
  const release = acquireFileLease(path.join(directory, 'material-price-write.lock'));
  if (!release) return { status: 409, error: 'Справочник сейчас обновляется. Повторите сохранение.' };
  try { recoverFilePriceTransaction(directory); return work(); } finally { release(); }
}
function recoverMaterialPriceTransaction(directory) {
  const pending = pendingFileTransaction(directory); if (!pending) return null;
  withFilePriceWrite(directory, () => undefined); return pending;
}
function readFileHistory(directory) { return pendingFileTransaction(directory)?.history || readJson(path.join(directory, HISTORY_FILE), []); }
function commitFilePriceTransaction(directory, { catalog, checks, history }) {
  if (!Array.isArray(catalog) || !Array.isArray(checks) || !Array.isArray(history)) throw new Error('Некорректная транзакция истории цен.');
  // The journal is the commit point; readers use its complete snapshot until recovery finishes.
  writeJson(path.join(directory, JOURNAL_FILE), { version: 2, catalog, checks, history });
  recoverFilePriceTransaction(directory);
}
function cursorOptions({ limit = 50, before } = {}) {
  const count = Number(limit); const result = { limit: Number.isSafeInteger(count) && count > 0 ? Math.min(count, 1000) : 50, time: null, id: null };
  if (!before) return result;
  if (typeof before !== 'string' || before.length > 300) return null;
  const parts = before.split('|'); const time = new Date(parts[0]);
  if (parts.length > 2 || !/^\d{4}-\d{2}-\d{2}T/u.test(parts[0]) || !Number.isFinite(time.getTime()) || (parts.length === 2 && !parts[1])) return null;
  return { ...result, time: time.toISOString(), id: parts[1] || null };
}
function historyRows(entries, catalogId, options) {
  return entries.filter((entry) => entry.catalogId === catalogId && (!options.time || entry.changedAt < options.time
    || (options.id && entry.changedAt === options.time && entry.id < options.id)))
    .sort((a, b) => a.changedAt < b.changedAt ? 1 : a.changedAt > b.changedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0).slice(0, options.limit);
}
function requestedCatalogIds(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(value => typeof value === 'string' && value.trim() && value.length <= 200
    && !/[\u0000-\u001f]/u.test(value)).map(value => value.trim()))];
}
function actualPriceChange(event) {
  try { return priceKey(event.oldPrice) !== priceKey(event.newPrice); } catch { return false; }
}
function latestHistoryRows(entries, ids) {
  const wanted = new Set(ids), latest = new Map();
  for (const event of entries) {
    if (!object(event) || !wanted.has(event.catalogId) || !actualPriceChange(event)) continue;
    const previous = latest.get(event.catalogId);
    if (!previous || event.changedAt > previous.changedAt || event.changedAt === previous.changedAt && event.id > previous.id) latest.set(event.catalogId, event);
  }
  return ids.filter(id => latest.has(id)).map(id => latest.get(id));
}
function backfillEvent(check, run) {
  if (check.status !== 'updated' || run?.mode !== 'apply' || priceKey(check.oldPrice) === priceKey(check.newPrice)) return null;
  return normalizeEvent({ catalogId: check.catalogId, changedAt: check.checkedAt, oldPrice: check.oldPrice ?? '', newPrice: check.newPrice ?? '',
    actor: ROBOT_ACTOR, catalogTitle: check.catalogTitle ?? '', unitId: check.unitId ?? '', unitValue: check.unitValue ?? '',
    catalogRevision: check.catalogRevision ?? null, runId: run.id, sourceUrl: check.sourceUrl, sourceTitle: check.sourceTitle,
    ...(check.conversion !== undefined ? { conversion: check.conversion } : {}),
    originKey: `check:${check.id}`, timeBasis: 'check-start', reason: 'Перенесено из журнала автообновления; указано время начала проверки.' });
}
function createFileMaterialPriceHistoryStore(directory) {
  function getPriceHistory(catalogId, args) {
    const options = cursorOptions(args); if (!options) return [];
    recoverMaterialPriceTransaction(directory);
    return historyRows(readFileHistory(directory), catalogId, options);
  }
  function getLatestPriceChanges(catalogIds) {
    const ids = requestedCatalogIds(catalogIds); if (!ids.length) return [];
    recoverMaterialPriceTransaction(directory);
    return latestHistoryRows(readFileHistory(directory), ids);
  }
  function migratePriceHistory({ apply = false } = {}) {
    const perform = () => {
      const existing = readFileHistory(directory); let history = existing; let eligible = 0; let inserted = 0; let invalid = 0;
      const runs = new Map(readJson(path.join(directory, 'material-price-runs.json'), []).map((run) => [run.id, run]));
      for (const check of readJson(path.join(directory, 'material-price-checks.json'), [])) {
        let event; try { event = backfillEvent(check, runs.get(check.runId)); } catch { invalid += 1; continue; }
        if (!event) continue; eligible += 1;
        const next = appendHistory(history, event, { allowExisting: true }); if (next !== history) inserted += 1; history = next;
      }
      if (apply && inserted) writeJson(path.join(directory, HISTORY_FILE), history);
      return { applied: apply, eligible, inserted: apply ? inserted : 0, pending: apply ? 0 : inserted, skipped: eligible - inserted, invalid };
    };
    return apply ? withFilePriceWrite(directory, perform) : perform();
  }
  return { getPriceHistory, getLatestPriceChanges, migratePriceHistory, ensureHistorySchema: async () => ({ ready: true }) };
}
const ensureHistorySchema = (client) => client.query(fs.readFileSync(schemaFile, 'utf8'));
function createPostgresMaterialPriceHistoryStore(db) {
  const exists = async (client) => (await client.query("SELECT to_regclass('top_home.material_price_history') IS NOT NULL AS ready")).rows[0].ready;
  async function getPriceHistory(catalogId, args) {
    const options = cursorOptions(args); if (!options || !await exists(db)) return [];
    const result = await db.query(`SELECT data FROM material_price_history WHERE catalog_id = $1
      AND ($2::timestamptz IS NULL OR changed_at < $2 OR ($3::text IS NOT NULL AND changed_at = $2 AND id < $3))
      ORDER BY changed_at DESC, id DESC LIMIT $4`, [catalogId, options.time, options.id, options.limit]);
    return result.rows.map(({ data }) => data);
  }
  async function getLatestPriceChanges(catalogIds) {
    const ids = requestedCatalogIds(catalogIds); if (!ids.length || !await exists(db)) return [];
    const result = await db.query(`SELECT DISTINCT ON (catalog_id) catalog_id, data FROM material_price_history
      WHERE catalog_id = ANY($1::text[]) AND CASE WHEN
        (NOT (data ? 'oldPrice') OR jsonb_typeof(data->'oldPrice') = 'string')
        AND (NOT (data ? 'newPrice') OR jsonb_typeof(data->'newPrice') = 'string')
        AND length(COALESCE(data->>'oldPrice', '')) <= 100 AND length(COALESCE(data->>'newPrice', '')) <= 100
        AND COALESCE(data->>'oldPrice', '') ~ '^([0-9]+([.,][0-9]+)?)?$'
        AND COALESCE(data->>'newPrice', '') ~ '^([0-9]+([.,][0-9]+)?)?$'
      THEN NULLIF(replace(data->>'oldPrice', ',', '.'), '')::numeric
        IS DISTINCT FROM NULLIF(replace(data->>'newPrice', ',', '.'), '')::numeric
      ELSE false END
      ORDER BY catalog_id, changed_at DESC, id DESC`, [ids]);
    const latest = new Map(result.rows.map(({ catalog_id, data }) => [catalog_id, data]));
    return ids.filter(id => latest.has(id)).map(id => latest.get(id));
  }
  function migratePriceHistory({ apply = false } = {}) {
    return db.transaction(async (client) => {
      await client.query(apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '15s'");
      if (apply) await ensureHistorySchema(client);
      const ready = await exists(client);
      const source = (await client.query("SELECT to_regclass('top_home.material_price_checks') IS NOT NULL AND to_regclass('top_home.material_price_runs') IS NOT NULL AS ready")).rows[0].ready;
      if (!source) return { applied: apply, eligible: 0, inserted: 0, pending: 0, skipped: 0, invalid: 0 };
      const rows = await client.query(`SELECT c.data AS check_data, r.data AS run_data FROM material_price_checks c
        JOIN material_price_runs r ON r.id = c.run_id WHERE c.data->>'status' = 'updated' AND r.data->>'mode' = 'apply' ORDER BY c.checked_at, c.id`);
      const origins = new Set(ready ? (await client.query('SELECT origin_key FROM material_price_history WHERE origin_key IS NOT NULL')).rows.map((row) => row.origin_key) : []);
      let eligible = 0; let inserted = 0; let pending = 0; let invalid = 0;
      for (const row of rows.rows) {
        let event; try { event = backfillEvent(row.check_data, row.run_data); } catch { invalid += 1; continue; }
        if (!event) continue; eligible += 1;
        if (origins.has(event.originKey)) continue;
        origins.add(event.originKey); pending += 1;
        if (apply && (await insertHistory(client, event, { allowExisting: true })).inserted) inserted += 1;
      }
      return { applied: apply, eligible, inserted, pending: apply ? 0 : pending, skipped: eligible - pending, invalid };
    });
  }
  return { getPriceHistory, getLatestPriceChanges, migratePriceHistory, ensureHistorySchema: () => db.transaction(async (client) => { await ensureHistorySchema(client); return { ready: true }; }) };
}
const store = database.enabled ? createPostgresMaterialPriceHistoryStore(database) : createFileMaterialPriceHistoryStore(__dirname);
module.exports = { ...store, ROBOT_ACTOR, createFileMaterialPriceHistoryStore, createPostgresMaterialPriceHistoryStore,
  buildPriceHistoryEvent, normalizeEvent, normalizeActor, insertHistory, appendHistory, acquireFileLease, withFilePriceWrite,
  readFileHistory, commitFilePriceTransaction, recoverFilePriceTransaction, recoverMaterialPriceTransaction, ensureHistorySchema };
