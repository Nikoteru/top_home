const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeUnit } = require('../src/utils/materialPricePolicy');
const { materialPriceSourceIdentity } = require('../src/utils/materialPriceSourceIdentity');

const MIGRATION_ID = 'izospan-am-one-roll-70m2-v1';
const TEMPLATE_ID = '2c83314d-f727-4c73-bca7-2d330ee288f6';
const MATCH_TITLE = 'Изоспан АМ 90 г/м² 43.75х1.6 м';
const SOURCE_URL = 'https://emwoody.ru/shop/izolyaczionnye-materialy/gidro-vetrozashhitnye-membrany/izospan-am-70-m2-gidro-vetrozashhitnaya-diffuzionnaya-membrana-dlya-krovli-i-fasada/';
const SPECS = [
  { id: '7b8a33a1-f594-4129-a10e-c70e6a8812d6', sourceRow: 37, stageTitle: 'Кровля', stageId: '4', amount: '=D37*E37', worksheetRow: 37,
    oldTitle: 'Мембрана ИЗОСПАН гидро-ветрозащитная AM, 85г/м2 43.75 м 1.6 м',
    newTitle: 'Мембрана ИЗОСПАН гидро-ветрозащитная AM, 90 г/м², рулон 70 м² (43.75х1.6 м)',
    oldQuantity: '=E46/50', newQuantity: '=E46/70' },
  { id: 'fb576fea-973f-4c81-a690-f9c96644d223', sourceRow: 84, stageTitle: 'Отделка', amount: '=D86*E86', worksheetRow: 86,
    oldTitle: 'Изоспан АМ', newTitle: 'Изоспан АМ, рулон 70 м², 90 г/м² (43.75х1.6 м)' },
];
const key = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');
const expression = value => typeof value === 'string' ? value.replace(/\s+/gu, '') : '';
function fail(message, code = 'IZOSPAN_AM_BASIS_UNPROVEN') { throw Object.assign(new Error(message), { code }); }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(field => [field, canonical(value[field])])) : value;
}
function hash(value) { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function atPath(value, path) { return path.reduce((current, field) => current[field], value); }
function configured(entry, spec) {
  const tracking = entry.priceTracking;
  return key(entry.title) === key(spec.newTitle) && tracking?.matchTitle === MATCH_TITLE && tracking?.packageSizeValue === '70'
    && isDeepStrictEqual(tracking.packageSizeUnits, ['м²']) && tracking.sourceUrls?.includes(SOURCE_URL);
}
function sourceUrls(tracking) {
  const urls = tracking?.sourceUrls === undefined ? [] : tracking.sourceUrls;
  if (!Array.isArray(urls) || urls.length > 5) fail('Проверьте явные ссылки Изоспан АМ.');
  for (const value of urls) {
    let url; try { if (typeof value !== 'string') throw Error(); url = new URL(value); } catch { fail('Некорректная ссылка Изоспан АМ.'); }
    if (url.protocol !== 'https:' || url.username || url.password) fail('Ссылки Изоспан АМ должны быть HTTPS без учётных данных.');
  }
  const result = urls.includes(SOURCE_URL) ? [...urls] : [...urls, SOURCE_URL];
  if (result.length > 5) fail('Существующие ссылки Изоспан АМ сохранены: нет места для новой подтверждённой ссылки.', 'IZOSPAN_AM_SOURCE_LIMIT');
  return result;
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
function planIzospanAmMigration({ catalog = [], units = [], templates = [] } = {}) {
  const unitMatches = units.filter(unit => unit.id === '1');
  if (unitMatches.length !== 1 || normalizeUnit(unitMatches[0].value) !== 'шт') fail('Не подтверждена единица одной физической штуки с id1.');
  const unit = unitMatches[0], records = new Map(), modes = new Set();
  for (const spec of SPECS) {
    const matches = catalog.filter(entry => entry.id === spec.id);
    if (matches.length !== 1) fail(`Нужна одна известная позиция Изоспан АМ ${spec.id}.`);
    const current = matches[0];
    if (current.type !== 'material' || current.archived || current.unitId !== '1' || key(current.category) !== key(spec.stageTitle)
      || current.source?.row !== spec.sourceRow || current.source?.sheet !== 'Смета' || !String(current.source?.key || '').endsWith(':' + spec.sourceRow)
      || !Number.isSafeInteger(current.revision) || current.revision < 1) fail(`Исходная позиция Изоспан АМ ${spec.id} изменена.`);
    const mode = key(current.title) === key(spec.oldTitle) ? 'legacy' : configured(current, spec) ? 'configured' : null;
    if (!mode) fail(`Название или разрешённая фасовка Изоспан АМ ${spec.id} не подтверждены.`);
    modes.add(mode); records.set(spec.id, { spec, current });
  }
  if (modes.size !== 1) fail('Обнаружена частичная настройка Изоспан АМ; нужен отдельный проверенный план.');
  const mode = [...modes][0], occurrences = new Map(SPECS.map(spec => [spec.id, []]));
  for (const template of templates) {
    if (template.isTemplate === false) continue;
    for (const [stageIndex, stage] of (template.stages || []).entries()) for (const [groupIndex, group] of (stage.groups || []).entries()) {
      if (group.type !== 'material') continue;
      for (const [itemIndex, item] of (group.items || []).entries()) {
        const titleSpec = SPECS.find(spec => [spec.oldTitle, spec.newTitle].some(title => key(title) === key(item.title)));
        if (!records.has(item.catalogId) && !titleSpec) continue;
        const spec = SPECS.find(value => key(stage.title) === key(value.stageTitle)
          && (value.stageId === undefined || String(stage.stageId) === value.stageId));
        const path = ['stages', stageIndex, 'groups', groupIndex, 'items', itemIndex];
        const allowedFormulaFields = spec?.oldQuantity ? ['amount', 'quantity'] : ['amount'];
        if (!spec || template.id !== TEMPLATE_ID || key(item.title) !== key(mode === 'legacy' ? spec.oldTitle : spec.newTitle)
          || item.catalogId && item.catalogId !== spec.id || normalizeUnit(item.unit) !== 'шт'
          || expression(item.formulas?.amount) !== spec.amount
          || Object.keys(item.formulas || {}).some(field => !allowedFormulaFields.includes(field))
          || item.quantityFormula !== undefined || item.priceFormula !== undefined
          || !Array.isArray(item.baseCells) || !item.baseCells.includes('price') || item.baseCells.includes('amount')
          || spec.oldQuantity && (item.baseCells.length !== 1 || item.quantity !== undefined
            || expression(item.formulas?.quantity) !== (mode === 'legacy' ? spec.oldQuantity : spec.newQuantity))
          || !spec.oldQuantity && (item.baseCells.length !== 2 || !item.baseCells.includes('quantity'))
          || mode === 'configured' && (item.catalogId !== spec.id || item.unitId !== '1')
          || hasExternalReferences(template, path, spec.worksheetRow)) {
          fail('Связь или формула строки Изоспан АМ изменена; автоматический перенос не выполняется.', 'IZOSPAN_AM_TEMPLATE_UNPROVEN');
        }
        occurrences.get(spec.id).push({ template, item, path });
      }
    }
  }
  for (const spec of SPECS) if (occurrences.get(spec.id).length !== 1) fail('Для каждой позиции Изоспан АМ нужна ровно одна известная строка шаблона.', 'IZOSPAN_AM_TEMPLATE_UNPROVEN');
  const result = { migration: MIGRATION_ID, readOnly: true, entries: [], templates: [], priceChanges: 0, unitChanges: 0,
    approvedProduct: { areaPerRollM2: '70', surfaceDensityGPerM2: '90', lengthM: '43.75', widthM: '1.6', physicalItemsPerCatalogUnit: 1 },
    quantityCorrections: [] };
  if (mode === 'legacy') {
    const templatePlans = new Map();
    for (const { spec, current } of records.values()) {
      const suggested = { ...structuredClone(current), title: spec.newTitle, priceTracking: { ...structuredClone(current.priceTracking || {}),
        matchTitle: MATCH_TITLE, packageSizeValue: '70', packageSizeUnits: ['м²'], sourceUrls: sourceUrls(current.priceTracking) } };
      const identityChanged = !isDeepStrictEqual(materialPriceSourceIdentity(current, unit.value), materialPriceSourceIdentity(suggested, unit.value));
      if (identityChanged) delete suggested.priceObservation;
      result.entries.push({ id: current.id, expectedRevision: current.revision, current: structuredClone(current), suggested, identityChanged });
      const occurrence = occurrences.get(spec.id)[0];
      let changed = templatePlans.get(occurrence.template.id);
      if (!changed) {
        changed = { id: occurrence.template.id, expectedRevision: occurrence.template.revision,
          current: structuredClone(occurrence.template), suggested: structuredClone(occurrence.template), itemChanges: [] };
        if (!Number.isSafeInteger(changed.expectedRevision) || changed.expectedRevision < 1) fail('Некорректная версия шаблона Изоспан АМ.');
        templatePlans.set(occurrence.template.id, changed);
      }
      const newItem = { ...structuredClone(occurrence.item), title: spec.newTitle, unit: unit.value, unitId: '1', catalogId: current.id };
      if (spec.newQuantity) {
        newItem.formulas.quantity = spec.newQuantity;
        result.quantityCorrections.push({ catalogId: current.id, oldFormula: spec.oldQuantity, newFormula: spec.newQuantity });
      }
      atPath(changed.suggested, occurrence.path.slice(0, -1))[occurrence.path.at(-1)] = newItem;
      changed.itemChanges.push({ catalogId: current.id, path: occurrence.path, current: structuredClone(occurrence.item), suggested: newItem });
    }
    result.templates = [...templatePlans.values()];
  }
  result.changes = { entries: result.entries.length, templates: result.templates.length,
    items: result.templates.reduce((sum, template) => sum + template.itemChanges.length, 0), quantityFormulas: result.quantityCorrections.length };
  return result;
}
function review(input) { const plan = planIzospanAmMigration(input); return { migration: MIGRATION_ID, plan, planSha256: hash(plan) }; }
async function migratePostgres(database, { apply = false, expectPlan } = {}) {
  if (apply && !/^[a-f\d]{64}$/u.test(expectPlan || '')) fail('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  return database.transaction(async client => {
    await client.query(apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '30s'");
    if (apply) {
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock(715640829, 1) AS locked');
      if (!lock?.locked) fail('Сейчас выполняется обновление цен; Изоспан АМ не изменён.', 'PRICE_REFRESH_BUSY');
      await client.query('LOCK TABLE estimate_catalog, estimate_templates, estimate_units IN SHARE ROW EXCLUSIVE MODE');
    }
    const catalog = (await client.query('SELECT data, revision FROM estimate_catalog ORDER BY position, id')).rows;
    const units = (await client.query('SELECT data FROM estimate_units ORDER BY position, id')).rows.map(row => row.data);
    const templates = (await client.query('SELECT data, revision FROM estimate_templates ORDER BY position, id')).rows;
    for (const row of [...catalog, ...templates]) if (String(row.revision) !== String(row.data.revision)) fail('Версия записи расходится с данными.');
    const report = review({ catalog: catalog.map(row => row.data), units, templates: templates.map(row => row.data) });
    const summary = { ...report, mode: apply ? 'apply' : 'dry-run', applied: false,
      changes: report.plan.changes, priceChanges: 0, unitChanges: 0, historyEvents: 0, savedEstimatesChanged: false };
    if (!apply || !report.plan.entries.length) return summary;
    if (expectPlan !== report.planSha256) fail('План Изоспан АМ изменился. Выполните --dry-run снова.', 'IZOSPAN_AM_PLAN_CHANGED');
    for (const [table, changes] of [['estimate_catalog', report.plan.entries], ['estimate_templates', report.plan.templates]]) {
      for (const change of changes) {
        const saved = { ...change.suggested, revision: change.expectedRevision + 1 };
        const updated = await client.query(`UPDATE ${table} SET data = $2, revision = $3 WHERE id = $1 AND revision = $4 AND data = $5::jsonb`,
          [change.id, saved, saved.revision, change.expectedRevision, change.current]);
        if (updated.rowCount !== 1) fail('Материал или шаблон Изоспан АМ изменился во время применения.', 'IZOSPAN_AM_REVISION_CONFLICT');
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
    console.log('node scripts/migrate-izospan-am.js --postgres --dry-run [--output <NEW-private-plan.json>]');
    console.log('node scripts/migrate-izospan-am.js --postgres --apply --expect-plan <sha256>'); return;
  }
  if (options.output && fs.existsSync(options.output)) fail('Файл плана уже существует. Выберите новый путь.');
  require('dotenv').config(); const database = require('../src/data/database');
  if (!database.enabled) fail('Миграция Изоспан АМ применяется только к PostgreSQL.');
  let report;
  try { report = await migratePostgres(database, options); } finally { await database.close(); }
  if (options.output) fs.writeFileSync(options.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const { plan, ...summary } = report; console.log(JSON.stringify(summary)); return report;
}
if (require.main === module) main().catch(error => { console.error('Миграция Изоспан АМ не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { MIGRATION_ID, TEMPLATE_ID, MATCH_TITLE, SOURCE_URL, SPECS, planIzospanAmMigration, review, migratePostgres, parseArguments, main };
