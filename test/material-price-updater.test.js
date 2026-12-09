const test = require('node:test');
const assert = require('node:assert/strict');
const { createMaterialPriceUpdater, scheduleSlot } = require('../src/services/materialPriceUpdater');
const { materialPriceSourceIdentity } = require('../src/utils/materialPriceSourceIdentity');
function fixture(overrides = {}, extra = {}) {
  const checks = [], applies = [], runs = [];
  const entries = extra.entries || [{ id: 'm1', revision: 1, title: 'Цемент М500', unitId: 'u1', price: '500', type: 'material' }, { id: 'w1', revision: 1, title: 'Работа', unitId: 'u1', price: '800', type: 'work' }];
  const offer = (price, domain) => ({ title: entries[0].title, price, unit: 'шт', url: `https://${domain}/cement`, supplier: domain, verified: true, match: true, inStock: true, vatIncluded: true, region: 'Москва', condition: 'new', priceKind: 'exact', evidenceQuote: `Цемент М500 ${price} руб/шт` });
  const priceStore = { getPriceSettings: async () => ({ enabled: true, minSources: 2, maxMaterialsPerRun: 100 }), runWithPriceLock: fn => fn(), createPriceRun: async data => ({ id: 'run1', status: 'running', ...data }), finishPriceRun: async (id, value) => runs.push(value), getPriceChecks: async () => [], recordPriceCheck: async value => checks.push(value), confirmMaterialPrice: async value => ({ id: value.catalogId, revision: value.expectedRevision, unchanged: true }), applyMaterialPrice: async value => { applies.push(value); return { id: value.catalogId, revision: 2 }; }, ...overrides };
  const updater = createMaterialPriceUpdater({ priceStore, catalogStore: { getCatalogEntries: async () => entries }, unitsStore: { getEstimateUnits: async () => extra.units || [{ id: 'u1', value: 'шт' }] }, sources: extra.sources || { findOffers: async () => { extra.onFindOffers?.(); return { offers: [offer('490', 'first.ru'), offer('500', 'second.ru')] }; } }, extractor: extra.extractor || { ensureReady: async () => ({ ready: true }) }, now: extra.now || (() => new Date('2026-12-04T07:00:00Z')), materialTimeoutMs: extra.materialTimeoutMs });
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

test('discovery diagnostics persist on skipped checks and on successful application evidence', async () => {
  const diagnostics = { searches: [{ engine: 'duckduckgo', error: 'HTTP_STATUS' }], pages: [], candidates: [] };
  const skipped = fixture({}, { sources: { findOffers: async () => ({ offers: [], reason: 'Нет доступных источников.', diagnostics }) } });
  await skipped.updater.run({ apply: true });
  assert.deepEqual(skipped.checks[0].diagnostics, diagnostics);
  assert.equal(skipped.checks[0].matchTitle, 'Цемент М500');
  assert.equal(skipped.checks[0].unitValue, 'шт');
  const offers = ['one.ru', 'two.ru'].map(domain => ({ title: 'Цемент М500', price: '490', unit: 'шт', url: `https://${domain}/cement`, verified: true, match: true, inStock: true, vatIncluded: true, region: 'Москва', condition: 'new', priceKind: 'exact', evidenceQuote: 'Цемент М500 490 руб/шт' }));
  const applied = fixture({}, { sources: { findOffers: async () => ({ offers, diagnostics }) } });
  await applied.updater.run({ apply: true });
  assert.deepEqual(applied.applies[0].evidence.diagnostics, diagnostics);
});

test('a material timeout preserves its price and continues with subsequent materials', async () => {
  const entries = ['m1', 'm2'].map(id => ({ id, revision: 1, title: 'Цемент М500', unitId: 'u1', price: '500', type: 'material' }));
  const diagnostics = { searches: [{ engine: 'supplier', error: 'TIMEOUT' }] };
  const partialOffers = [{ url: 'https://first.ru/cement', verified: true, price: '490' }];
  const f = fixture({}, { entries, materialTimeoutMs: 5, sources: { findOffers: async entry => {
    if (entry.id === 'm1') { await new Promise(resolve => setTimeout(resolve, 25)); throw Object.assign(Error('TIMEOUT'), { diagnostics, offers: partialOffers }); }
    return { offers: [], reason: 'Вторая позиция проверена.' };
  } } });
  const result = await f.updater.run({ apply: true });
  assert.equal(result.counts.processed, 2);
  assert.equal(result.counts.skipped, 2);
  assert.equal(result.counts.errors, 0);
  assert.equal(result.counts.materialTimeouts, 1);
  assert.equal(f.applies.length, 0);
  assert.match(f.checks[0].reason, /лимит времени/u);
  assert.deepEqual(f.checks[0].diagnostics, diagnostics);
  assert.deepEqual(f.checks[0].offers, partialOffers);
  assert.equal(f.checks[1].reason, 'Вторая позиция проверена.');
});

test('the default five-minute material budget admits work beyond the former three-minute cutoff', async (t) => {
  const timeouts = [], originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    timeouts.push(milliseconds);
    return originalTimeout(milliseconds === 300000 ? 100 : milliseconds === 180000 ? 10 : milliseconds);
  });
  const f = fixture({}, { onFindOffers: undefined, sources: { findOffers: async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return { offers: [], reason: 'Проверка завершена в новом лимите.' };
  } } });
  const result = await f.updater.run({ apply: true });
  assert.equal(result.counts.materialTimeouts, 0);
  assert.equal(f.checks[0].reason, 'Проверка завершена в новом лимите.');
  assert.ok(timeouts.includes(300000)); assert.ok(!timeouts.includes(180000));
});

test('operational source and model timeouts are counted separately from normal nonmatches and cached skips', async () => {
  const diagnostics = { searches: [
    { engine: 'bing', status: 'error', reason: 'TIMEOUT' },
    { engine: 'bing', status: 'skipped', reason: 'TIMEOUT' },
  ], pages: [
    { fetch: { status: 'ok' }, extraction: { status: 'error', reason: 'MODEL_TIMEOUT', method: 'model' } },
    { fetch: { status: 'ok' }, extraction: { status: 'rejected', reason: 'PRODUCT_MISMATCH' } },
  ] };
  const f = fixture({}, { sources: { findOffers: async () => ({ offers: [], diagnostics }) } });
  const result = await f.updater.run({ apply: true });
  assert.equal(result.counts.errors, 0); assert.equal(result.counts.skipped, 1);
  assert.equal(result.counts.requestFailures, 2); assert.equal(result.counts.sourceTimeouts, 1);
  assert.equal(result.counts.modelTimeouts, 1); assert.equal(result.counts.cachedSkips, 1);
  assert.equal(result.counts.materialTimeouts, 0);
});

test('unpriced composite estimate rows skip discovery until an exact product identity is configured', async () => {
  let requests = 0;
  const entries = [{ id: 'm1', revision: 1, title: 'Комплект материалов по электрике', unitId: 'u1', price: '4000', type: 'material' }];
  const f = fixture({}, { entries, sources: { findOffers: async () => { requests++; return { offers: [] }; } } });
  const result = await f.updater.run({ apply: true });
  assert.equal(requests, 0);
  assert.equal(f.applies.length, 0);
  assert.equal(result.counts.skipped, 1);
  assert.match(f.checks[0].reason, /комплект|точн/u);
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

test('bound discovery reuses observation and latest successful check URLs without changing manual sources', async () => {
  const entry = { id: 'm1', revision: 3, type: 'material', title: 'Цемент М500', unitId: 'u1', price: '500',
    priceTracking: { enabled: true, sourceUrls: ['https://manual.ru/product'] } };
  const sourceIdentity = materialPriceSourceIdentity(entry, 'шт');
  entry.priceObservation = { sourceIdentity, offers: [{ url: 'https://observed.ru/product', verified: true }] };
  const checks = [
    { catalogId: entry.id, status: 'error', checkedAt: '2026-12-05T07:00:00Z', sourceIdentity, offers: [{ url: 'https://failed.ru/product', verified: true }] },
    { catalogId: entry.id, status: 'unchanged', checkedAt: '2026-12-04T07:00:00Z', sourceIdentity,
      offers: [{ url: 'https://checked.ru/product', verified: true }, { url: 'https://unverified.ru/product', verified: false }] },
    { catalogId: entry.id, status: 'updated', checkedAt: '2026-12-03T07:00:00Z', sourceIdentity, offers: [{ url: 'https://older.ru/product', verified: true }] },
  ];
  let bound;
  const f = fixture({ getPriceChecks: async () => checks }, { entries: [entry], sources: { findOffers: async (current, unit, settings, options) => {
    bound = options.previousSources; assert.deepEqual(current.priceTracking.sourceUrls, ['https://manual.ru/product']); return { offers: [] };
  } } });
  await f.updater.run();
  assert.deepEqual(bound, ['https://observed.ru/product', 'https://checked.ru/product']);
  assert.deepEqual(f.checks[0].sourceIdentity, sourceIdentity);
});

test('bound URLs cannot survive different canonical products, units or manual source semantics', async () => {
  const original = { id: 'm1', revision: 1, type: 'material', title: 'Цемент М500', unitId: 'u1', price: '500',
    priceTracking: { enabled: true, sourceUrls: ['https://manual.ru/product'] } };
  const sourceIdentity = materialPriceSourceIdentity(original, 'шт');
  const prior = { catalogId: original.id, status: 'unchanged', checkedAt: '2026-12-04T07:00:00Z', sourceIdentity,
    offers: [{ url: 'https://cached.ru/product', verified: true }] };
  for (const patch of [{ title: 'Цемент М400' }, { unitId: 'u2' }, { unitValue: 'кг' },
    { priceTracking: { enabled: true, sourceUrls: [] } }, { priceTracking: { enabled: false, sourceUrls: original.priceTracking.sourceUrls } }]) {
    const entry = { ...original, ...patch, priceObservation: { sourceIdentity, offers: prior.offers } };
    let requests = 0;
    const f = fixture({ getPriceChecks: async () => [prior] }, { entries: [entry], units: [{ id: entry.unitId, value: patch.unitValue || 'шт' }],
      sources: { findOffers: async (current, unit, settings, { previousSources }) => { requests++; assert.deepEqual(previousSources, [], JSON.stringify(patch)); return { offers: [] }; } } });
    await f.updater.run();
    assert.equal(requests, patch.priceTracking?.enabled === false ? 0 : 1);
  }
});

test('legacy observations require a matching successful check and the original catalog revision', async () => {
  const entry = { id: 'm1', revision: 2, type: 'material', title: 'Цемент М500', unitId: 'u1', price: '500',
    priceObservation: { runId: 'old', checkedAt: '2026-12-04T07:00:00Z', offers: [{ url: 'https://legacy.ru/product', verified: true }] } };
  const check = { catalogId: 'm1', catalogRevision: 2, runId: 'old', checkedAt: entry.priceObservation.checkedAt,
    status: 'updated', matchTitle: entry.title, unitId: 'u1', unitValue: 'шт' };
  for (const revision of [2, 3]) {
    let previous;
    const f = fixture({ getPriceChecks: async () => [check] }, { entries: [{ ...entry, revision }], sources: {
      findOffers: async (current, unit, settings, { previousSources }) => { previous = previousSources; return { offers: [] }; },
    } });
    await f.updater.run(); assert.deepEqual(previous, revision === 2 ? ['https://legacy.ru/product'] : []);
  }
});

test('source hints match the package basis while old identity snapshots remain valid without a basis', async () => {
  const base = { id: 'm1', revision: 1, type: 'material', title: 'Цемент М500', unitId: 'u1', price: '500', priceTracking: { enabled: true } };
  const legacyIdentity = materialPriceSourceIdentity(base, 'шт'); delete legacyIdentity.packageQuantity;
  for (const [stored, current, expected] of [[undefined, undefined, 1], ['6', '6', 1], ['6', '12', 0], [undefined, '6', 0], ['6', undefined, 0]]) {
    const entry = { ...base, priceTracking: { enabled: true, ...(current ? { packageQuantity: current } : {}) } };
    const sourceIdentity = stored ? materialPriceSourceIdentity({ ...base, priceTracking: { enabled: true, packageQuantity: stored } }, 'шт') : legacyIdentity;
    const prior = { catalogId: entry.id, status: 'unchanged', sourceIdentity, offers: [{ url: 'https://cached.ru/product', verified: true }] };
    entry.priceObservation = { sourceIdentity, offers: prior.offers };
    let previous;
    const f = fixture({ getPriceChecks: async () => [prior] }, { entries: [entry], sources: { findOffers: async (item, unit, settings, options) => {
      previous = options.previousSources; return { offers: [] };
    } } });
    await f.updater.run(); assert.equal(previous.length, expected, JSON.stringify({ stored, current }));
  }
});

test('cancellation preserves partial evidence and never applies even two verified offers', async () => {
  for (const throwing of [false, true]) {
    const controller = new AbortController();
    const offers = ['one.ru', 'two.ru'].map(domain => ({ url: `https://${domain}/cement`, verified: true, price: '490' }));
    const f = fixture({}, { sources: { findOffers: async () => {
      controller.abort();
      if (throwing) throw Object.assign(new Error('Interrupted'), { offers });
      return { offers };
    } } });
    const result = await f.updater.run({ apply: true, signal: controller.signal });
    assert.equal(result.status, 'partial'); assert.equal(f.applies.length, 0); assert.equal(result.counts.errors, 0);
    assert.match(f.checks[0].reason, /отменена/u); assert.deepEqual(f.checks[0].offers, offers);
  }
});

test('failed optional model readiness does not prevent verified supplier extraction', async () => {
  const f = fixture({}, { extractor: { ensureReady: async () => { throw new Error('Ollama offline'); } } });
  assert.equal((await f.updater.run({ apply: true })).counts.updated, 1);
});

test('winning conversion is passed to price evidence and unchanged checks without making price-history events', async () => {
  const conversion = { sourcePrice: '4900', sourceUnit: 'кг', targetUnit: 'шт', factor: '0.1', quantityPerSourceUnit: '10', formula: '4900 / 10 = 490' };
  const offers = ['one.ru', 'two.ru'].map(domain => ({ title: 'Цемент М500', price: '490', unit: 'шт', url: `https://${domain}/cement`,
    verified: true, match: true, inStock: true, vatIncluded: true, region: 'Москва', condition: 'new', priceKind: 'exact', evidenceQuote: 'Цемент М500 4900 руб/кг, масса изделия 0,1 кг', conversion }));
  const changed = fixture({}, { sources: { findOffers: async () => ({ offers }) } });
  assert.equal((await changed.updater.run({ apply: true })).counts.updated, 1);
  assert.deepEqual(changed.applies[0].evidence.conversion, conversion);
  const same = fixture({}, { entries: [{ id: 'm1', revision: 1, title: 'Цемент М500', unitId: 'u1', price: '490', type: 'material' }],
    sources: { findOffers: async () => ({ offers }) } });
  assert.equal((await same.updater.run({ apply: true })).counts.unchanged, 1);
  assert.deepEqual(same.checks[0].conversion, conversion); assert.equal(same.applies.length, 0);
});

test('verified supplier pages refresh after restart using durable checks without fake price changes or model availability', async (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createFileMaterialPriceStore } = require('../src/data/materialPriceStore');
  const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
  const { createMaterialPriceSources } = require('../src/services/materialPriceSources');
  const { readFileHistory } = require('../src/data/materialPriceHistory');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-bound-refresh-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-bound-refresh-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const catalogFile = path.join(directory, 'estimate-catalog.json');
  const entry = { id: 'm1', revision: 1, title: 'Цемент М500', type: 'material', unitId: 'u1', price: '500',
    priceTracking: { enabled: true, sourceUrls: [] } };
  fs.writeFileSync(catalogFile, JSON.stringify([entry]));
  fs.writeFileSync(path.join(directory, 'estimate-units.json'), JSON.stringify([{ id: 'u1', value: 'шт' }]));
  createFileMaterialPriceStore(directory).savePriceSettings({ enabled: true }, 0);
  const urls = ['https://petrovich.ru/product/cement', 'https://lemanapro.ru/product/cement'];
  let modelRequests = 0;
  for (let stage = 0; stage < 4; stage++) {
    const priceStore = createFileMaterialPriceStore(directory);
    const catalogStore = createFileEstimateCatalogStore(directory);
    const before = fs.readFileSync(catalogFile, 'utf8');
    const previousHistory = readFileHistory(directory);
    const fetched = []; let searches = 0;
    const sources = createMaterialPriceSources({
      search: async () => { searches++; return stage ? [] : urls; },
      fetchPage: async url => {
        fetched.push(url); assert.ok(urls.includes(url));
        const price = stage < 2 ? '500' : '490';
        const product = { '@type': 'Product', name: entry.title, unitText: 'шт', itemCondition: 'https://schema.org/NewCondition', offers: {
          '@type': 'Offer', price, priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
        } };
        return { url, html: `<html><head><title>${entry.title}</title><script type="application/ld+json">${JSON.stringify(product)}</script></head><body><h1>${entry.title}</h1><p>Регион: Московская область.</p></body></html>` };
      },
      extract: async () => { modelRequests++; throw new Error('Ollama offline'); },
    });
    const updater = createMaterialPriceUpdater({ priceStore, catalogStore, sources,
      unitsStore: { getEstimateUnits: async () => [{ id: 'u1', value: 'шт' }] },
      extractor: { ensureReady: async () => { modelRequests++; throw new Error('Ollama offline'); } },
    });
    const result = await updater.run({ apply: true, force: true });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(fetched, urls, 'Every bound price must be fetched and verified again');
    assert.equal(searches, stage ? 0 : 1, 'After restart the successful check must supply bound URLs before search');
    if (stage === 2) {
      assert.equal(result.counts.updated, 1);
      assert.equal(catalogStore.getCatalogEntries()[0].revision, 2);
      assert.equal(readFileHistory(directory).length, 1);
      assert.deepEqual(catalogStore.getCatalogEntries()[0].priceObservation.sourceIdentity, materialPriceSourceIdentity(entry, 'шт'));
    } else {
      assert.equal(result.counts.unchanged, 1);
      assert.equal(fs.readFileSync(catalogFile, 'utf8'), before, 'Refreshing evidence must not rewrite a catalog revision');
      assert.deepEqual(readFileHistory(directory), previousHistory, 'Refreshing evidence must not create a price event');
    }
    const checks = priceStore.getPriceChecks({ runId: result.id });
    assert.equal(checks.length, 1, 'Confirmation creates exactly one check for the entry');
    assert.deepEqual(checks[0].sourceIdentity, materialPriceSourceIdentity(entry, 'шт'));
    assert.deepEqual(catalogStore.getCatalogEntries()[0].priceTracking.sourceUrls, []);
  }
  assert.equal(modelRequests, 0);
});

test('unchanged checks reject catalog edits made during fetching, including in dry-run', async (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createFileMaterialPriceStore } = require('../src/data/materialPriceStore');
  const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
  const { readFileHistory } = require('../src/data/materialPriceHistory');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-live-confirmation-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-live-confirmation-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const initial = { id: 'm1', revision: 1, title: 'Цемент М500', type: 'material', unitId: 'u1', price: '490', priceTracking: { enabled: true, sourceUrls: [] } };
  const unitsFile = path.join(directory, 'estimate-units.json');
  for (const apply of [false, true]) for (const change of ['price', 'unit', 'sources', 'disabled']) {
    initial.id = `m-${apply}-${change}`;
    fs.writeFileSync(path.join(directory, 'estimate-catalog.json'), JSON.stringify([initial]));
    fs.writeFileSync(unitsFile, JSON.stringify([{ id: 'u1', value: 'шт' }]));
    const priceStore = createFileMaterialPriceStore(directory), catalogStore = createFileEstimateCatalogStore(directory);
    const sources = { findOffers: async () => {
      if (change === 'unit') fs.writeFileSync(unitsFile, JSON.stringify([{ id: 'u1', value: 'кг' }]));
      else {
        const values = change === 'price' ? { price: '990' } : { priceTracking: change === 'sources'
          ? { enabled: true, sourceUrls: ['https://manual.ru/new-product'] } : { enabled: false, sourceUrls: [] } };
        assert.equal(catalogStore.saveCatalogEntry(initial.id, 1, { ...initial, ...values }).revision, 2);
      }
      return { offers: ['one.ru', 'two.ru'].map(domain => ({ title: initial.title, price: '490', url: `https://${domain}/cement`, unit: 'шт',
        verified: true, match: true, inStock: true, vatIncluded: true, condition: 'new', priceKind: 'exact', region: 'Москва', evidenceQuote: 'Цемент М500 490 ₽ за шт' })) };
    } };
    const updater = createMaterialPriceUpdater({ priceStore, catalogStore, sources,
      unitsStore: { getEstimateUnits: async () => [{ id: 'u1', value: 'шт' }] } });
    let writingCalls = 0;
    priceStore.applyMaterialPrice = async () => { writingCalls++; throw new Error('A confirmation must not call the price-writing API'); };
    const result = await updater.run({ apply, force: true });
    assert.equal(result.counts.unchanged, 0, `${change}, apply=${apply}`);
    assert.equal(result.counts.updated, 0); assert.equal(writingCalls, 0);
    assert.equal(result.counts.conflicts + result.counts.skipped, 1, JSON.stringify({ change, apply, result, checks: priceStore.getPriceChecks({ runId: result.id }) }));
    const check = priceStore.getPriceChecks({ runId: result.id })[0];
    assert.notEqual(check.status, 'unchanged');
    const current = catalogStore.getCatalogEntries()[0];
    assert.equal(current.price, change === 'price' ? '990' : '490');
    assert.equal(current.revision, change === 'unit' ? 1 : 2);
    assert.ok(readFileHistory(directory).every(event => event.actor.type !== 'robot'), 'only the deliberate admin edits can add price events');
  }
});
