async function main(argv = process.argv.slice(2)) {
  if (argv.some((argument) => !['--apply', '--dry-run'].includes(argument)) || (argv.includes('--apply') && argv.includes('--dry-run'))) {
    throw new Error('Используйте --dry-run (по умолчанию) или --apply.');
  }
  require('dotenv').config();
  const database = require('../src/data/database');
  try {
    const store = require('../src/data/materialPriceStore');
    if (!argv.includes('--apply')) {
      const settings = await store.getPriceSettings();
      console.log(JSON.stringify({ mode: 'dry-run', storage: database.enabled ? 'postgres' : 'json', settingsRevision: settings.revision, enabled: settings.enabled }));
      return;
    }
    await store.ensurePriceSchema();
    console.log(JSON.stringify({ mode: 'apply', ready: true }));
  } finally { await database.close(); }
}
if (require.main === module) main().catch((error) => { console.error('Миграция обновления цен не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { main };
