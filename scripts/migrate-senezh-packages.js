const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeUnit } = require('../src/utils/materialPricePolicy');
const { materialPriceSourceIdentity } = require('../src/utils/materialPriceSourceIdentity');

const MIGRATION_ID = 'senezh-approved-containers-v1';
const TEMPLATE_ID = '2c83314d-f727-4c73-bca7-2d330ee288f6';
const OLD_UNIT_ID = '5c38ba16-8646-4748-87d8-fd6466a98671';
const TITLE = 'Сенеж антисептик трудновымываемый для древесины в тяжелых условиях эксплуатации';
const SPECS = [
  { id: 'b46adb9a-045e-4b5a-b5dd-6cc47f7dd256', sourceRow: 8, stageId: '2', stageTitle: 'Фундамент', amount: '=D6*E6', worksheetRow: 6 },
  { id: '3774fd09-588b-484e-b6b3-f1483f6db49e', sourceRow: 25, stageId: '3', stageTitle: 'Стены', amount: '=D24*E24', worksheetRow: 24 },
];
const key = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');
function fail(message, code = 'SENEZH_BASIS_UNPROVEN') { throw Object.assign(new Error(message), { code }); }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(field => [field, canonical(value[field])])) : value;
}
function hash(value) { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function atPath(value, path) { return path.reduce((current, field) => current[field], value); }
function configured(entry) {
  const tracking = entry.priceTracking;
  return entry.unitId === '1' && tracking?.packageSizeValue === '10' && Array.isArray(tracking.packageSizeUnits)
    && tracking.packageSizeUnits.length === 2 && tracking.packageSizeUnits.includes('кг') && tracking.packageSizeUnits.includes('л');
}
function hasExternalReferences(template, itemPath, worksheetRow) {
  const ownAmountPath = [...itemPath, 'formulas', 'amount'].join('.');
  const addresses = ['D' + worksheetRow, 'E' + worksheetRow];
  const column = value => [...value].reduce((result, letter) => result * 26 + letter.charCodeAt(0) - 64, 0);
  function referenced(formula, address) {
    const text = formula.replaceAll('$', '').toUpperCase();
    if (new RegExp(`(?<![A-Z\\d_])${address}(?!\\d)`, 'u').test(text)) return true;
    const [, letter, row] = address.match(/^([A-Z]+)(\d+)$/u);
    return [...text.matchAll(/([A-Z]+)(\d+)\s*:\s*([A-Z]+)(\d+)/gu)].some(([, left, top, right, bottom]) =>
      column(letter) >= Math.min(column(left), column(right)) && column(letter) <= Math.max(column(left), column(right))
      && Number(row) >= Math.min(Number(top), Number(bottom)) && Number(row) <= Math.max(Number(top), Number(bottom)));
  }
  function visit(value, path = []) {
    if (typeof value === 'string' && value.trim().startsWith('=')) return path.join('.') !== ownAmountPath && addresses.some(address => referenced(value, address));
    return value && typeof value === 'object' && Object.entries(value).some(([field, child]) => visit(child, [...path, field]));
  }
  return Boolean(visit(template));
}
function planSenezhPackageMigration({ catalog = [], units = [], templates = [] } = {}) {
  const targetUnits = units.filter(unit => unit.id === '1');
  if (targetUnits.length !== 1 || normalizeUnit(targetUnits[0].value) !== 'шт') fail('Не подтверждена существующая единица «шт.» с id 1.');
  const targetUnit = targetUnits[0], records = new Map(), modes = new Set();
  for (const spec of SPECS) {
    const matches = catalog.filter(entry => entry.id === spec.id);
    if (matches.length !== 1) fail(`Не найдена одна известная позиция ${spec.id}.`);
    const current = matches[0], unit = units.find(value => value.id === current.unitId);
    if (current.type !== 'material' || current.archived || key(current.title) !== key(TITLE) || key(current.category) !== key(spec.stageTitle)
      || current.source?.row !== spec.sourceRow || current.source?.sheet !== 'Смета'
      || !String(current.source?.key || '').endsWith(':' + spec.sourceRow)) fail(`Не подтверждена исходная строка Сенеж ${spec.id}.`);
    if (!Number.isSafeInteger(current.revision) || current.revision < 1) fail('Некорректная версия материала Сенеж.');
    const mode = current.unitId === OLD_UNIT_ID && normalizeUnit(unit?.value) === '10л' ? 'legacy'
      : configured(current) && normalizeUnit(unit?.value) === 'шт' ? 'configured' : null;
    if (!mode) fail(`Единица или утверждённая фасовка Сенеж ${spec.id} изменены.`);
    modes.add(mode); records.set(spec.id, { spec, current, mode, unit });
  }
  if (modes.size !== 1) fail('Обнаружен частичный ручной перенос базиса Сенеж; нужен отдельный проверенный план.');
  const mode = [...modes][0], occurrences = new Map(SPECS.map(spec => [spec.id, []]));
  for (const template of templates) {
    if (template.isTemplate === false) continue;
    for (const [stageIndex, stage] of (template.stages || []).entries()) for (const [groupIndex, group] of (stage.groups || []).entries()) {
      if (group.type !== 'material') continue;
      for (const [itemIndex, item] of (group.items || []).entries()) {
        if (!records.has(item.catalogId) && key(item.title) !== key(TITLE)) continue;
        const path = ['stages', stageIndex, 'groups', groupIndex, 'items', itemIndex];
        const spec = SPECS.find(value => String(stage.stageId) === value.stageId && key(stage.title) === key(value.stageTitle));
        if (!spec || template.id !== TEMPLATE_ID || key(item.title) !== key(TITLE)
          || (item.catalogId && item.catalogId !== spec.id)
          || item.formulas?.amount?.replace(/\s+/gu, '') !== spec.amount
          || Object.keys(item.formulas || {}).some(field => field !== 'amount')
          || item.quantityFormula !== undefined || item.priceFormula !== undefined
          || !Array.isArray(item.baseCells) || item.baseCells.length !== 2 || !item.baseCells.includes('price') || !item.baseCells.includes('quantity')
          || hasExternalReferences(template, path, spec.worksheetRow)) {
          fail('Связь строки шаблона Сенеж с исходным листом не подтверждена.', 'SENEZH_TEMPLATE_MAPPING_UNPROVEN');
        }
        if (mode === 'legacy' && normalizeUnit(item.unit) !== '10л'
          || mode === 'configured' && (normalizeUnit(item.unit) !== 'шт' || item.catalogId !== spec.id || item.unitId !== '1')) {
          fail('Базис строки шаблона Сенеж расходится со справочником.', 'SENEZH_TEMPLATE_MAPPING_UNPROVEN');
        }
        occurrences.get(spec.id).push({ template, item, path });
      }
    }
  }
  for (const spec of SPECS) if (occurrences.get(spec.id).length !== 1) fail(`Для ${spec.id} нужна ровно одна известная строка шаблона.`, 'SENEZH_TEMPLATE_MAPPING_UNPROVEN');
  const result = { migration: MIGRATION_ID, readOnly: true, entries: [], templates: [],
    priceChanges: 0, quantityChanges: 0, massVolumeConversion: false,
    basis: 'one approved physical can: supplier-declared 10 kg OR 10 L; no density assumption' };
  if (mode === 'legacy') {
    const templatePlan = new Map();
    for (const { spec, current, unit } of records.values()) {
      const suggested = { ...structuredClone(current), unitId: '1', priceTracking: { ...structuredClone(current.priceTracking || {}),
        packageSizeValue: '10', packageSizeUnits: ['кг', 'л'] } };
      const identityChanged = !isDeepStrictEqual(materialPriceSourceIdentity(current, unit.value), materialPriceSourceIdentity(suggested, targetUnit.value));
      if (identityChanged) delete suggested.priceObservation;
      result.entries.push({ id: current.id, expectedRevision: current.revision, current: structuredClone(current), suggested,
        oldUnit: unit.value, targetUnit: targetUnit.value, identityChanged });
      const occurrence = occurrences.get(spec.id)[0];
      let changed = templatePlan.get(occurrence.template.id);
      if (!changed) {
        changed = { id: occurrence.template.id, expectedRevision: occurrence.template.revision,
          current: structuredClone(occurrence.template), suggested: structuredClone(occurrence.template), itemChanges: [] };
        if (!Number.isSafeInteger(changed.expectedRevision) || changed.expectedRevision < 1) fail('Некорректная версия шаблона Сенеж.');
        templatePlan.set(occurrence.template.id, changed);
      }
      const newItem = { ...structuredClone(occurrence.item), catalogId: current.id, unitId: '1', unit: targetUnit.value };
      atPath(changed.suggested, occurrence.path.slice(0, -1))[occurrence.path.at(-1)] = newItem;
      changed.itemChanges.push({ catalogId: current.id, path: occurrence.path, current: structuredClone(occurrence.item), suggested: newItem });
    }
    result.templates = [...templatePlan.values()];
  }
  result.changes = { entries: result.entries.length, templates: result.templates.length,
    items: result.templates.reduce((sum, template) => sum + template.itemChanges.length, 0) };
  return result;
}
function review(input) { const plan = planSenezhPackageMigration(input); return { migration: MIGRATION_ID, plan, planSha256: hash(plan) }; }
async function migratePostgres(database, { apply = false, expectPlan } = {}) {
  if (apply && !/^[a-f\d]{64}$/u.test(expectPlan || '')) fail('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  return database.transaction(async client => {
    await client.query(apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '30s'");
    if (apply) {
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock(715640829, 1) AS locked');
      if (!lock?.locked) fail('Сейчас выполняется обновление цен; базис Сенеж не изменён.', 'PRICE_REFRESH_BUSY');
      await client.query('LOCK TABLE estimate_catalog, estimate_templates, estimate_units IN SHARE ROW EXCLUSIVE MODE');
    }
    const catalog = (await client.query('SELECT data, revision FROM estimate_catalog ORDER BY position, id')).rows;
    const units = (await client.query('SELECT data FROM estimate_units ORDER BY position, id')).rows.map(row => row.data);
    const templates = (await client.query('SELECT data, revision FROM estimate_templates ORDER BY position, id')).rows;
    for (const row of [...catalog, ...templates]) if (String(row.revision) !== String(row.data.revision)) fail('Версия записи расходится с данными.');
    const report = review({ catalog: catalog.map(row => row.data), units, templates: templates.map(row => row.data) });
    const summary = { ...report, mode: apply ? 'apply' : 'dry-run', applied: false,
      changes: report.plan.changes, priceChanges: 0, quantityChanges: 0, historyEvents: 0, savedEstimatesChanged: false };
    if (!apply || !report.plan.entries.length) return summary;
    if (expectPlan !== report.planSha256) fail('План Сенеж изменился после проверки. Выполните --dry-run снова.', 'SENEZH_PLAN_CHANGED');
    for (const [table, changes] of [['estimate_catalog', report.plan.entries], ['estimate_templates', report.plan.templates]]) {
      for (const change of changes) {
        const saved = { ...change.suggested, revision: change.expectedRevision + 1 };
        const result = await client.query(`UPDATE ${table} SET data = $2, revision = $3 WHERE id = $1 AND revision = $4 AND data = $5::jsonb`,
          [change.id, saved, saved.revision, change.expectedRevision, change.current]);
        if (result.rowCount !== 1) fail('Материал или шаблон Сенеж изменился во время миграции.', 'SENEZH_REVISION_CONFLICT');
      }
    }
    return { ...summary, applied: true };
  });
}
function parseArguments(argv) {
  const result = { apply: false }; let mode;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--apply' || value === '--dry-run') {
      if (mode && mode !== value) fail('Выберите один режим: --dry-run или --apply.');
      mode = value; result.apply = value === '--apply';
    } else if (['--expect-plan', '--output'].includes(value)) {
      const next = argv[++index]; if (!next || next.startsWith('--')) fail(`Укажите значение ${value}.`);
      result[value === '--expect-plan' ? 'expectPlan' : 'output'] = next;
    } else if (value === '--postgres') result.postgres = true;
    else if (value === '--help' || value === '-h') result.help = true;
    else fail(`Неизвестный параметр: ${value}`);
  }
  if (result.apply && !/^[a-f\d]{64}$/u.test(result.expectPlan || '')) fail('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  if (result.apply && result.output) fail('--output сохраняет план только в режиме --dry-run; результат --apply выводится в stdout.');
  return result;
}
async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  if (options.help) {
    console.log('node scripts/migrate-senezh-packages.js --postgres --dry-run [--output <NEW-private-plan.json>]');
    console.log('node scripts/migrate-senezh-packages.js --postgres --apply --expect-plan <sha256>'); return;
  }
  if (options.output && fs.existsSync(options.output)) fail('Файл плана уже существует. Выберите новый путь.');
  require('dotenv').config(); const database = require('../src/data/database');
  if (!database.enabled) fail('Миграция Сенеж применяется только к PostgreSQL.');
  let report;
  try { report = await migratePostgres(database, options); } finally { await database.close(); }
  if (options.output) fs.writeFileSync(options.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const { plan, ...summary } = report; console.log(JSON.stringify(summary)); return report;
}
if (require.main === module) main().catch(error => { console.error('Миграция Сенеж не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { MIGRATION_ID, SPECS, TITLE, TEMPLATE_ID, OLD_UNIT_ID, planSenezhPackageMigration, review, migratePostgres, parseArguments, main };
