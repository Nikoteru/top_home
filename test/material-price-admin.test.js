const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
const { createFileEstimatesStore } = require('../src/data/estimatesStore');
const { createFileMaterialPriceStore } = require('../src/data/materialPriceStore');
const { createFileMaterialPriceHistoryStore } = require('../src/data/materialPriceHistory');
const { createEstimateCatalogRouter } = require('../src/routes/estimateCatalogAdmin');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-price-admin-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-price-admin-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const catalog = createFileEstimateCatalogStore(directory);
  const units = createFileEstimatesStore(directory);
  const prices = createFileMaterialPriceStore(directory);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    const role = req.get('x-test-role');
    req.session = { isAdmin: Boolean(role), adminRole: role };
    next();
  });
  app.use('/admin/estimate-catalog', createEstimateCatalogRouter({ catalogStore: catalog, unitsStore: units, priceStore: prices, historyStore: createFileMaterialPriceHistoryStore(directory), actorResolver: async (req) => ({ type: 'user', id: 'price-ui-test-user', username: 'price-ui-test', role: req.session.adminRole }) }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/admin/estimate-catalog`;
  const get = (url, role = 'admin') => fetch(base + url, { headers: role ? { 'x-test-role': role } : {}, redirect: 'manual' });
  const post = (url, values, role = 'admin') => fetch(base + url, { method: 'POST', headers: role ? { 'x-test-role': role } : {}, body: new URLSearchParams(values), redirect: 'manual' });
  return { directory, catalog, units, prices, get, post };
}

test('ordinary admins configure free local price checks with authentication and revision conflicts', async (t) => {
  const { directory, prices, get, post } = await fixture(t);
  for (const response of [await get('/prices', ''), await post('/prices/settings', {}, '')]) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin/login');
  }
  assert.deepEqual(fs.readdirSync(directory), []);
  let response = await get('/prices');
  assert.equal(response.status, 200);
  let html = await response.text();
  assert.ok(html.includes('06:00, 10:00, 14:00 и 18:00 МСК'));
  assert.ok(html.includes('Ollama'));
  assert.ok(!html.includes('Максимальное изменение цены'));
  assert.ok(html.includes('type="hidden" name="maxChangePercent" value="50"'));
  assert.ok(!/name="(?:apiKey|api_key|token)"/u.test(html));
  assert.equal((await get('/prices', 'superadmin')).status, 200);

  const values = { revision: '0', enabled: '1', model: 'qwen2.5:0.5b', minSources: '2', maxChangePercent: '35', minPriceToMedian: '0.65', maxMaterialsPerRun: '100' };
  response = await post('/prices/settings', { ...values, provider: 'paid-provider', hours: '1', region: 'other' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/admin/estimate-catalog/prices?saved=1');
  const saved = prices.getPriceSettings();
  assert.equal(saved.revision, 1);
  assert.equal(saved.enabled, true);
  assert.equal(saved.provider, 'ollama');
  assert.equal(saved.region, 'Московская область');
  assert.deepEqual(saved.hours, [6, 10, 14, 18]);
  assert.equal(saved.maxChangePercent, 35);
  assert.ok((await (await get('/prices')).text()).includes('type="hidden" name="maxChangePercent" value="35"'), 'the legacy setting is retained without an obsolete editable control');

  response = await post('/prices/settings', { ...values, model: 'different:model' });
  assert.equal(response.status, 409);
  html = await response.text();
  assert.ok(html.includes('value="different:model"'));
  assert.ok(html.includes('value="0"'));
  assert.equal(prices.getPriceSettings().model, saved.model);
  response = await post('/prices/settings', { ...values, enabled: '', revision: '1', minSources: '1', model: '<script>bad()</script>' });
  assert.equal(response.status, 422);
  html = await response.text();
  assert.ok(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(!html.includes('<script>bad()</script>'));
  assert.ok(html.includes('Автообновление включено'), 'a rejected form does not change the displayed saved scheduler status');
  assert.equal(prices.getPriceSettings().revision, 1);
  assert.equal((await post('/prices/settings', { ...values, revision: '' })).status, 422);
  assert.equal(prices.getPriceSettings().revision, 1);
});

test('material tracking persists exact source links and keeps submitted configuration on validation errors', async (t) => {
  const { catalog, get, post } = await fixture(t);
  const values = { type: 'material', title: 'Доска 50×150', unitId: '5', price: '12.3456', priceTrackingPresented: '1', priceTrackingEnabled: '1', priceTrackingQuery: 'Доска сухая 50×150', priceTrackingSourceUrls: 'https://petrovich.ru/product/one/\nhttps://lemanapro.ru/product/two/' };
  assert.equal((await post('', values)).status, 303);
  let entry = catalog.getCatalogEntries()[0];
  assert.deepEqual(entry.priceTracking, { enabled: true, query: values.priceTrackingQuery, sourceUrls: ['https://petrovich.ru/product/one/', 'https://lemanapro.ru/product/two/'] });
  assert.equal((await post('/' + entry.id, { type: entry.type, title: entry.title, unitId: entry.unitId, price: entry.price, revision: '1' })).status, 303);
  entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.priceTracking.query, values.priceTrackingQuery, 'older clients omitting tracking keep the saved configuration');
  const response = await post('/' + entry.id, { ...values, revision: String(entry.revision), priceTrackingQuery: '<script>tracking()</script>', priceTrackingSourceUrls: 'javascript:alert(1)' });
  assert.equal(response.status, 422);
  const html = await response.text();
  assert.ok(html.includes('&lt;script&gt;tracking()&lt;/script&gt;'));
  assert.ok(html.includes('javascript:alert(1)'));
  assert.ok(!html.includes('<script>tracking()</script>'));
  assert.equal(catalog.getCatalogEntries()[0].revision, entry.revision);
  assert.equal((await post('', { ...values, type: 'work', title: 'Монтаж', priceTrackingSourceUrls: 'javascript:bad()' })).status, 303);
  const work = catalog.getCatalogEntries().find((item) => item.type === 'work');
  assert.equal(work.priceTracking.enabled, false);
  assert.deepEqual(work.priceTracking.sourceUrls, []);
  assert.ok((await (await get('')).text()).includes('href="/admin/estimate-catalog/prices"'));
});

test('authorized dimension and coating settings persist, survive old forms and can be cleared', async (t) => {
  const { catalog, get, post } = await fixture(t);
  const values = { type: 'material', title: 'Масло Gnature 245', unitId: '5', price: '100', priceTrackingPresented: '1',
    priceTrackingEnabled: '1', priceTrackingDimensionsPresented: '1', priceTrackingAllowAnyDimensions: '1',
    priceTrackingCoverageM2PerLitre: '18', priceTrackingCoatingLayers: '1', priceTrackingCoverageSourceUrl: 'https://www.gnature.ru/catalog/tverdoe-maslo-245' };
  assert.equal((await post('', values)).status, 303);
  let entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.priceTracking.allowAnyDimensions, true);
  assert.equal(entry.priceTracking.coverageM2PerLitre, '18');
  assert.equal(entry.priceTracking.coatingLayers, 1);
  const html = await (await get('/' + entry.id + '/edit')).text();
  assert.ok(html.includes('name="priceTrackingCoverageM2PerLitre" value="18"'));
  assert.equal((await post('/' + entry.id, { type: entry.type, title: entry.title, unitId: entry.unitId, price: entry.price,
    revision: String(entry.revision), priceTrackingPresented: '1', priceTrackingEnabled: '1' })).status, 303);
  entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.priceTracking.allowAnyDimensions, true);
  assert.equal(entry.priceTracking.coverageM2PerLitre, '18');
  for (const patch of [{ priceTrackingCoverageM2PerLitre: '0' }, { priceTrackingCoatingLayers: '3' }, { priceTrackingCoverageSourceUrl: 'javascript:alert(1)' }]) {
    assert.equal((await post('/' + entry.id, { ...values, ...patch, revision: String(entry.revision) })).status, 422);
    assert.equal(catalog.getCatalogEntries()[0].revision, entry.revision);
  }
  const cleared = { ...values, revision: String(entry.revision), priceTrackingAllowAnyDimensions: '', priceTrackingCoverageM2PerLitre: '' };
  assert.equal((await post('/' + entry.id, cleared)).status, 303);
  entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.priceTracking.allowAnyDimensions, false);
  assert.equal(entry.priceTracking.coverageM2PerLitre, undefined);
  assert.equal(entry.priceTracking.coverageSourceUrl, undefined);
});

test('curated price identity persists independently of the display title and survives old tracking forms', async (t) => {
  const { catalog, get, post } = await fixture(t);
  const values = { type: 'material', title: 'Брус (для стропил)', unitId: '5', price: '12.3456', priceTrackingPresented: '1',
    priceTrackingEnabled: '1', priceTrackingMatchTitle: '  Брус 200х150х6000 сорт 1  ', priceTrackingQuery: 'Брус купить' };
  assert.equal((await post('', values)).status, 303);
  let entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.title, values.title);
  assert.equal(entry.priceTracking.matchTitle, values.priceTrackingMatchTitle.trim());
  assert.ok((await (await get('/' + entry.id + '/edit')).text()).includes('name="priceTrackingMatchTitle" value="Брус 200х150х6000 сорт 1"'));
  const legacy = { ...values, revision: String(entry.revision), priceTrackingQuery: 'Новый запрос' };
  delete legacy.priceTrackingMatchTitle;
  assert.equal((await post('/' + entry.id, legacy)).status, 303);
  entry = catalog.getCatalogEntries()[0];
  assert.equal(entry.priceTracking.matchTitle, values.priceTrackingMatchTitle.trim());
  assert.equal(entry.priceTracking.query, 'Новый запрос');
  assert.equal((await post('/' + entry.id, { ...legacy, revision: String(entry.revision), 'priceTrackingMatchTitle[title]': 'Брус' })).status, 422);
  assert.equal(catalog.getCatalogEntries()[0].revision, entry.revision);
  const rejected = await post('/' + entry.id, { ...legacy, revision: String(entry.revision), priceTrackingMatchTitle: '<script>identity()</script>', price: '-1' });
  assert.equal(rejected.status, 422);
  const html = await rejected.text();
  assert.ok(html.includes('&lt;script&gt;identity()&lt;/script&gt;'));
  assert.ok(!html.includes('<script>identity()</script>'));
});

test('package quantity editor validates, escapes rejected input and preserves values omitted by old forms', async (t) => {
  const { catalog, get, post } = await fixture(t);
  const values = { type: 'material', title: 'Плита утеплителя', unitId: '10', price: '120', priceTrackingPresented: '1',
    priceTrackingEnabled: '1', priceTrackingPackageQuantity: '000006' };
  assert.equal((await post('', values)).status, 303);
  let current = catalog.getCatalogEntries()[0];
  assert.equal(current.priceTracking.packageQuantity, '6');
  let html = await (await get('/' + current.id + '/edit')).text();
  assert.ok(html.includes('name="priceTrackingPackageQuantity" value="6"'));
  assert.ok(html.includes('Изделий в упаковке'));
  const oldForm = { ...values, revision: String(current.revision) }; delete oldForm.priceTrackingPackageQuantity;
  assert.equal((await post('/' + current.id, oldForm)).status, 303);
  current = catalog.getCatalogEntries()[0]; assert.equal(current.priceTracking.packageQuantity, '6');
  const invalid = await post('/' + current.id, { ...values, revision: String(current.revision), priceTrackingPackageQuantity: '<script>package()</script>' });
  assert.equal(invalid.status, 422); html = await invalid.text();
  assert.ok(html.includes('&lt;script&gt;package()&lt;/script&gt;')); assert.ok(!html.includes('<script>package()</script>'));
  assert.equal(catalog.getCatalogEntries()[0].priceTracking.packageQuantity, '6');
  assert.equal((await post('/' + current.id, { ...values, revision: String(current.revision), 'priceTrackingPackageQuantity[bad]': '6', priceTrackingPackageQuantity: undefined })).status, 422);
});

test('price history keeps source links safe, escapes audit data, filters checks and shows Moscow time', async (t) => {
  const { catalog, prices, get } = await fixture(t);
  const material = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Материал <unsafe>', unitId: '5', price: '10' });
  const another = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Другой материал', unitId: '5', price: '20' });
  const run = prices.createPriceRun({ slotKey: '2026-12-04T06', startedAt: '2026-12-04T03:00:00.000Z', mode: 'scheduled' });
  prices.finishPriceRun(run.id, { status: 'partial', counts: { processed: 2, updated: 1, skipped: 1 }, finishedAt: '2026-12-04T03:01:00.000Z' });
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: '2026-12-04T03:00:00.000Z', status: 'updated', reason: '', oldPrice: '10', newPrice: '12.3456', offers: [
    { title: '<img src=x onerror=bad()>', url: 'https://petrovich.ru/product/one/', price: '12.3456', unit: 'м²', verified: true },
    { title: '<script>source()</script>', url: 'javascript:source()', price: '9', unit: 'м²' },
  ] });
  prices.recordPriceCheck({ runId: run.id, catalogId: another.id, checkedAt: '2026-12-04T03:00:01.000Z', status: 'skipped', reason: '<script>reason()</script>', oldPrice: '20', newPrice: '', sourceUrl: 'data:text/html,bad', offers: [],
    diagnostics: { searches: [{engine:'<script>engine()</script>',status:'error',reason:'HTTP_STATUS',domains:['<img src=x onerror=domain()>']}],
      counts:{searchPages:1,productPages:1,verifiedSuppliers:0},pages:[{supplier:'<script>supplier()</script>',fetch:{status:'ok'},extraction:{status:'rejected',reason:'NO_VERIFIED_OFFER'}}] } });
  let response = await get('/prices');
  assert.equal(response.status, 200);
  let html = await response.text();
  assert.ok(html.includes('06:00'));
  assert.ok(html.includes('12.3456 ₽'));
  assert.ok(html.includes('href="https://petrovich.ru/product/one/"'));
  assert.ok(html.includes('&lt;img src=x onerror=bad()&gt;'));
  assert.ok(html.includes('&lt;script&gt;reason()&lt;/script&gt;'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes('href="data:'));
  assert.ok(!html.includes('<script>source()</script>'));
  assert.ok(html.includes('Диагностика поиска'));
  assert.ok(html.includes('&lt;script&gt;engine()&lt;/script&gt;'));
  assert.ok(html.includes('&lt;script&gt;supplier()&lt;/script&gt;'));
  assert.ok(html.includes('Сайт отклонил запрос'));
  assert.ok(!html.includes('<script>engine()</script>'));
  assert.ok(!html.includes('<img src=x onerror=domain()>'));
  response = await get('/prices?runId=' + encodeURIComponent(run.id) + '&catalogId=' + encodeURIComponent(material.id));
  html = await response.text();
  assert.ok(html.includes('12.3456 ₽'));
  assert.ok(!html.includes('&lt;script&gt;reason()&lt;/script&gt;'));

  const updated = prices.applyMaterialPrice({ catalogId: material.id, expectedRevision: 1, price: '13.00001', runId: run.id,
    checkedAt: '2026-12-04T03:10:00.000Z', evidence: { sourceUrl: 'https://petrovich.ru/product/one/', sourceTitle: 'Материал', supplier: 'Поставщик', offersCount: 2, offers: [
      { url: 'https://petrovich.ru/product/one/', price: '13.00001', verified: true }, { url: 'https://lemanapro.ru/product/two/', price: '14', verified: true },
    ] } });
  assert.equal(updated.revision, 2);
  for (const pathname of ['', '/' + material.id + '/edit']) {
    html = await (await get(pathname)).text();
    assert.ok(html.includes('06:10'));
    assert.ok(html.includes('href="https://petrovich.ru/product/one/"'));
    assert.ok(html.includes('13.00001'));
  }
});

test('request failures and cached search skips stay visible even when the run has no execution errors', async (t) => {
  const { catalog, prices, get } = await fixture(t);
  const material = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Цемент М500', unitId: '1', price: '500' });
  const run = prices.createPriceRun({ slotKey: 'request-diagnostics', startedAt: '2026-12-07T06:00:00.000Z', mode: 'apply' });
  prices.finishPriceRun(run.id, { status: 'completed', counts: { processed: 1, confirmed: 0, updated: 0, unchanged: 0, skipped: 1, errors: 0,
    requestFailures: 2, sourceTimeouts: 1, modelTimeouts: 1, cachedSkips: 1, requestRetries: 1, materialTimeouts: 0 }, finishedAt: '2026-12-07T06:01:00.000Z' });
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, oldPrice: '500', newPrice: '', checkedAt: '2026-12-07T06:00:00.000Z', status: 'skipped', offers: [],
    diagnostics: { searches: [{ engine: 'bing', status: 'skipped', reason: 'TIMEOUT', attempts: 0, elapsedMs: 0 }],
      pages: [{ supplier: 'shop.ru', fetch: { status: 'ok' }, extraction: { status: 'error', reason: 'MODEL_TIMEOUT' } }] } });
  const html = await (await get('/prices?runId=' + run.id)).text();
  assert.ok(html.includes('Сбоев запросов к источникам и модели: 2'));
  assert.ok(html.includes('таймаутов источников: 1'));
  assert.ok(html.includes('таймаутов модели: 1'));
  assert.ok(html.includes('пропусков по кэшу прошлых отказов: 1'));
  assert.ok(html.includes('Запрос не отправлен: использован кэш прошлого отказа.'));
  assert.ok(html.includes('Локальная модель не завершила проверку вовремя'));
  assert.ok(html.includes('попыток: 0'));
});
