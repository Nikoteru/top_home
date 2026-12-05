const fs = require('node:fs');
const path = require('node:path');

async function schemaStatus(database) {
  if (!database.enabled) return { applicable: false, accounts: null, constraints: [] };
  const { rows: [table] } = await database.query("SELECT to_regclass('top_home.admin_accounts') IS NOT NULL AS ready");
  if (!table?.ready) return { applicable: true, ready: false, accounts: [], constraints: [] };
  const { rows: accounts } = await database.query('SELECT id, count(*)::integer AS count FROM top_home.admin_accounts GROUP BY id ORDER BY id');
  const { rows: constraints } = await database.query(`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition, convalidated AS validated
    FROM pg_constraint WHERE conrelid = 'top_home.admin_accounts'::regclass AND contype = 'c' ORDER BY conname
  `);
  return { applicable: true, ready: true, accounts, constraints };
}

async function migrateAdminRoles(database) {
  if (!database.enabled) return;
  const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'data', 'admin-roles-schema.sql'), 'utf8');
  await database.transaction((client) => client.query(schema));
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  if (argv.some((argument) => !['--apply', '--dry-run'].includes(argument))
    || (argv.includes('--apply') && argv.includes('--dry-run'))) throw new Error('Используйте --dry-run (по умолчанию) или --apply.');
  if (!dependencies.database) require('dotenv').config({ quiet: true });
  const database = dependencies.database || require('../src/data/database');
  const output = dependencies.output || console.log;
  try {
    const before = await schemaStatus(database);
    if (argv.includes('--apply')) {
      if (database.enabled && !before.ready) throw new Error('Сначала создайте схему базы данных.');
      await migrateAdminRoles(database);
    }
    const result = { mode: argv.includes('--apply') ? 'apply' : 'dry-run', storage: database.enabled ? 'postgres' : 'json', before,
      ...(argv.includes('--apply') ? { after: await schemaStatus(database) } : {}) };
    output(JSON.stringify(result));
    return result;
  } finally {
    if (!dependencies.database) await database.close();
  }
}

if (require.main === module) main().catch((error) => {
  // Database error details can include row values; log a code only.
  console.error('Миграция ролей не выполнена.', error.code || 'Проверьте режим запуска и готовность схемы.');
  process.exitCode = 1;
});
module.exports = { main, schemaStatus, migrateAdminRoles };
