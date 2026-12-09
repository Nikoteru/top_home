const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeUnit } = require('../src/utils/materialPricePolicy');
const { materialPriceSourceIdentity } = require('../src/utils/materialPriceSourceIdentity');

const CONFIGURATION_ID = 'verified-material-pricing-config-v1';
const B_URLS = ['https://elka-palka.ru/izospan-b', 'https://emwoody.ru/shop/izolyaczionnye-materialy/paro-gidroizolyacziya/izospan-b-35-m2-paroizolyaczionnaya-plenka-dlya-krovli-sten-i-perekrytij/'];
const AM_URLS = ['https://elka-palka.ru/izospan-am'];
const ROCK_URLS = ['https://elka-palka.ru/rockwool-lajt-batts-skandik', 'https://shop.rvul.ru/lajt-batts-skandik-800-600-100/'];
const SPECS = [
  { id: '39d2d766-6376-4f6d-9c84-b67bbe187a3c', title: 'Имитация брус АБ(стены)', unitId: '5', unit: 'м2', tracking: { allowAnyDimensions: true } },
  { id: 'c30abe21-55de-4c86-addc-89f514a2e477', title: 'Имитация брус АБ(потолки первый этаж)', unitId: '5', unit: 'м2', tracking: { allowAnyDimensions: true } },
  { id: 'd97fac9b-6278-4e71-8325-b75ae85e1b9f', title: 'Имитация брус АБ(карнизы, потолки второй этаж)', unitId: '5', unit: 'м2', tracking: { allowAnyDimensions: true } },
  { id: '8b253e2f-2a3d-4ede-9799-f39e806adf8c', title: 'Gnature 245 Hartöl, Износоустойчивое твердое масло-краска из натуральных масел по дереву для внутренних работ', unitId: '5', unit: 'м2', tracking: {
    matchTitle: 'Gnature 245', coverageM2PerLitre: '18', coatingLayers: 1, coverageSourceUrl: 'https://www.gnature.ru/catalog/tverdoe-maslo-245',
  }, urls: ['https://gnature.ru/catalog/tverdoe-maslo-245', 'https://kraskivtsvet.ru/dlya-vnutrennikh-rabot/maslo-lak-kraska-dlya-sten-i-potolkov/tverdoe-maslo-dlya-dereva-gnature-245-hart%C3%B6l-bescvetnoe-0.375-l'] },
  { id: '3da712f9-5436-43a8-90f9-090e24a08216', title: 'Gnature 280 Wetterschutzöl, Защитное масло для внешних работ для долговременной защиты деревянных фасадов', unitId: '5', unit: 'м2', tracking: {
    matchTitle: 'Gnature 280', coverageM2PerLitre: '20', coatingLayers: 1, coverageSourceUrl: 'https://ekaterinburg.gnature.ru/upload/iblock/e62/u6hg4cgzz8chwbgzpiu2fzr0n941t1oc.pdf',
  }, urls: ['https://gnature.ru/catalog/maslo-dlya-fasada-280', 'https://kraskivtsvet.ru/dlya-naruzhnykh-rabot/dlya-fasadov/zashchitnoe-maslo-dlya-naruzhnykh-rabot-gnature-280-bescvetnoe-10-l'] },
  { id: 'f10727d2-59ce-4eb5-8de1-0fb8abab016c', title: 'Пароизоляция Изоспан B', unitId: '5', unit: 'м2', urls: B_URLS },
  { id: '25d51e54-a5d6-4084-b068-8d650387b0b5', title: 'Пароизоляция Изоспан B', unitId: '5', unit: 'м2', urls: B_URLS },
  { id: '7b8a33a1-f594-4129-a10e-c70e6a8812d6', title: 'Мембрана ИЗОСПАН гидро-ветрозащитная AM, 85г/м2 43.75 м 1.6 м', migratedTitle: 'Мембрана ИЗОСПАН гидро-ветрозащитная AM, 90 г/м², рулон 70 м² (43.75х1.6 м)', unitId: '1', unit: 'шт', urls: AM_URLS },
  { id: 'fb576fea-973f-4c81-a690-f9c96644d223', title: 'Изоспан АМ', migratedTitle: 'Изоспан АМ, рулон 70 м², 90 г/м² (43.75х1.6 м)', unitId: '1', unit: 'шт', urls: AM_URLS },
  { id: 'c5310eff-db7b-44bd-bac0-879f01b895dc', title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м', unitId: '1', unit: 'шт', packageQuantity: '6', urls: ROCK_URLS },
  { id: '9cb7d44b-faf3-4223-bccd-080f7f4eb40e', title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м Стены', unitId: '1', unit: 'шт', packageQuantity: '6', urls: ROCK_URLS },
  { id: 'afb3b70b-14e7-4fe6-9fe8-40eecd210e8f', title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м полы потолки', unitId: '1', unit: 'шт', packageQuantity: '6', urls: ROCK_URLS },
  { id: 'b46adb9a-045e-4b5a-b5dd-6cc47f7dd256', title: 'Сенеж антисептик трудновымываемый для древесины в тяжелых условиях эксплуатации', unitId: '1', unit: 'шт',
    expectedPackageSizeValue: '10', expectedPackageSizeUnits: ['кг', 'л'], tracking: { matchTitle: 'Сенеж антисептик' }, urls: ['https://www.tovar-stroy.ru/product/senezh-antiseptik-10-kg/'] },
  { id: '3774fd09-588b-484e-b6b3-f1483f6db49e', title: 'Сенеж антисептик трудновымываемый для древесины в тяжелых условиях эксплуатации', unitId: '1', unit: 'шт',
    expectedPackageSizeValue: '10', expectedPackageSizeUnits: ['кг', 'л'], tracking: { matchTitle: 'Сенеж антисептик' }, urls: ['https://www.tovar-stroy.ru/product/senezh-antiseptik-10-kg/'] },
  { id: '8b419d8d-f0c3-434d-a7ed-df8404fa9dea', title: 'ЦСП (цементно-стружечная плита) 10х1250х3200 мм (4 кв.м)', unitId: '1', unit: 'шт',
    tracking: { matchTitle: 'ЦСП 10х1250х3200 мм, 4 м²' }, urls: ['https://timberia.ru/catalog/tssp/tssp-10-mm-3200kh1250-mm-/'] },
  { id: '63f9a82b-f928-4841-9543-a4f77225fc81', title: 'Нагеля березовые д25длина 1200мм', unitId: '1', unit: 'шт',
    tracking: { matchTitle: 'Нагель березовый 25х1200 мм' }, urls: ['https://vashsnabstroy.ru/pilomaterialy/nagel-berezovyj/nagel-berezovyj-25-mm-sort-1-cena-za-sht'] },
  { id: 'ed3995dc-97c5-44d7-8a14-011fa96ed056', title: 'Сетка от грызунов, кротов, мышей, крыс 6х6х0.6 оцинкованная сварная 1х10м (ячейка 6х6 мм d-0.6мм)', unitId: '1', unit: 'шт',
    tracking: { matchTitle: 'Сетка сварная ячейка 6х6мм рулон 1х10 м толщина 0.6 мм оцинкованная от грызунов' },
    urls: ['https://stalkrepej.ru/catalog/setka-metallicheskaya/setka-otsinkovannaya-rulon/setka_svarnaya_yacheyka_6kh6mm_rulon_1kh10_m_tolshchina_0_6_mm_gost_otsinkovannaya_ot_gryzunov/'] },
];
const key = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(field => [field, canonical(value[field])])) : value;
}
function hash(value) { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function fail(message, code = 'PRICING_CONFIGURATION_PRECONDITION') { throw Object.assign(new Error(message), { code }); }
function mergeUrls(existing, hints, id) {
  if (existing === undefined) existing = [];
  if (!Array.isArray(existing) || existing.length > 5) fail(`Проверьте список источников материала ${id}.`);
  for (const value of [...existing, ...hints]) {
    let url;
    try { if (typeof value !== 'string') throw Error(); url = new URL(value); } catch { fail(`Некорректный URL источника материала ${id}.`); }
    if (url.protocol !== 'https:' || url.username || url.password) fail(`Источник материала ${id} должен быть HTTPS без учётных данных.`);
  }
  // Existing explicit links keep their exact spelling and order. Known links
  // are product discovery hints, never evidence of a current price or stock.
  const result = [...existing];
  for (const hint of hints) if (!result.includes(hint)) result.push(hint);
  if (result.length > 5) fail(`Для материала ${id} не хватает места для подтверждённых ссылок; существующие ссылки не удалены.`, 'PRICING_SOURCE_LIMIT');
  return result;
}
function planMaterialPricingConfiguration({ catalog = [], units = [] } = {}) {
  const result = { configuration: CONFIGURATION_ID, readOnly: true, entries: [], priceChanges: 0, unitChanges: 0, quantityChanges: 0 };
  for (const spec of SPECS) {
    const matches = catalog.filter(entry => entry.id === spec.id);
    if (matches.length !== 1) fail(`Ожидалась одна известная позиция ${spec.id}.`);
    const current = matches[0], unit = units.find(entry => entry.id === current.unitId);
    const migratedAM = spec.migratedTitle && key(current.title) === key(spec.migratedTitle)
      && current.priceTracking?.matchTitle === 'Изоспан АМ 90 г/м² 43.75х1.6 м'
      && current.priceTracking?.packageSizeValue === '70'
      && isDeepStrictEqual(current.priceTracking?.packageSizeUnits, ['м²']);
    if (current.type !== 'material' || current.archived || (key(current.title) !== key(spec.title) && !migratedAM)) fail(`Тип или название известной позиции ${spec.id} изменены. Нужна повторная проверка.`);
    if (current.unitId !== spec.unitId || normalizeUnit(unit?.value) !== spec.unit
      || (spec.packageQuantity && current.priceTracking?.packageQuantity !== spec.packageQuantity)
      || (spec.expectedPackageSizeValue && (current.priceTracking?.packageSizeValue !== spec.expectedPackageSizeValue
        || !isDeepStrictEqual(current.priceTracking?.packageSizeUnits, spec.expectedPackageSizeUnits)))) {
      fail(`Единица или исторический базис позиции ${spec.id} ещё не соответствуют проверенному плану. Сначала примените миграцию единиц.`, 'MATERIAL_UNITS_NOT_MIGRATED');
    }
    if (!Number.isSafeInteger(current.revision) || current.revision < 1) fail(`Некорректная версия материала ${spec.id}.`);
    if (current.priceTracking !== undefined && (!current.priceTracking || typeof current.priceTracking !== 'object' || Array.isArray(current.priceTracking))) fail(`Некорректная настройка материала ${spec.id}.`);
    const suggested = structuredClone(current);
    suggested.priceTracking = { ...suggested.priceTracking, ...spec.tracking };
    if (spec.urls) suggested.priceTracking.sourceUrls = mergeUrls(current.priceTracking?.sourceUrls, spec.urls, current.id);
    const identityChanged = !isDeepStrictEqual(materialPriceSourceIdentity(current, unit.value), materialPriceSourceIdentity(suggested, unit.value));
    const observationCleared = identityChanged && Object.hasOwn(current, 'priceObservation');
    if (observationCleared) delete suggested.priceObservation;
    if (!isDeepStrictEqual(current, suggested)) result.entries.push({ id: current.id, expectedRevision: current.revision,
      current: structuredClone(current), suggested, identityChanged, observationCleared });
  }
  result.changes = { entries: result.entries.length, staleObservationsCleared: result.entries.filter(entry => entry.observationCleared).length };
  return result;
}
function review(input) {
  const plan = planMaterialPricingConfiguration(input);
  return { plan, planSha256: hash(plan), configuration: CONFIGURATION_ID };
}
async function configurePostgres(database, { apply = false, expectPlan } = {}) {
  if (apply && !/^[a-f\d]{64}$/u.test(expectPlan || '')) fail('Для --apply нужен --expect-plan с SHA-256 проверенного плана.');
  return database.transaction(async client => {
    await client.query(apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'"); await client.query("SET LOCAL statement_timeout = '30s'");
    if (apply) {
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock(715640829, 1) AS locked');
      if (!lock?.locked) fail('Сейчас выполняется обновление цен; конфигурация не изменена.', 'PRICE_REFRESH_BUSY');
      await client.query('LOCK TABLE estimate_catalog, estimate_units IN SHARE ROW EXCLUSIVE MODE');
    }
    const rows = (await client.query('SELECT data, revision FROM estimate_catalog ORDER BY position, id')).rows;
    const units = (await client.query('SELECT data FROM estimate_units ORDER BY position, id')).rows.map(row => row.data);
    for (const row of rows) if (String(row.revision) !== String(row.data.revision)) fail('Версия справочника расходится с данными.');
    const report = review({ catalog: rows.map(row => row.data), units });
    const summary = { ...report, mode: apply ? 'apply' : 'dry-run', applied: false,
      changes: report.plan.changes, priceChanges: 0, unitChanges: 0, quantityChanges: 0, historyEvents: 0, savedEstimatesChanged: false };
    if (!apply || !report.plan.entries.length) return summary;
    if (report.planSha256 !== expectPlan) fail('После проверки конфигурация изменилась. Выполните --dry-run снова.', 'PRICING_CONFIGURATION_CHANGED');
    for (const change of report.plan.entries) {
      const saved = { ...change.suggested, revision: change.expectedRevision + 1 };
      const result = await client.query(`UPDATE estimate_catalog SET data = $2, revision = $3
        WHERE id = $1 AND revision = $4 AND data = $5::jsonb`,
      [change.id, saved, saved.revision, change.expectedRevision, change.current]);
      if (result.rowCount !== 1) fail(`Материал ${change.id} изменился во время применения.`, 'PRICING_CONFIGURATION_CONFLICT');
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
    console.log('Сначала примените migrate-material-units.js; затем заново сформируйте этот план.');
    console.log('node scripts/configure-material-pricing.js --postgres --dry-run [--output <NEW-private-plan.json>]');
    console.log('node scripts/configure-material-pricing.js --postgres --apply --expect-plan <sha256>'); return;
  }
  if (options.output && fs.existsSync(options.output)) fail('Файл плана уже существует. Выберите новый путь.');
  require('dotenv').config(); const database = require('../src/data/database');
  if (!database.enabled) fail('Настройка применяется только к PostgreSQL.');
  let report;
  try { report = await configurePostgres(database, options); } finally { await database.close(); }
  if (options.output) fs.writeFileSync(options.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const { plan, ...summary } = report; console.log(JSON.stringify(summary)); return report;
}
if (require.main === module) main().catch(error => { console.error('Настройки материалов не применены.', error.code || error.message); process.exitCode = 1; });
module.exports = { CONFIGURATION_ID, SPECS, planMaterialPricingConfiguration, review, configurePostgres, parseArguments, main };
