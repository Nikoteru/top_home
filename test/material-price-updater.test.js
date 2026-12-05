const test = require('node:test');
const assert = require('node:assert/strict');
const { createMaterialPriceUpdater, scheduleSlot } = require('../src/services/materialPriceUpdater');
function fixture(overrides = {}, extra = {}) {
  const checks = [], applies = [], runs = [];
  const entries = [{ id: 'm1', revision: 1, title: 'Цемент М500', unitId: 'u1', price: '500', type: 'material' }, { id: 'w1', revision: 1, title: 'Работа', unitId: 'u1', price: '800', type: 'work' }];
  const offer = (price, domain) => ({ title: entries[0].title, price, unit: 'шт', url: `https://${domain}/cement`, supplier: domain, verified: true, match: true, inStock: true, vatIncluded: true, region: 'Москва', condition: 'new', priceKind: 'exact', evidenceQuote: `Цемент М500 ${price} руб/шт` });
  const priceStore = { getPriceSettings: async () => ({ enabled: true, minSources: 2, maxMaterialsPerRun: 100 }), runWithPriceLock: fn => fn(), createPriceRun: async data => ({ id: 'run1', status: 'running', ...data }), finishPriceRun: async (id, value) => runs.push(value), getPriceChecks: async () => [], recordPriceCheck: async value => checks.push(value), applyMaterialPrice: async value => { applies.push(value); return { id: value.catalogId, revision: 2 }; }, ...overrides };
  const updater = createMaterialPriceUpdater({ priceStore, catalogStore: { getCatalogEntries: async () => entries }, unitsStore: { getEstimateUnits: async () => [{ id: 'u1', value: 'шт' }] }, sources: { findOffers: async () => { extra.onFindOffers?.(); return { offers: [offer('490', 'first.ru'), offer('500', 'second.ru')] }; } }, extractor: { ensureReady: async () => ({ ready: true }) }, now: extra.now || (() => new Date('2026-12-04T07:00:00Z')) });
  return { updater, checks, applies, runs };
}
test('exact Moscow schedule excludes 20:00 and nighttime and uses fixed slot keys', () => {
  for (const hour of [6, 10, 14, 18]) assert.ok(scheduleSlot(new Date(`2026-12-04T${String(hour).padStart(2, '0')}:00:00+03:00`), { scheduled: true }));
  assert.equal(scheduleSlot(new Date('2026-12-04T20:00:00+03:00'), { scheduled: true }), null);
  assert.equal(scheduleSlot(new Date('2026-12-04T02:00:00+03:00')), null);
  assert.equal(scheduleSlot(new Date('2026-12-04T10:30:00+03:00'), { scheduled: true }), null);
});
test('only active materials can update and history counts reflect confirmed changes', async () => {
  const f = fixture(); const result = await f.updater.run({ apply: true, scheduled: true });
  assert.equal(result.counts.updated, 1); assert.equal(f.applies.length, 1); assert.equal(f.applies[0].catalogId, 'm1');
  assert.equal(f.applies[0].expectedRevision, 1); assert.equal(f.applies[0].evidence.offersCount, 2);
});
test('dry-run cannot write catalog prices; disabled and duplicate scheduled runs do no work', async () => {
  const dry = fixture(); await dry.updater.run({ apply: false }); assert.equal(dry.applies.length, 0); assert.match(dry.checks[0].reason, /Пробный запуск/);
  const off = fixture({ getPriceSettings: async () => ({ enabled: false }) }); assert.equal((await off.updater.run()).status, 'disabled'); assert.equal(off.runs.length, 0);
  const dupe = fixture({ createPriceRun: async () => ({ status: 409 }) }); assert.equal((await dupe.updater.run({ scheduled: true })).status, 'duplicate');
});
test('concurrent admin edits are recorded as conflicts without forced overwrites', async () => {
  const f = fixture({ applyMaterialPrice: async () => ({ status: 409 }) }); const result = await f.updater.run({ apply: true });
  assert.equal(result.counts.conflicts, 1); assert.equal(f.checks[0].status, 'conflict');
});
test('a provider finishing after the Moscow cutoff cannot apply its price', async () => {
  let date = new Date('2026-12-04T18:00:00+03:00');
  const f = fixture({}, { now: () => date, onFindOffers: () => { date = new Date('2026-12-04T20:00:01+03:00'); } });
  const result = await f.updater.run({ scheduled: true, apply: true });
  assert.equal(result.status, 'partial'); assert.equal(f.applies.length, 0); assert.match(f.checks[0].reason, /не применена/);
});
test('real file-store running status is a lifecycle state, not an HTTP error', async (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-price-runner-integration-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-price-runner-integration-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const priceStore = require('../src/data/materialPriceStore').createFileMaterialPriceStore(directory);
  priceStore.savePriceSettings({ enabled: true }, 0);
  const updater = createMaterialPriceUpdater({ priceStore, catalogStore: { getCatalogEntries: async () => [{ id: 'm1', revision: 1, title: 'Материал', unitId: 'u1', type: 'material', price: '100' }] }, unitsStore: { getEstimateUnits: async () => [{ id: 'u1', value: 'шт' }] }, sources: { findOffers: async () => ({ offers: [], reason: 'Контрольный пропуск' }) }, extractor: { ensureReady: async () => ({ ready: true }) }, now: () => new Date('2026-12-04T10:00:00+03:00') });
  const result = await updater.run({ scheduled: true, apply: false });
  assert.equal(result.status, 'completed'); assert.equal(result.counts.processed, 1);
  assert.equal(priceStore.getPriceRuns()[0].status, 'completed'); assert.equal(priceStore.getPriceChecks()[0].reason, 'Контрольный пропуск');
});
