async function main(argv = process.argv.slice(2)) {
  if (argv.some((argument) => !['--apply', '--dry-run'].includes(argument)) || (argv.includes('--apply') && argv.includes('--dry-run'))) {
    throw new Error('Используйте --dry-run (по умолчанию) или --apply.');
  }
  require('dotenv').config();
  const database = require('../src/data/database');
  try {
    const store = require('../src/data/materialPriceHistory');
    const result = await store.migratePriceHistory({ apply: argv.includes('--apply') });
    console.log(JSON.stringify({ mode: argv.includes('--apply') ? 'apply' : 'dry-run', storage: database.enabled ? 'postgres' : 'json', ...result }));
  } finally { await database.close(); }
}
if (require.main === module) main().catch((error) => { console.error('Миграция истории цен не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { main };
