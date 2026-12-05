const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const ejs = require('ejs');
const ExcelJS = require('exceljs');
const { createFileEstimateCatalogStore } = require('../src/data/estimateCatalogStore');
const { createFileEstimatesStore } = require('../src/data/estimatesStore');
const { createFileMaterialPriceHistoryStore } = require('../src/data/materialPriceHistory');
const { createEstimateCatalogRouter } = require('../src/routes/estimateCatalogAdmin');

for (const role of ['admin', 'superadmin']) {
test(`${role} manages unit-linked works/materials, while imports and stale edits preserve existing data`, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-catalog-admin-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-catalog-admin-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const catalog = createFileEstimateCatalogStore(directory);
  const units = createFileEstimatesStore(directory);
  const history = createFileMaterialPriceHistoryStore(directory);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { const role = req.get('x-test-role'); req.session = { isAdmin: Boolean(role), adminRole: role }; next(); });
  app.use('/admin/estimate-catalog', createEstimateCatalogRouter({ catalogStore: catalog, unitsStore: units, historyStore: history, actorResolver: async () => ({ type: 'user', id: 'catalog-test-user', username: 'catalog-' + role, role }) }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = origin + '/admin/estimate-catalog';
  const headers = { 'x-test-role': role };
  const submit = (url, values) => fetch(url, { method: 'POST', headers, body: new URLSearchParams(values), redirect: 'manual' });
  for (const [pathname, method] of [['', 'GET'], ['/new', 'GET'], ['/missing/edit', 'GET'], ['', 'POST'], ['/missing', 'POST'], ['/import', 'POST']]) {
    const response = await fetch(base + pathname, { method, redirect: 'manual' });
    assert.equal(response.status, 302, `${method} ${pathname || '/'} requires authentication`);
    assert.equal(response.headers.get('location'), '/admin/login');
  }
  assert.equal(catalog.getCatalogEntries().length, 0);
  const values = { type: 'work', title: 'Монтаж <фасада>', unitId: '5', price: '12,3456', category: 'Стены', description: '<script>example</script>' };
  assert.equal((await fetch(base, { headers })).status, 200);
  const newResponse = await fetch(base + '/new', { headers });
  assert.equal(newResponse.status, 200);
  let html = await newResponse.text();
  assert.ok(html.includes('href="/admin/estimate-catalog"'));
  assert.ok(html.includes('href="/admin/calculator/directory#estimate-units"'));
  assert.equal(html.includes('href="/admin/estimates"'), role === 'superadmin');
  assert.equal((await submit(base, values)).status, 303);
  const created = catalog.getCatalogEntries()[0];
  assert.equal(created.price, '12.3456');
  assert.equal(created.unitId, '5');
  assert.equal(created.unit, undefined, 'the record stores an actual unit reference');
  html = await (await fetch(base, { headers })).text();
  assert.ok(html.includes('Монтаж &lt;фасада&gt;'));
  assert.equal((await fetch(base + '/' + created.id + '/edit', { headers })).status, 200);
  for (const type of ['work', 'material']) assert.equal((await submit(base, { ...values, type, unitId: 'missing' })).status, 422);
  assert.equal(catalog.getCatalogEntries().length, 1);
  assert.equal((await submit(base + '/' + created.id, { ...values, revision: 99 })).status, 409);
  assert.equal(catalog.getCatalogEntries()[0].revision, 1);
  assert.equal((await submit(base + '/' + created.id, { ...values, revision: 1, archived: '1' })).status, 303);
  html = await (await fetch(base, { headers })).text();
  assert.ok(!html.includes('Монтаж &lt;фасада&gt;'));
  units.saveEstimateUnit('5', { label: 'Площадь фасада', value: 'м²-фасад' });
  html = await (await fetch(base + '?archived=1', { headers })).text();
  assert.ok(html.includes('Монтаж &lt;фасада&gt;'));
  assert.ok(html.includes('м²-фасад'), 'unit edits are visible without rewriting the catalog item');
  assert.equal(catalog.getCatalogEntries()[0].unitId, '5');

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Смета');
  const section = (name) => { const row = sheet.addRow([name]); sheet.mergeCells(row.number, 1, row.number, 6); };
  section('Расчёт'); sheet.addRow(['Шаблон', 'Пример']);
  sheet.addRow(['№', 'Наименование', 'Ед. изм.', 'Цена за ед.', 'Количество', 'Сумма']);
  section('Этап · Поставка'); section('Материалы');
  sheet.addRow([1, 'Балка', 'шт.', 12.3456, 2, 24.6912]);
  section('Работы'); sheet.addRow([1, 'Доставка', 'рейс', 2500, 1, 2500]);
  const buffer = await workbook.xlsx.writeBuffer();
  const upload = (bytes, filename) => { const form = new FormData(); form.set('workbook', new Blob([bytes]), filename); form.set('actor[username]', 'forged-import-user'); return fetch(base + '/import', { method: 'POST', headers, body: form, redirect: 'manual' }); };
  let response = await upload(buffer, 'Пример.xlsx');
  assert.equal(response.status, 303);
  assert.ok(response.headers.get('location').includes('created=2'));
  assert.equal(catalog.getCatalogEntries().length, 3);
  response = await upload(buffer, 'Переименованный.xlsx');
  assert.equal(response.status, 303);
  assert.ok(response.headers.get('location').includes('created=0'));
  assert.equal(catalog.getCatalogEntries().length, 3);
  assert.equal(catalog.getCatalogEntries().find((entry) => entry.title === 'Балка').price, '12.3456');
  const importedChanges = history.getPriceHistory(catalog.getCatalogEntries().find((entry) => entry.title === 'Балка').id);
  assert.ok(importedChanges.some((entry) => entry.actor.username === 'catalog-' + role), 'XLSX history uses the server-resolved actor');
  assert.ok(!importedChanges.some((entry) => entry.actor.username === 'forged-import-user'));
  assert.equal(units.getEstimateUnits().filter((unit) => unit.value === 'рейс').length, 1);
  const before = JSON.stringify(catalog.getCatalogEntries());
  assert.equal((await upload(Buffer.from('not a workbook'), 'Ошибка.xlsx')).status, 422);
  assert.equal((await upload(buffer, 'Старый.xls')).status, 422);
  assert.equal(JSON.stringify(catalog.getCatalogEntries()), before);
  html = await (await fetch(base + '?type=work&q=' + encodeURIComponent('дОСтАВКА'), { headers })).text();
  assert.ok(html.includes('Доставка'));
  assert.ok(!html.includes('>Балка<'));
});
}

test('ordinary admin can see the shared units editor and calculator directory', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'admin', 'calculator-directory.ejs'), {
    isSuperadmin: false, newRequestsCount: 0, icons: {}, content: { calculator: { blocks: [] } },
    saved: false, error: null, estimateUnits: [{ id: 'area', label: 'Площадь', value: 'м²' }],
  });
  assert.ok(html.includes('id="estimate-units"'));
  assert.ok(html.includes('action="/admin/estimates/units/area"'));
  assert.ok(html.includes('action="/admin/estimates/units"'));
  assert.ok(html.includes('href="/admin/estimate-catalog"'));
  assert.ok(html.includes('href="/admin/calculator/directory#estimate-units"'));
  assert.ok(html.includes('Блоки калькулятора'));
  assert.ok(!html.includes('href="/admin/estimates"'));
});
