const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeCalculatorMaterials } = require('../src/data/projectMaterialTypes');

const DEFAULT_JSON_FILE = path.join(__dirname, '..', 'src', 'data', 'content.json');

function planMaterialMigration(calculator) {
  const normalized = normalizeCalculatorMaterials(calculator);
  const changed = !isDeepStrictEqual(calculator, normalized);
  const changes = [];
  if (changed) {
    normalized.blocks.forEach((block, blockIndex) => {
      if (!block || !Array.isArray(block.options)) return;
      block.options.forEach((option, optionIndex) => {
        const previous = calculator.blocks[blockIndex].options[optionIndex];
        if (!option || typeof option !== 'object' || !previous) return;
        if (option.material !== previous.material || option.title !== previous.title) {
          changes.push({
            blockId: block.id,
            optionId: option.id,
            material: option.material || null,
            materialChanged: option.material !== previous.material,
            titleChanged: option.title !== previous.title,
          });
        }
      });
    });
  }
  return { calculator: normalized, changed, changes };
}

function migrateJson(filename, { apply = false } = {}) {
  const file = path.resolve(filename);
  const source = fs.readFileSync(file, 'utf8');
  const content = JSON.parse(source);
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('В файле нет объекта контента сайта.');
  const plan = planMaterialMigration(content.calculator);
  if (apply && plan.changed) {
    const updated = { ...content, calculator: plan.calculator };
    const temporary = `${file}.materials-${crypto.randomUUID()}.tmp`;
    const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
    const serialized = JSON.stringify(updated, null, 2).replace(/\n/g, lineEnding) + (source.endsWith('\n') ? lineEnding : '');
    try {
      fs.writeFileSync(temporary, serialized, { encoding: 'utf8', flag: 'wx', mode: fs.statSync(file).mode });
      if (fs.readFileSync(file, 'utf8') !== source) throw new Error('Контент изменился во время проверки. Повторите миграцию.');
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  return { store: 'json', mode: apply ? 'apply' : 'dry-run', changed: plan.changed, applied: apply && plan.changed, changes: plan.changes };
}

async function migratePostgres(database, { apply = false } = {}) {
  const execute = async (client) => {
    const { rows: [row] } = await client.query(`
      SELECT data->'calculator' AS calculator, revision
      FROM site_content WHERE singleton${apply ? ' FOR UPDATE' : ''}
    `);
    if (!row) throw new Error('Контент сайта не найден.');
    const plan = planMaterialMigration(row.calculator);
    let revisionAfter = row.revision;
    if (apply && plan.changed) {
      const { rows: [updated] } = await client.query(`
        UPDATE site_content
        SET data = jsonb_set(data, '{calculator}', $1::jsonb, false), revision = revision + 1
        WHERE singleton AND revision = $2
        RETURNING revision
      `, [JSON.stringify(plan.calculator), row.revision]);
      if (!updated) throw new Error('Контент изменился во время проверки. Повторите миграцию.');
      revisionAfter = updated.revision;
    }
    return {
      store: 'postgres', mode: apply ? 'apply' : 'dry-run', changed: plan.changed,
      applied: apply && plan.changed, revisionBefore: row.revision, revisionAfter, changes: plan.changes,
    };
  };
  // В режиме проверки нет блокировки и записи. Применение работает с одной
  // строкой site_content под блокировкой и проверкой revision, без saveContent.
  return apply ? database.transaction(execute) : execute(database);
}

function parseArguments(argv) {
  const options = { apply: false, postgres: false, file: null, help: false };
  let mode;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--apply' || argument === '--dry-run') {
      if (mode && mode !== argument) throw new Error('Используйте только один режим: --dry-run или --apply.');
      mode = argument;
      options.apply = argument === '--apply';
    } else if (argument === '--postgres') options.postgres = true;
    else if (argument === '--json') {
      const filename = argv[++index];
      if (!filename || filename.startsWith('--')) throw new Error('После --json укажите путь к JSON-файлу.');
      options.file = filename;
    } else throw new Error(`Неизвестный параметр: ${argument}`);
  }
  if (options.postgres && options.file) throw new Error('Выберите один источник: --postgres или --json.');
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  if (options.help) {
    console.log('Материалы стен: добавление semantic material и исправление старого названия бревна.');
    console.log('По умолчанию — только проверка, без сохранения. Для записи нужен --apply.');
    console.log('node scripts/migrate-project-materials.js [--dry-run | --apply]');
    console.log('node scripts/migrate-project-materials.js --postgres [--dry-run | --apply]');
    console.log('node scripts/migrate-project-materials.js --json <content.json> [--dry-run | --apply]');
    console.log('Источник по умолчанию берётся из настроек DATA_STORE/DATABASE_URL. JSON обновляйте при остановленной записи приложения.');
    return;
  }
  if (options.file) {
    console.log(JSON.stringify(migrateJson(options.file, options)));
    return;
  }
  require('dotenv').config();
  const database = require('../src/data/database');
  try {
    if (options.postgres && !database.enabled) throw new Error('Настройте DATA_STORE=postgres и подключение к PostgreSQL.');
    const result = database.enabled ? await migratePostgres(database, options) : migrateJson(DEFAULT_JSON_FILE, options);
    console.log(JSON.stringify(result));
  } finally {
    await database.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Миграция материалов не выполнена.', error.code ? `Код ошибки: ${error.code}.` : error.message);
    process.exitCode = 1;
  });
}

module.exports = { planMaterialMigration, migrateJson, migratePostgres, main };
