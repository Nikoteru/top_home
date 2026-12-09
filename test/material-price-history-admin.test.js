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

test('catalog materials show the last actual price author and Moscow time despite later checks or unrelated edits', async (t) => {
  const { directory, catalog, prices, history, get } = await fixture(t);
  const material = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Board with author', unitId: '5', price: '130' });
  const work = catalog.saveCatalogEntry(null, null, { type: 'work', title: 'Work without material annotation', unitId: '5', price: '10' });
  const changes = [
    { id: 'older-user', catalogId: material.id, changedAt: '2026-12-08T03:00:00.000Z', oldPrice: '100', newPrice: '120', actor: { type: 'user', id: 'admin', username: 'earlier-author' } },
    { id: 'last-robot', catalogId: material.id, changedAt: '2026-12-09T03:45:00.000Z', oldPrice: '120', newPrice: '130', actor: { type: 'robot', id: 'material-price-updater' } },
  ];
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify(changes));
  const metadataEdit = catalog.saveCatalogEntry(material.id, 1, { type: 'material', title: 'Renamed board with author', unitId: '5', price: '130.00' },
    { actor: { type: 'user', id: 'superadmin', username: 'metadata-editor' } });
  assert.equal(metadataEdit.revision, 2);
  assert.equal(history.getPriceHistory(material.id).length, 2);
  const run = prices.createPriceRun({ slotKey: '2026-12-09T10', startedAt: '2026-12-09T07:00:00.000Z', mode: 'apply' });
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: '2026-12-09T07:00:00.000Z', status: 'unchanged', reason: 'Confirmed again', offers: [] });
  for (const role of ['admin', 'superadmin']) {
    for (const route of ['', '/' + material.id + '/edit']) {
      const response = await get(route, role);
      assert.equal(response.status, 200);
      const body = await response.text();
      const mark = body.match(/<span class="estimate-price-last-change"[\s\S]*?<\/time>/u)?.[0];
      assert.ok(mark, route);
      assert.ok(mark.includes('Робот обновления цен'));
      assert.ok(mark.includes('2026-12-09T03:45:00.000Z'));
      assert.ok(mark.includes('06:45 МСК'));
      assert.ok(!mark.includes('10:00'));
      assert.ok(!body.includes('metadata-editor'));
      assert.ok(!body.includes('earlier-author'));
    }
  }
  const body = await (await get('')).text();
  const row = [...body.matchAll(/<tr>[\s\S]*?<\/tr>/gu)].find(match => match[0].includes('Work without material annotation'))?.[0];
  assert.ok(row);
  assert.ok(!row.includes('estimate-price-last-change'));
  assert.ok(!(await (await get('/' + work.id + '/edit')).text()).includes('estimate-price-last-change'));
});

test('catalog author snapshots are escaped and older unknown history never borrows a current user name', async (t) => {
  const { directory, catalog, get } = await fixture(t);
  const create = title => catalog.saveCatalogEntry(null, null, { type: 'material', title, unitId: '5', price: '10' });
  const user = create('User changed'), unknown = create('Unknown changed'), legacy = create('Without recorded history');
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify([
    { id: 'user-last', catalogId: user.id, changedAt: '2026-12-09T20:30:00.000Z', oldPrice: '5', newPrice: '10', actor: { type: 'user', id: 'admin', username: '<script>lastAuthor()</script>' } },
    { id: 'unknown-last', catalogId: unknown.id, changedAt: '2026-12-08T20:30:00.000Z', oldPrice: '5', newPrice: '10', actor: { type: 'unknown', id: 'unknown', username: 'untrusted-author' } },
  ]));
  const list = await (await get('')).text();
  assert.ok(list.includes('&lt;script&gt;lastAuthor()&lt;/script&gt;'));
  assert.ok(!list.includes('<script>lastAuthor()</script>'));
  assert.ok(list.includes('Автор не определён'));
  assert.ok(!list.includes('untrusted-author'));
  assert.ok(list.includes('Нет записи об изменении цены'));
  for (const route of ['/' + user.id + '/edit', '/' + unknown.id + '/edit', '/' + legacy.id + '/edit']) {
    assert.equal((await get(route)).status, 200);
  }
  const filtered = await (await get('?type=work')).text();
  assert.ok(!filtered.includes('estimate-price-last-change'));
});

test('ordinary admin sees actual manual/robot changes; forged actors and no-op edits do not rewrite history', async (t) => {
  const { catalog, prices, history, actor, get, post } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Board', unitId: '5', price: '1.0001' });
  const target = '/' + created.id;
  let response = await get(target + '/history', '');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/login');
  assert.equal((await get(target + '/history', 'manager')).status, 403);
  assert.equal((await get(target + '/history', 'superadmin')).status, 200);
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

test('latest robot check is separate from price changes, visible without history and filtered by material', async (t) => {
  const { catalog, prices, history, get } = await fixture(t);
  const material = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Unchecked material', unitId: '5' });
  const another = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Another material', unitId: '5' });
  const savedMaterial = catalog.getCatalogEntries().find((entry) => entry.id === material.id);
  const target = '/' + material.id + '/history';
  let html = await (await get(target)).text();
  assert.ok(html.includes('Последняя проверка роботом'));
  assert.ok(html.includes('Проверок роботом пока нет.'));
  assert.ok(html.includes('Журнал проверок этого материала'));
  assert.ok(html.includes('href="/admin/estimate-catalog/prices?catalogId=' + encodeURIComponent(material.id) + '"'));

  const run = prices.createPriceRun({ slotKey: '2026-12-05T06', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: '2026-12-05T03:00:00.000Z', status: 'unchanged', reason: 'older-confirmed-check', offers: [] });
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: '2026-12-05T03:12:00.000Z', status: 'skipped', reason: 'no_verified_offers', offers: [] });
  prices.recordPriceCheck({ runId: run.id, catalogId: another.id, checkedAt: '2026-12-05T03:20:00.000Z', status: 'error', reason: 'another-material-failure', offers: [] });
  html = await (await get(target)).text();
  assert.ok(html.includes('Проверка пропущена'));
  assert.ok(html.includes('Нет подтверждённых предложений'));
  assert.ok(html.includes('datetime="2026-12-05T03:12:00.000Z"'));
  assert.ok(html.includes('06:12 МСК'));
  assert.ok(html.includes('Записей об изменении цены пока нет.'));
  assert.ok(!html.includes('estimate-material-price-change'));
  assert.ok(!html.includes('Цена подтверждена без изменений'));
  assert.ok(!html.includes('older-confirmed-check'));
  assert.ok(!html.includes('another-material-failure'));
  assert.deepEqual(await history.getPriceHistory(material.id), []);
  assert.deepEqual(catalog.getCatalogEntries().find((entry) => entry.id === material.id), savedMaterial);
});

test('converted prices expose raw supplier units and calculation in history, unchanged checks and journal with escaped metadata', async (t) => {
  const { directory, catalog, prices, history, get } = await fixture(t);
  const material = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Крепёж М6', unitId: '1', price: '10' });
  const conversion = { sourcePrice: '120', sourceUnit: 'кг', supplierUnit: 'килограмм', targetUnit: 'шт.', factor: '0.1', quantityPerSourceUnit: '10', formula: '120 / 10 = 12' };
  const run = prices.createPriceRun({ slotKey: 'converted', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  const offers = ['one.ru', 'two.ru'].map(domain => ({ url: `https://${domain}/product/one`, price: '12', unit: 'шт.', verified: true, conversion }));
  const saved = prices.applyMaterialPrice({ runId: run.id, catalogId: material.id, expectedRevision: 1, price: '12', checkedAt: run.startedAt,
    evidence: { sourceUrl: offers[0].url, sourceTitle: 'Крепёж М6', supplier: 'one.ru', offersCount: 2, offers, conversion } });
  assert.equal(saved.revision, 2);
  const before = history.getPriceHistory(material.id);
  assert.equal(before.filter(event => event.actor.type === 'robot').length, 1);
  prices.recordPriceCheck({ runId: run.id, catalogId: material.id, checkedAt: '2026-12-05T03:30:00.000Z', status: 'unchanged', reason: 'Текущая цена подтверждена источниками.',
    oldPrice: '12', newPrice: '12', conversion, offers });
  let html = await (await get('/' + material.id + '/history')).text();
  assert.ok(html.includes('Цена подтверждена без изменений'));
  assert.ok(html.includes('120 ₽ / кг'));
  assert.ok(html.includes('На сайте: килограмм.'));
  assert.ok(html.includes('120 / 10 = 12'));
  assert.ok(html.includes('12 ₽ / шт.'));
  assert.equal((html.match(/estimate-price-conversion/gu) || []).length, 2, 'latest check and actual robot event both show their calculation');
  assert.deepEqual(history.getPriceHistory(material.id), before, 'rendering an unchanged check creates no extra event');
  html = await (await get('/prices?catalogId=' + material.id)).text();
  assert.ok(html.includes('Исходная цена поставщика'));
  assert.ok(html.includes('120 ₽ / кг'));
  assert.ok(html.includes('12 ₽ / шт.'));

  const dangerous = { ...conversion, sourcePrice: '<script>rawPrice()</script>', sourceUnit: '<script>sourceUnit()</script>', supplierUnit: '<script>supplierUnit()</script>',
    targetUnit: '<img src=x onerror=targetUnit()>', formula: '<script>formula()</script>' };
  const checksFile = path.join(directory, 'material-price-checks.json');
  const rawChecks = JSON.parse(fs.readFileSync(checksFile, 'utf8'));
  rawChecks.forEach(check => { check.conversion = dangerous; check.offers = check.offers.map(offer => ({ ...offer, conversion: dangerous })); });
  fs.writeFileSync(checksFile, JSON.stringify(rawChecks));
  const eventsFile = path.join(directory, 'material-price-history.json');
  fs.writeFileSync(eventsFile, JSON.stringify(before.map(event => event.actor.type === 'robot' ? { ...event, conversion: dangerous } : event)));
  for (const route of ['/' + material.id + '/history', '/prices?catalogId=' + material.id]) {
    html = await (await get(route)).text();
    for (const name of ['rawPrice', 'sourceUnit', 'supplierUnit', 'formula']) {
      assert.ok(html.includes('&lt;script&gt;' + name + '()&lt;/script&gt;'), route);
      assert.ok(!html.includes('<script>' + name + '()</script>'), route);
    }
    assert.ok(html.includes('&lt;img src=x onerror=targetUnit()&gt;'));
    assert.ok(!html.includes('<img src=x onerror=targetUnit()>'));
  }
});

test('history escapes actors/reasons/titles, links only HTTPS and uses historical unit snapshots', async (t) => {
  const { directory, catalog, prices, get } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Current material', unitId: '5', price: '12' });
  const base = { catalogId: created.id, oldPrice: '0', newPrice: '12.345678901234567890', catalogRevision: 2, catalogTitle: '<img src=x onerror=oldTitle()>', unitId: '5' };
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify([
    { ...base, id: 'event-user', changedAt: '2026-12-05T03:30:00.000Z', actor: { type: 'user', id: 'admin', username: '<script>actor()</script>', role: 'admin' }, oldUnitValue: 'former-unit', unitValue: 'historical-unit', reason: '<script>reason()</script>', sourceUrl: 'https://petrovich.ru/product/one/', sourceTitle: '<script>source()</script>' },
    { ...base, id: 'event-robot', changedAt: '2026-12-05T03:20:00.000Z', actor: { type: 'robot', id: 'material-price-updater' }, unitValue: '', sourceUrl: 'javascript:source()', timeBasis: 'check-start' },
    { ...base, id: 'event-unknown', changedAt: '2026-12-05T03:10:00.000Z', actor: { type: 'unknown', id: 'unknown', username: 'fake-superadmin', role: 'superadmin' }, unitValue: '', sourceUrl: 'http://example.test/unsafe' },
  ]), { mode: 0o600 });
  const run = prices.createPriceRun({ slotKey: '2026-12-05T06', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  prices.recordPriceCheck({ runId: run.id, catalogId: created.id, checkedAt: '2026-12-05T03:45:00.000Z', status: '<script>checkStatus()</script>', reason: '<script>checkReason()</script>', offers: [] });
  const response = await get('/' + created.id + '/history');
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const name of ['actor', 'reason', 'source', 'checkStatus', 'checkReason']) {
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
  const { directory, catalog, prices, get } = await fixture(t);
  const created = catalog.saveCatalogEntry(null, null, { type: 'material', title: 'Paged material', unitId: '5' });
  const records = Array.from({ length: 51 }, (_, index) => ({ id: 'event-' + String(index).padStart(3, '0'), catalogId: created.id, changedAt: '2026-12-05T03:00:00.000Z', oldPrice: '1', newPrice: '2', actor: { type: 'user', id: 'admin', username: 'Author' + String(index).padStart(3, '0') }, unitValue: 'snapshot-unit' }));
  fs.writeFileSync(path.join(directory, 'material-price-history.json'), JSON.stringify(records), { mode: 0o600 });
  const run = prices.createPriceRun({ slotKey: '2026-12-05T06', startedAt: '2026-12-05T03:00:00.000Z', mode: 'apply' });
  prices.recordPriceCheck({ runId: run.id, catalogId: created.id, checkedAt: '2026-12-05T03:45:00.000Z', status: 'error', reason: 'latest-source-error', offers: [] });
  let html = await (await get('/' + created.id + '/history')).text();
  assert.ok(html.includes('Author050'));
  assert.ok(!html.includes('Author000'));
  assert.ok(html.includes('Ошибка проверки'));
  assert.ok(html.includes('latest-source-error'));
  const next = html.match(/href="(\/admin\/estimate-catalog\/[^"]+\/history\?before=[^"]+)"/u)?.[1];
  assert.ok(next, 'older history is reachable');
  html = await (await get(next.replace('/admin/estimate-catalog', ''))).text();
  assert.ok(html.includes('Author000'));
  assert.ok(!html.includes('Author050'));
  assert.ok(html.includes('latest-source-error'), 'the latest robot check stays current on older history pages');
  html = await (await get('/' + created.id + '/history?before=' + encodeURIComponent('<script>cursor()</script>'))).text();
  assert.ok(html.includes('Записей об изменении цены пока нет.'));
  assert.ok(html.includes('latest-source-error'));
  assert.ok(!html.includes('<script>cursor()</script>'));
});
