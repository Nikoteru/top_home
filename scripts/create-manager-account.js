const readline = require('node:readline');

async function readCredentials(input) {
  const reader = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      if (line.length > 16384) throw new Error('Некорректный ввод учётной записи.');
      let credentials;
      try { credentials = JSON.parse(line); } catch { throw new Error('Ожидается JSON с полями username и password.'); }
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new Error('Некорректный ввод учётной записи.');
      return { username: credentials.username, password: credentials.password };
    }
    throw new Error('Не переданы данные учётной записи.');
  } finally { reader.close(); }
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  if (argv.length > 1 || argv.some((argument) => argument !== '--stdin')) throw new Error('Используйте MANAGER_USERNAME и MANAGER_PASSWORD либо --stdin с JSON.');
  if (!dependencies.store) require('dotenv').config({ quiet: true });
  const environment = dependencies.environment || process.env;
  const credentials = argv.includes('--stdin') ? await readCredentials(dependencies.input || process.stdin)
    : { username: environment.MANAGER_USERNAME, password: environment.MANAGER_PASSWORD };
  if (typeof credentials.username !== 'string' || typeof credentials.password !== 'string') throw new Error('Задайте MANAGER_USERNAME и MANAGER_PASSWORD либо используйте --stdin с JSON.');
  const database = dependencies.database || require('../src/data/database');
  const store = dependencies.store || require('../src/data/adminStore');
  const output = dependencies.output || console.log;
  try {
    const result = await store.createManagerAccount(credentials);
    if (result.status) {
      output(JSON.stringify({ status: result.status, error: result.error }));
      if (!dependencies.store) process.exitCode = 1;
      return result;
    }
    output(JSON.stringify({ id: result.id, username: result.username }));
    return result;
  } finally {
    if (!dependencies.database && !dependencies.store) await database.close();
  }
}

if (require.main === module) main().catch((error) => {
  // Never expose database row details, password hashes, or supplied credentials.
  console.error('Учётная запись не создана.', error.code || 'Проверьте ввод, настройки хранилища и миграцию ролей.');
  process.exitCode = 1;
});
module.exports = { main, readCredentials };
