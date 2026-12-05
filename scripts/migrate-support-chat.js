async function main(argv = process.argv.slice(2)) {
  if (argv.some((argument) => !['--apply', '--dry-run'].includes(argument)) || (argv.includes('--apply') && argv.includes('--dry-run'))) throw new Error('Используйте --dry-run (по умолчанию) или --apply.');
  require('dotenv').config();
  const database = require('../src/data/database');
  try {
    const store = require('../src/data/supportChatStore'); const before = await store.getChatSchemaStatus();
    if (argv.includes('--apply')) await store.ensureChatSchema();
    console.log(JSON.stringify({ mode: argv.includes('--apply') ? 'apply' : 'dry-run', storage: database.enabled ? 'postgres' : 'json', before,
      ...(argv.includes('--apply') ? { after: await store.getChatSchemaStatus() } : {}) }));
  } finally { await database.close(); }
}
if (require.main === module) main().catch((error) => { console.error('Миграция чата не выполнена.', error.code || error.message); process.exitCode = 1; });
module.exports = { main };
