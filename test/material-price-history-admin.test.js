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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-price-history-admin-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-price-history-admin-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const catalog = createFileEstimateCatalogStore(directory);
  const units = createFileEstimatesStore(directory);
  const prices = createFileMaterialPriceStore(directory);
  const history = createFileMaterialPriceHistoryStore(directory);
  const actor = { type: 'user', id: 'admin', username: 'trusted-admin', role: 'admin' };
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    const role = req.get('x-test-role');
    req.session = { isAdmin: Boolean(role), adminRole: role, adminUsername: 'trusted-admin' };
    next();
  });
  app.use('/admin/estimate-catalog', createEstimateCatalogRouter({ catalogStore: catalog, unitsStore: units, priceStore: prices, historyStore: history, actorResolver: async () => ({ ...actor }) }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/admin/estimate-catalog`;
  const get = (url, role = 'admin') => fetch(base + url, { headers: role ? { 'x-test-role': role } : {}, redirect: 'manual' });
  const post = (url, values) => fetch(base + url, { method: 'POST', headers: { 'x-test-role': 'admin' }, body: new URLSearchParams(values), redirect: 'manual' });
  return { directory, catalog, units, prices, history, actor, get, post };
}

test('ordinary admin sees actual manual/robot changes; forged actors and no-op edits do not rewrite history', async (t) => {
  const { catalog, prices, history, actor, get, post } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Board', unitId: '5', price: '1.0001' });
  const target = '/' + created.id;
  let response = await get(target + '/history', '');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/login');
  assert.equal((await get('/missing/history')).status, 404);
  assert.equal((await get(target + '/history')).status, 200);
  const values = { type: 'material', title: 'Board', unitId: '5', price: '2.123456789012345678', revision: '1', 'actor[type]': 'robot', 'actor[id]': 'forged-id', 'actor[username]': 'forged-user', adminUsername: 'forged-user', adminRole: 'superadmin' };
  assert.equal((await post(target, values)).status, 303);
  let changes = await history.getPriceHistory(created.id);
  const manual = changes.find((change) => change.catalogRevision === 2);
  assert.deepEqual(manual.actor, actor);
  assert.equal(manual.oldPrice, '1.0001');
  assert.equal(manual.newPrice, '2.123456789012345678');
  const before = changes.length;
  assert.equal((await post(target, { ...values, revision: '2', title: 'Renamed Board', price: '2.1234567890123456780' })).status, 303);
  assert.equal((await history.getPriceHistory(created.id)).length, before);

  const run = prices.createPriceRun({ slotKey: '2026-12-05T06', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  const offers = [{ url: 'https://petrovich.ru/product/one/', verified: true, price: '3.4567' }, { url: 'https://lemanapro.ru/product/two/', verified: true, price: '4' }];
  const updated = prices.applyMaterialPrice({ catalogId: created.id, expectedRevision: 3, price: '3.4567', runId: run.id, checkedAt: '2026-12-05T03:00:00.000Z', evidence: { sourceUrl: offers[0].url, sourceTitle: 'Board source', supplier: 'Supplier', offersCount: 2, offers } });
  assert.equal(updated.revision, 4);
  changes = await history.getPriceHistory(created.id);
  assert.deepEqual(changes.find((change) => change.catalogRevision === 4).actor, { type: 'robot', id: 'material-price-updater' });
  let html = await (await get(target + '/history')).text();
  assert.ok(html.includes('trusted-admin'));
  assert.ok(html.includes('Робот обновления цен'));
  assert.ok(html.includes('2.123456789012345678 ₽'));
  assert.ok(!html.includes('forged-user'));
  assert.ok((await (await get(target + '/edit')).text()).includes('href="/admin/estimate-catalog/' + created.id + '/history"'));

  assert.equal((await post(target, { type: 'work', title: 'Converted work', unitId: '5', price: '3.4567', revision: '4' })).status, 303);
  assert.equal((await get(target + '/history')).status, 200, 'a material-to-work conversion keeps its existing audit accessible');
  assert.ok((await (await get(target + '/edit')).text()).includes('href="/admin/estimate-catalog/' + created.id + '/history"'));
  const work = catalog.saveCatalogEntry(null, null, { type: 'work', title: 'Clean work', unitId: '5', price: '10' });
  assert.equal((await get('/' + work.id + '/history')).status, 404);
  assert.ok(!(await (await get('/' + work.id + '/edit')).text()).includes('href="/admin/estimate-catalog/' + work.id + '/history"'));
  const archived = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Archived without old audit', unitId: '5', archived: true });
  html = await (await get('/' + archived.id + '/history')).text();
  assert.ok(html.includes('Записей об изменении цены пока нет.'));
  assert.ok(html.includes('Материал в архиве'));
  html = await (await get('?archived=all')).text();
  assert.ok(html.includes('href="/admin/estimate-catalog/' + archived.id + '/history"'));
  assert.ok(!html.includes('href="/admin/estimate-catalog/' + work.id + '/history"'));
});

test('history escapes actors/reasons/titles, links only HTTPS and uses historical unit snapshots', async (t) => {
  const { directory, catalog, get } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Current material', unitId: '5', price: '12' });
  const base = { catalogId: created.id, oldPrice: '0', newPrice: '12.345678901234567890', catalogRevision: 2, catalogTitle: '<img src=x onerror=oldTitle()>', unitId: '5' };
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify([
    { ...base, id: 'event-user', changedAt: '2026-12-05T03:30:00.000Z', actor: { type: 'user', id: 'admin', username: '<script>actor()</script>', role: 'admin' }, oldUnitValue: 'former-unit', unitValue: 'historical-unit', reason: '<script>reason()</script>', sourceUrl: 'https://petrovich.ru/product/one/', sourceTitle: '<script>source()</script>' },
    { ...base, id: 'event-robot', changedAt: '2026-12-05T03:20:00.000Z', actor: { type: 'robot', id: 'material-price-updater' }, unitValue: '', sourceUrl: 'javascript:source()', timeBasis: 'check-start' },
    { ...base, id: 'event-unknown', changedAt: '2026-12-05T03:10:00.000Z', actor: { type: 'unknown', id: 'unknown', username: 'fake-superadmin', role: 'superadmin' }, unitValue: '', sourceUrl: 'http://example.test/unsafe' },
  ]), { mode: 0o600 });
  const response = await get('/' + created.id + '/history');
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const name of ['actor', 'reason', 'source']) {
    assert.ok(html.includes('&lt;script&gt;' + name + '()&lt;/script&gt;'));
    assert.ok(!html.includes('<script>' + name + '()</script>'));
  }
  assert.ok(html.includes('&lt;img src=x onerror=oldTitle()&gt;'));
  assert.ok(html.includes('href="https://petrovich.ru/product/one/"'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes('href="http://'));
  assert.ok(html.includes('06:30 МСК'));
  assert.ok(html.includes('12.345678901234567890 ₽'));
  assert.ok(html.includes('former-unit → historical-unit'));
  assert.ok(!html.includes('Квадратный метр'));
  assert.ok(html.includes('Автор не определён'));
  assert.ok(!html.includes('fake-superadmin'));
  assert.ok(html.includes('сохранено время начала автоматической проверки'));
});

test('history pagination follows opaque timestamp/id cursors without inventing older events', async (t) => {
  const { directory, catalog, get } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Paged material', unitId: '5' });
  const records = Array.from({ length: 51 }, (_, index) => ({ id: 'event-' + String(index).padStart(3, '0'), catalogId: created.id, changedAt: '2026-12-05T03:00:00.000Z', oldPrice: '1', newPrice: '2', actor: { type: 'user', id: 'admin', username: 'Author' + String(index).padStart(3, '0') }, unitValue: 'snapshot-unit' }));
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify(records), { mode: 0o600 });
  let html = await (await get('/' + created.id + '/history')).text();
  assert.ok(html.includes('Author050'));
  assert.ok(!html.includes('Author000'));
  const next = html.match(/href="(\/admin\/estimate-catalog\/[^"]+\/history\?before=[^"]+)"/u)?.[1];
  assert.ok(next, 'older history is reachable');
  html = await (await get(next.replace('/admin/estimate-catalog', ''))).text();
  assert.ok(html.includes('Author000'));
  assert.ok(!html.includes('Author050'));
  html = await (await get('/' + created.id + '/history?before=' + encodeURIComponent('<script>cursor()</script>'))).text();
  assert.ok(html.includes('Записей об изменении цены пока нет.'));
  assert.ok(!html.includes('<script>cursor()</script>'));
});
