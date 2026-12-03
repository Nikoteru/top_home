const fs = require('node:fs');
const path = require('node:path');
const { parseEstimateCatalogWorkbook } = require('../src/utils/estimateCatalogImport');

async function main(argv = process.argv.slice(2)) {
  let filename;
  let apply = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--file') {
      filename = argv[++index];
      if (!filename || filename.startsWith('--')) throw new Error('После --file укажите XLSX-файл.');
    } else if (argument === '--apply') apply = true;
    else if (argument === '--dry-run') apply = false;
    else if (argument === '--help') {
      console.log('node scripts/import-estimate-catalog.js --file <смета.xlsx> [--apply]');
      console.log('По умолчанию — проверка без записи. --apply добавляет работы, материалы и недостающие единицы; существующие записи и сметы не перезаписываются.');
      return;
    } else throw new Error(`Неизвестный параметр: ${argument}`);
  }
  if (!filename || path.extname(filename).toLowerCase() !== '.xlsx') throw new Error('Укажите --file <смета.xlsx>.');
  const file = path.resolve(filename);
  if (fs.statSync(file).size > 8 * 1024 * 1024) throw new Error('Максимальный размер файла — 8 МБ.');
  const parsed = await parseEstimateCatalogWorkbook(fs.readFileSync(file), { sourceName: path.basename(file) });
  require('dotenv').config();
  const database = require('../src/data/database');
  try {
    const store = require('../src/data/estimateCatalogStore');
    const result = await store.importCatalogEntries(parsed.rows, { apply, sourceName: parsed.summary.sourceName });
    if (result.status) throw new Error(result.errors?.[0] ? `${result.error} Строка ${result.errors[0].row}: ${result.errors[0].error}` : result.error);
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', source: parsed.summary, counts: result.counts, applied: result.applied }));
  } finally {
    await database.close();
  }
}

if (require.main === module) main().catch((error) => { console.error('Импорт справочника не выполнен.', error.code || error.message); process.exitCode = 1; });
module.exports = { main };
