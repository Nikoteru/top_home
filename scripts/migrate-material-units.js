const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { planMaterialUnitMigration } = require('../src/utils/materialUnitMigration');

const MIGRATION_ID = 'material-unit-bases-v1';
const ACTOR = Object.freeze({ type: 'unknown', id: MIGRATION_ID });
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
function hash(value) { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function review(input) {
  const plan = planMaterialUnitMigration(input);
  return { migration: MIGRATION_ID, inputSha256: hash(input), planSha256: hash(plan), plan };
}
function reason(change) {
  const basis = change.basis;
  const calculation = basis.kind === 'historical-volume-price-labelled-piece'
    ? `${change.current.price} × ${basis.volumePerPiece}`
    : `${change.current.price} / ${basis.divisor}`;
  return `Миграция исторического базиса единицы: ${basis.oldUnit} → ${basis.targetUnit}; ${calculation} = ${change.suggested.price}. Это пересчёт прежней цены, не новая рыночная котировка.`;
}
async function migratePostgres(database, { apply = false, expectPlan, changedAt = new Date().toISOString() } = {}) {
  if (apply && !/^[a-f\d]{64}$/u.test(expectPlan || '')) throw new Error('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  const { buildPriceHistoryEvent, insertHistory } = require('../src/data/materialPriceHistory');
  return database.transaction(async client => {
    await client.query(apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    if (apply) {
      // Same advisory key as the scheduled updater: unit changes and a market
      // refresh cannot compute or apply prices against different unit bases.
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock(715640829, 1) AS locked');
      if (!lock?.locked) throw Object.assign(new Error('Сейчас выполняется обновление цен. Дождитесь его завершения.'), { code: 'PRICE_REFRESH_BUSY' });
      await client.query('LOCK TABLE estimate_catalog, estimate_templates, estimate_units IN SHARE ROW EXCLUSIVE MODE');
    }
    const catalogRows = (await client.query('SELECT data, revision FROM estimate_catalog ORDER BY position, id')).rows;
    const units = (await client.query('SELECT data FROM estimate_units ORDER BY position, id')).rows.map(row => row.data);
    const templateRows = (await client.query('SELECT data, revision FROM estimate_templates ORDER BY position, id')).rows;
    for (const row of [...catalogRows, ...templateRows]) {
      if (!Number.isSafeInteger(row.data.revision) || row.data.revision < 1 || String(row.revision) !== String(row.data.revision)) {
        throw new Error('Версия записи расходится с данными; миграция не выполняется.');
      }
    }
    const input = { catalog: catalogRows.map(row => row.data), units, templates: templateRows.map(row => row.data) };
    const report = review(input), { plan } = report;
    const summary = { migration: MIGRATION_ID, mode: apply ? 'apply' : 'dry-run', applied: false,
      planSha256: report.planSha256, inputSha256: report.inputSha256, changes: plan.changes,
      warnings: plan.warnings, historyEvents: 0, savedEstimatesChanged: false };
    if (!apply || !plan.entries.length) return { ...report, ...summary };
    if (expectPlan !== report.planSha256) throw Object.assign(new Error('План изменился после проверки. Выполните --dry-run снова.'), { code: 'UNIT_PLAN_CHANGED' });
    if (plan.warnings.some(warning => warning.code !== 'RATE_ROUNDING')) {
      throw Object.assign(new Error('В плане есть неподтверждённые базисы или формулы. Нельзя применить его частично.'), { code: 'UNIT_PLAN_UNPROVEN' });
    }
    const { rows: [history] } = await client.query("SELECT to_regclass('top_home.material_price_history') IS NOT NULL AS ready");
    if (!history?.ready) throw new Error('Сначала выполните миграцию журнала изменений цен.');
    for (const change of plan.entries) {
      const saved = { ...change.suggested, revision: change.expectedRevision + 1 };
      const result = await client.query(`UPDATE estimate_catalog SET data = $2, revision = $3
        WHERE id = $1 AND revision = $4 AND data = $5::jsonb`,
      [change.id, saved, saved.revision, change.expectedRevision, change.current]);
      if (result.rowCount !== 1) throw Object.assign(new Error('Материал изменился во время миграции.'), { code: 'UNIT_CATALOG_CONFLICT' });
      const oldUnit = units.find(unit => unit.id === change.current.unitId)?.value || '';
      const unit = units.find(unit => unit.id === saved.unitId)?.value || '';
      const event = buildPriceHistoryEvent({ current: change.current, saved, actor: ACTOR, changedAt,
        oldUnitValue: oldUnit, unitValue: unit, reason: reason(change), originKey: `${MIGRATION_ID}:${change.id}` });
      if (event) { await insertHistory(client, event); summary.historyEvents++; }
    }
    for (const change of plan.templates) {
      const saved = { ...change.suggested, revision: change.expectedRevision + 1 };
      const result = await client.query(`UPDATE estimate_templates SET data = $2, revision = $3
        WHERE id = $1 AND revision = $4 AND data = $5::jsonb`,
      [change.id, saved, saved.revision, change.expectedRevision, change.current]);
      if (result.rowCount !== 1) throw Object.assign(new Error('Шаблон изменился во время миграции.'), { code: 'UNIT_TEMPLATE_CONFLICT' });
    }
    // Only catalog entries and templates above are updated. Saved estimate_runs,
    // their worksheet values, parameters and project links stay as snapshots.
    return { ...report, ...summary, applied: true };
  });
}
function parseArguments(argv) {
  const result = { apply: false }; let mode;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--dry-run' || value === '--apply') {
      if (mode && mode !== value) throw new Error('Выберите один режим: --dry-run или --apply.');
      mode = value; result.apply = value === '--apply';
    } else if (['--input', '--output', '--expect-plan'].includes(value)) {
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`Укажите значение ${value}.`);
      result[{ '--input': 'input', '--output': 'output', '--expect-plan': 'expectPlan' }[value]] = next;
    } else if (value === '--postgres') result.postgres = true;
    else if (value === '--help' || value === '-h') result.help = true;
    else throw new Error(`Неизвестный параметр: ${value}`);
  }
  if (result.input && (result.apply || result.postgres)) throw new Error('--input предназначен только для проверки сохранённого снимка без подключения к БД.');
  if (result.apply && !/^[a-f\d]{64}$/u.test(result.expectPlan || '')) throw new Error('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  if (result.apply && result.output) throw new Error('--output сохраняет план только в режиме --dry-run; результат --apply выводится в stdout.');
  return result;
}
async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  if (options.help) {
    console.log('node scripts/migrate-material-units.js --postgres --dry-run [--output <private-plan.json>]');
    console.log('node scripts/migrate-material-units.js --postgres --apply --expect-plan <sha256>');
    console.log('node scripts/migrate-material-units.js --input <snapshot.json> [--output <private-plan.json>]');
    return;
  }
  if (options.output && fs.existsSync(options.output)) throw new Error('Файл плана уже существует. Выберите новый путь.');
  let report;
  if (options.input) report = { ...review(JSON.parse(fs.readFileSync(options.input, 'utf8'))), mode: 'dry-run', applied: false };
  else {
    require('dotenv').config();
    const database = require('../src/data/database');
    if (!database.enabled) throw new Error('Миграция применяется только к PostgreSQL; для проверки JSON используйте --input.');
    try { report = await migratePostgres(database, options); } finally { await database.close(); }
  }
  if (options.output) fs.writeFileSync(options.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const { plan, ...summary } = report;
  console.log(JSON.stringify({ ...summary, changes: plan.changes, warnings: plan.warnings }));
  return report;
}
if (require.main === module) main().catch(error => { console.error('Миграция единиц не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { MIGRATION_ID, ACTOR, review, migratePostgres, parseArguments, main };
