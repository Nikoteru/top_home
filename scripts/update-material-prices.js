require('dotenv').config();
const priceStore = require('../src/data/materialPriceStore');
const catalogStore = require('../src/data/estimateCatalogStore');
const unitsStore = require('../src/data/estimatesStore');
const db = require('../src/data/database');
const { createOllamaPriceExtractor } = require('../src/services/materialPriceOllama');
const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
const { createMaterialPriceUpdater } = require('../src/services/materialPriceUpdater');

function options(args) {
  const result = { apply: false, scheduled: false, force: false, check: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') result.apply = true;
    else if (args[i] === '--dry-run') result.dryRun = true;
    else if (args[i] === '--scheduled') result.scheduled = true;
    else if (args[i] === '--force') result.force = true;
    else if (args[i] === '--check') result.check = true;
    else if (args[i] === '--material' && args[i + 1]) result.materialId = args[++i];
    else throw new Error('Неизвестный параметр запуска.');
  }
  if (result.apply && result.dryRun) throw new Error('Выберите --apply или --dry-run.');
  if (result.force && result.scheduled) throw new Error('--force предназначен только для ручного запуска.');
  return result;
}
async function main(args = process.argv.slice(2), { signal } = {}) {
  const config = options(args);
  const settings = await priceStore.getPriceSettings();
  const extractor = createOllamaPriceExtractor({ model: settings.model });
  if (config.check) {
    const ready = await extractor.ensureReady({ signal });
    return { ...ready, enabled: settings.enabled, region: settings.region, timezone: settings.timezone, hours: settings.hours };
  }
  const sources = createMaterialPriceSources({ extract: extractor.extract });
  const updater = createMaterialPriceUpdater({ priceStore, catalogStore, unitsStore, sources, extractor });
  return updater.run({ ...config, signal });
}
if (require.main === module) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  main(undefined, { signal: controller.signal }).then(result => {
  console.log(JSON.stringify(result));
  if (result.status === 'error') process.exitCode = 1;
  }).catch(error => { console.error(error.message || 'Не удалось запустить обновление цен.'); process.exitCode = 1; }).finally(async () => {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await db.close();
  });
}
module.exports = { main, options };
