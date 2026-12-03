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

const catalogEntries = [
  { id: 'material-concrete', type: 'material', title: 'Бетон', unitId: '6', price: '12.3456', category: 'Фундамент' },
  { id: 'material-empty', type: 'material', title: 'Материал без цены', unitId: '1', price: '', category: 'Фундамент' },
  { id: 'work-install', type: 'work', title: 'Монтаж', unitId: '12', price: '100.1234', category: 'Фундамент' },
];

function templateFixture() {
  return {
    isTemplate: true, title: 'Шаблон со справочными ценами', stages: [{
      stageId: '2', title: 'Фундамент', groups: [
        { type: 'material', items: [
          { catalogId: 'material-concrete', unitId: '6', title: 'Бетон', unit: 'м³', baseCells: ['price', 'quantity'], formulas: { amount: '=D4*E4' } },
          { catalogId: 'material-empty', unitId: '1', title: 'Материал без цены', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {} },
        ] },
        { type: 'work', items: [
          { catalogId: 'work-install', unitId: '12', title: 'Монтаж', unit: 'ч', baseCells: ['quantity'], formulas: { price: '=17.5', amount: '=D8*E8' } },
        ] },
      ],
    }],
  };
}

async function fixture(t, template = templateFixture(), entries = catalogEntries) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-run-prices-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-run-prices-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const store = estimatesStore.createFileEstimatesStore(directory);
  for (const [name, method] of Object.entries(store)) t.mock.method(estimatesStore, name, method);
  const catalog = structuredClone(entries);
  t.mock.method(catalogStore, 'getCatalogEntries', () => structuredClone(catalog));
  t.mock.method(contentStore, 'getContent', () => ({ stages: [{ id: 2, title: 'Фундамент', photos: [] }] }));
  t.mock.method(leadsStore, 'getLeads', () => []);
  const result = store.saveEstimate(undefined, undefined, structuredClone(template));
  const published = store.getEstimates().find((entry) => entry.id === result.id);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.json());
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
  const base = `http://127.0.0.1:${server.address().port}/admin/estimate-runs`;
  const headers = { 'x-test-role': 'admin', 'Content-Type': 'application/json' };
  const submit = (url, values) => fetch(url, { method: 'POST', headers, body: JSON.stringify(values), redirect: 'manual' });
  const editor = async (url) => {
    const response = await fetch(url, { headers });
    const html = await response.text();
    assert.equal(response.status, 200, html);
    const escaped = html.match(/<textarea\b[^>]*data-estimate-run-data[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
    assert.ok(escaped, 'Rendered run editor must include its initial state');
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#34': '"', '#39': "'" };
    return { html, data: JSON.parse(escaped.replace(/&(amp|lt|gt|quot|apos|#34|#39);/g, (_, key) => entities[key])) };
  };
  return { store, catalog, published, base, headers, submit, editor };
}

async function expectStatus(response, expected) {
  const body = await response.text();
  assert.equal(response.status, expected, body);
  return body ? JSON.parse(body) : undefined;
}

test('opening a new run prefills editable exact catalog prices while preserving formula prices, then saves and exports their final rounded amounts', async (t) => {
  const { store, published, base, headers, submit, editor } = await fixture(t);
  const { html, data } = await editor(base + '/new?template=' + published.id);
  assert.equal(data.entries[4].price, '12.3456');
  assert.equal(data.entries[5]?.price, undefined);
  assert.equal(data.entries[8]?.price, undefined);
  assert.deepEqual(data.template.stages[0].groups[0].items[0].baseCells, ['price', 'quantity']);
  assert.equal(data.template.stages[0].groups[0].items[0].formulas.price, undefined);
  assert.equal(data.template.stages[0].groups[1].items[0].formulas.price, '=17.5');
  assert.match(html, /data-run-entry="price"[\s\S]*?data-run-address="D4"[\s\S]*?value="12\.3456"/);
  assert.deepEqual(store.getEstimates(), [published]);
  assert.deepEqual(store.getEstimateRuns(), []);
  const entries = structuredClone(data.entries);
  entries[4].quantity = '2,5';
  entries[8] = { quantity: '2' };
  await expectStatus(await submit(base, {
    title: 'Расчёт со справочными ценами', templateId: published.id, templateRevision: published.revision, entries,
  }), 201);
  const saved = store.getEstimateRuns()[0];
  assert.equal(saved.entries[4].price, '12.3456');
  assert.equal(saved.totalCents, '6586');
  assert.deepEqual(saved.template, published);
  const reopened = await editor(base + '/' + saved.id);
  assert.equal(reopened.data.entries[4].price, '12.3456');
  assert.equal(reopened.data.template.stages[0].groups[1].items[0].formulas.price, '=17.5');
  const exported = await fetch(base + '/' + saved.id + '/export.xlsx', { headers });
  assert.equal(exported.status, 200);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()));
  const sheet = workbook.getWorksheet('Смета');
  assert.deepEqual(['D6', 'E6', 'F6'].map((address) => sheet.getCell(address).value), [12.3456, 2.5, 30.86]);
  assert.deepEqual(['D10', 'E10', 'F10'].map((address) => sheet.getCell(address).value), [17.5, 2, 35]);
  assert.equal(sheet.lastRow.getCell(6).value, 65.86);
  assert.deepEqual(store.getEstimates(), [published]);
});

test('opening existing runs fills only blank base prices without writing, and manual zero or decimal overrides survive later catalog price changes', async (t) => {
  const { store, catalog, published, base, submit, editor } = await fixture(t);
  const result = store.saveEstimateRun(undefined, undefined, {
    title: 'Существующий расчёт', template: structuredClone(published), entries: { 4: { quantity: '2.5' }, 8: { quantity: '2' } }, totalCents: '3500',
  });
  const original = store.getEstimateRuns()[0];
  const opening = await editor(base + '/' + result.id);
  assert.equal(opening.data.entries[4].price, '12.3456');
  assert.equal(opening.data.template.stages[0].groups[1].items[0].formulas.price, '=17.5');
  assert.deepEqual(store.getEstimateRuns(), [original]);
  await expectStatus(await submit(base + '/' + result.id, {
    title: original.title, revision: original.revision, entries: { 4: { price: '0', quantity: '2.5' }, 8: { quantity: '2' } },
  }), 200);
  let saved = store.getEstimateRuns()[0];
  assert.equal(saved.totalCents, '3500');
  catalog.find((entry) => entry.id === 'material-concrete').price = '99.9999';
  assert.equal((await editor(base + '/' + result.id)).data.entries[4].price, '0');
  assert.deepEqual(store.getEstimateRuns(), [saved]);
  await expectStatus(await submit(base + '/' + result.id, {
    title: saved.title, revision: saved.revision, entries: { 4: { price: '5.4321', quantity: '2.5' }, 8: { quantity: '2' } },
  }), 200);
  saved = store.getEstimateRuns()[0];
  assert.equal(saved.totalCents, '4858');
  catalog.find((entry) => entry.id === 'material-concrete').price = '123.456789';
  assert.equal((await editor(base + '/' + result.id)).data.entries[4].price, '5.4321');
  assert.deepEqual(store.getEstimateRuns(), [saved]);
  assert.deepEqual(store.getEstimates(), [published]);
});

test('price preparation prefers linked IDs and unique legacy identity/category matches, skipping wrong type, mismatched units and ambiguous rows', async (t) => {
  const template = templateFixture();
  template.stages[0].groups = [{ type: 'material', items: [
    { catalogId: 'material-concrete', unitId: '6', title: 'Старое название бетона', unit: 'м³', baseCells: ['price', 'quantity'], formulas: {} },
    { title: 'Крепёж', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {} },
    { title: 'Доска', unit: 'м³', baseCells: ['price', 'quantity'], formulas: {} },
    { catalogId: 'work-install', unitId: '12', title: 'Монтаж', unit: 'ч', baseCells: ['price', 'quantity'], formulas: {} },
    { catalogId: 'material-concrete', unitId: '9', title: 'Бетон', unit: 'л', baseCells: ['price', 'quantity'], formulas: {} },
    { title: 'Неоднозначная позиция', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {} },
    { catalogId: 'material-empty', unitId: '1', title: 'Материал без цены', unit: 'шт.', baseCells: ['price', 'quantity'], formulas: {} },
  ] }];
  const extra = [
    ...catalogEntries,
    { id: 'legacy-fastener', type: 'material', title: 'Крепёж', unitId: '1', price: '7.875', category: 'Фундамент' },
    { id: 'legacy-board-foundation', type: 'material', title: 'Доска', unitId: '6', price: '2.125', category: 'Фундамент' },
    { id: 'legacy-board-walls', type: 'material', title: 'Доска', unitId: '6', price: '3.125', category: 'Стены' },
    { id: 'ambiguous-1', type: 'material', title: 'Неоднозначная позиция', unitId: '1', price: '1', category: 'Фундамент' },
    { id: 'ambiguous-2', type: 'material', title: 'Неоднозначная позиция', unitId: '1', price: '2', category: 'Фундамент' },
  ];
  const { store, published, base, editor } = await fixture(t, template, extra);
  const { data } = await editor(base + '/new?template=' + published.id);
  assert.equal(data.entries[4].price, '12.3456');
  assert.equal(data.entries[5].price, '7.875');
  assert.equal(data.entries[6].price, '2.125');
  for (const row of [7, 8, 9, 10]) assert.equal(data.entries[row]?.price, undefined, `Row ${row} must stay blank`);
  assert.equal(data.template.stages[0].groups[0].items[0].title, 'Старое название бетона');
  assert.equal(data.template.stages[0].groups[0].items[1].catalogId, undefined);
  assert.deepEqual(store.getEstimates(), [published]);
  assert.deepEqual(store.getEstimateRuns(), []);
});
