const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const ExcelJS = require('exceljs');
const estimatesStore = require('../src/data/estimatesStore');
const catalogStore = require('../src/data/estimateCatalogStore');
const contentStore = require('../src/data/store');
const leadsStore = require('../src/data/leadsStore');

const catalog = [
  { id: 'material-concrete', type: 'material', title: 'Бетон', unitId: '6', price: '10' },
  { id: 'material-board', type: 'material', title: 'Доска', unitId: '1', price: '2.35' },
  { id: 'work-install', type: 'work', title: 'Монтаж', unitId: '12', price: '20.125' },
  { id: 'work-finish', type: 'work', title: 'Отделка', unitId: '5', price: '7.125' },
  { id: 'material-archived', type: 'material', title: 'Архивный материал', unitId: '1', price: '4', archived: true },
];

function item(catalogId, unitId, title, unit, baseCells, formulas) {
  return { catalogId, unitId, title, unit, baseCells, formulas };
}

function sourceTemplate() {
  return {
    isTemplate: true, title: 'Опубликованный шаблон', stages: [{
      stageId: '2', title: 'Фундамент', groups: [
        { type: 'material', items: [item('material-concrete', '6', 'Бетон', 'м³', ['quantity'], { price: '=10', amount: '=D4*E4' })] },
        { type: 'work', items: [item('work-install', '12', 'Монтаж', 'ч', ['quantity'], { price: '=5', amount: '=D7*E7' })] },
      ],
    }],
  };
}

async function fixture(t, template = sourceTemplate()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-run-editor-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-run-editor-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const store = estimatesStore.createFileEstimatesStore(directory);
  for (const [name, method] of Object.entries(store)) t.mock.method(estimatesStore, name, method);
  t.mock.method(contentStore, 'getContent', () => ({ stages: [{ id: 2, title: 'Фундамент', photos: [] }] }));
  t.mock.method(leadsStore, 'getLeads', () => []);
  t.mock.method(catalogStore, 'getCatalogEntries', () => structuredClone(catalog));
  const saved = store.saveEstimate(undefined, undefined, structuredClone(template));
  const published = store.getEstimates().find((entry) => entry.id === saved.id);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    const role = req.get('x-test-role');
    req.session = { isAdmin: Boolean(role), adminRole: role };
    next();
  });
  const routerPath = require.resolve('../src/routes/admin');
  delete require.cache[routerPath];
  app.use('/admin', require(routerPath));
  t.after(() => { delete require.cache[routerPath]; });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = origin + '/admin/estimate-runs';
  const headers = { 'x-test-role': 'admin', 'Content-Type': 'application/json' };
  const submit = (url, values, requestHeaders = headers) => fetch(url, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(values), redirect: 'manual',
  });
  return { store, published, origin, base, headers, submit };
}

async function expectStatus(response, expected) {
  const body = await response.text();
  assert.equal(response.status, expected, body);
  return body ? JSON.parse(body) : undefined;
}

test('ordinary admin edits run rows and formulas in its own snapshot, exports them, and keeps published templates unchanged', async (t) => {
  const { store, published, origin, base, headers, submit } = await fixture(t);
  const sheet = { stages: structuredClone(published.stages) };
  sheet.stages[0].groups[0].items.push(item('material-board', '1', 'Подменённое название', 'подмена', ['price', 'quantity'], { amount: '=D5*E5' }));
  sheet.stages[0].groups[1].items[0].formulas = { price: '=20.125', amount: '=D8*E8' };
  const draft = {
    title: 'Индивидуальный расчёт', templateId: published.id, templateRevision: published.revision, sheet,
    entries: { 4: { quantity: '2' }, 5: { price: '2,35', quantity: '3' }, 8: { quantity: '2' } },
  };
  assert.equal((await fetch(base + '/new?template=' + published.id, { headers })).status, 200);
  await expectStatus(await submit(base, draft), 201);
  let saved = store.getEstimateRuns()[0];
  assert.equal(saved.totalCents, '6730');
  assert.equal(saved.customRows, true);
  assert.deepEqual(store.getEstimates(), [published]);
  assert.equal(saved.template.id, published.id);
  assert.equal(saved.template.revision, published.revision);
  assert.deepEqual(saved.template.stages[0].groups[0].items[1], item('material-board', '1', 'Доска', 'шт.', ['price', 'quantity'], { amount: '=D5*E5' }));
  assert.deepEqual(saved.entries[5], { price: '2.35', quantity: '3' });
  const editorResponse = await fetch(base + '/' + saved.id, { headers });
  assert.equal(editorResponse.status, 200);
  assert.match(await editorResponse.text(), /Индивидуальный расчёт/);
  const exportResponse = await fetch(base + '/' + saved.id + '/export.xlsx', { headers });
  assert.equal(exportResponse.status, 200);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await exportResponse.arrayBuffer()));
  const exported = workbook.getWorksheet('Смета');
  assert.deepEqual(['B6', 'C6', 'D6', 'E6', 'F6'].map((address) => exported.getCell(address).value), ['Бетон', 'м³', 10, 2, 20]);
  assert.deepEqual(['B7', 'C7', 'D7', 'E7', 'F7'].map((address) => exported.getCell(address).value), ['Доска', 'шт.', 2.35, 3, 7.05]);
  assert.deepEqual(['B10', 'C10', 'D10', 'E10', 'F10'].map((address) => exported.getCell(address).value), ['Монтаж', 'ч', 20.125, 2, 40.25]);
  assert.equal(exported.lastRow.getCell(6).value, 67.3);

  const references = {
    referencePaymentSchedule: { contractLabel: '№ fixture', payments: [{ description: 'Особые условия оплаты' }] },
    referenceConstructionSchedule: { stages: [{ name: 'Этап из индивидуального графика', notes: 'Сохранить примечание' }] },
    referenceProfit: { stageLabels: { 4: 'Собственный заголовок' }, positions: { 4: { name: 'Собственная позиция', unit: 'шт.' } } },
  };
  store.saveEstimateRun(saved.id, saved.revision, { ...saved, ...references });
  saved = store.getEstimateRuns()[0];
  const updatedPublished = { ...published, title: 'Обновлённый общий шаблон', stages: [] };
  store.saveEstimate(published.id, published.revision, updatedPublished);
  const globalAfterUpdate = store.getEstimates();
  const revisedSheet = { stages: structuredClone(saved.template.stages) };
  revisedSheet.stages[0].groups[0].items.shift();
  revisedSheet.stages[0].groups[0].items[0].formulas.amount = '=D4*E4';
  revisedSheet.stages[0].groups[1].items[0] = item('work-finish', '5', 'Клиентское название игнорируется', 'неверная единица', [], {
    price: '=7.125', quantity: '=4', amount: '=D7*E7',
  });
  const edit = { title: saved.title, revision: saved.revision, sheet: revisedSheet, entries: { 4: { price: '3', quantity: '2' } } };
  await expectStatus(await submit(base + '/' + saved.id, edit), 200);
  const changed = store.getEstimateRuns()[0];
  assert.equal(changed.totalCents, '3450');
  assert.equal(changed.customRows, true);
  assert.equal(changed.revision, saved.revision + 1);
  assert.equal(changed.template.revision, published.revision);
  assert.deepEqual(changed.template.stages[0].groups.map((group) => group.items.map((row) => row.catalogId)), [['material-board'], ['work-finish']]);
  assert.equal(changed.template.stages[0].groups[1].items[0].title, 'Отделка');
  assert.equal(changed.template.stages[0].groups[1].items[0].unit, 'м²');
  assert.deepEqual(changed.template.stages[0].groups[1].items[0].formulas, { price: '=7.125', quantity: '=4', amount: '=D7*E7' });
  for (const [key, value] of Object.entries(references)) assert.deepEqual(changed[key], value);
  assert.deepEqual(store.getEstimates(), globalAfterUpdate);
  assert.equal((await fetch(base + '/' + saved.id, { headers })).status, 200);
  await expectStatus(await submit(base + '/' + saved.id, edit), 409);
  assert.deepEqual(store.getEstimateRuns(), [changed]);
  await expectStatus(await submit(base, { ...draft, title: 'Старая версия шаблона' }), 409);

  const beforeUnauthorized = JSON.stringify(store.getEstimateRuns());
  for (const url of [base, base + '/' + changed.id]) {
    const guest = await submit(url, draft, { 'Content-Type': 'application/json' });
    assert.equal(guest.status, 302);
    assert.equal(guest.headers.get('location'), '/admin/login');
  }
  assert.equal((await fetch(base + '/' + changed.id + '/export.xlsx', { redirect: 'manual' })).status, 302);
  assert.equal((await submit(origin + '/admin/estimates/' + published.id, published)).status, 403);
  assert.equal(JSON.stringify(store.getEstimateRuns()), beforeUnauthorized);
  assert.deepEqual(store.getEstimates(), globalAfterUpdate);
});

test('run sheet rejects invalid structure, catalog types, references and formulas atomically while the old fixed-snapshot API remains valid', async (t) => {
  const { store, published, base, submit } = await fixture(t);
  const draft = {
    title: 'Проверка правок', templateId: published.id, templateRevision: published.revision,
    sheet: { stages: structuredClone(published.stages) }, entries: { 4: { quantity: '2' }, 7: { quantity: '3' } },
  };
  const invalidCases = [
    (value) => { value.sheet.stages[0].groups[0].items[0].catalogId = 'work-install'; },
    (value) => { value.sheet.stages[0].title = 'Произвольный этап'; },
    (value) => { value.sheet.stages.push(structuredClone(value.sheet.stages[0])); },
    (value) => { value.sheet.stages[0].groups.reverse(); },
    (value) => { value.sheet.stages[0].groups[0].items[0].formulas.price = '=F4'; },
    (value) => { value.sheet.stages[0].groups[0].items[0].formulas.price = '=D999'; },
    (value) => { value.sheet.stages[0].groups[0].items[0].formulas.price = '=1+'; },
    (value) => { value.entries[4].price = '100'; },
    (value) => { value.sheet.stages[0].groups[0].items[0].catalogId = 'material-archived'; },
  ];
  for (const mutate of invalidCases) {
    const invalid = structuredClone(draft);
    mutate(invalid);
    await expectStatus(await submit(base, invalid), 422);
    assert.deepEqual(store.getEstimateRuns(), []);
    assert.deepEqual(store.getEstimates(), [published]);
  }
  const fixed = { ...draft, title: 'Без редактирования строк' };
  delete fixed.sheet;
  await expectStatus(await submit(base, fixed), 201);
  const saved = store.getEstimateRuns()[0];
  assert.equal(saved.totalCents, '3500');
  assert.deepEqual(saved.template, published);
  assert.deepEqual(store.getEstimates(), [published]);
});

test('existing legacy and archived rows retain their one-row budgets when editing an individual run sheet', async (t) => {
  const template = sourceTemplate();
  template.stages[0].groups[0].items = [
    { title: 'Старая позиция', unit: 'стар.ед.', baseCells: ['quantity'], formulas: { price: '=3', amount: '=D4*E4' } },
    item('material-archived', '1', 'Архивный материал', 'шт.', ['quantity'], { price: '=4', amount: '=D5*E5' }),
  ];
  template.stages[0].groups[1].items = [];
  const { store, published, base, submit } = await fixture(t, template);
  const draft = {
    title: 'Сохранённые позиции', templateId: published.id, templateRevision: published.revision,
    sheet: { stages: structuredClone(published.stages) }, entries: { 4: { quantity: '1' }, 5: { quantity: '2' } },
  };
  await expectStatus(await submit(base, draft), 201);
  const saved = store.getEstimateRuns()[0];
  assert.equal(saved.totalCents, '1100');
  assert.equal(saved.template.stages[0].groups[0].items[0].title, 'Старая позиция');
  assert.equal(saved.template.stages[0].groups[0].items[0].unit, 'стар.ед.');
  for (const index of [0, 1]) {
    const sheet = { stages: structuredClone(saved.template.stages) };
    sheet.stages[0].groups[0].items.push(structuredClone(sheet.stages[0].groups[0].items[index]));
    await expectStatus(await submit(base + '/' + saved.id, { title: saved.title, revision: saved.revision, sheet, entries: saved.entries }), 422);
    assert.deepEqual(store.getEstimateRuns(), [saved]);
  }
  await expectStatus(await submit(base + '/' + saved.id, {
    title: saved.title, revision: saved.revision, sheet: { stages: saved.template.stages }, entries: saved.entries,
  }), 200);
  assert.deepEqual(store.getEstimates(), [published]);
});
