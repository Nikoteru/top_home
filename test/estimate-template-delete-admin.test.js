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

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-template-delete-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-template-delete-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const store = estimatesStore.createFileEstimatesStore(directory);
  for (const [name, method] of Object.entries(store)) t.mock.method(estimatesStore, name, method);
  assert.equal(typeof store.deleteEstimate, 'function', 'The fixture must isolate the real template-delete method');
  const catalog = [{ id: 'concrete', type: 'material', title: 'Бетон', unitId: '6', price: '12.3456' }];
  t.mock.method(catalogStore, 'getCatalogEntries', () => structuredClone(catalog));
  t.mock.method(leadsStore, 'getLeads', () => []);
  const template = {
    isTemplate: true, title: 'Удаляемый шаблон', stages: [{
      stageId: '2', title: 'Фундамент', groups: [
        { type: 'material', items: [{ catalogId: 'concrete', unitId: '6', title: 'Бетон', unit: 'м³', baseCells: ['quantity'], formulas: { price: '=12.3456', amount: '=D4*E4' } }] },
        { type: 'work', items: [] },
      ],
    }],
  };
  const targetId = store.saveEstimate(undefined, undefined, template).id;
  store.saveEstimate(undefined, undefined, { ...structuredClone(template), title: 'Другой шаблон' });
  const target = store.getEstimates().find((entry) => entry.id === targetId);
  const unrelated = store.getEstimates().find((entry) => entry.id !== targetId);
  store.saveEstimateRun(undefined, undefined, {
    title: 'Сохранённая клиентская смета', template: structuredClone(target), entries: { 4: { quantity: '2.5' } }, totalCents: '3086',
  });
  const run = store.getEstimateRuns()[0];
  store.saveMaterial(undefined, { title: 'Прежний справочный материал', unit: 'шт.', price: '1' });
  store.saveEstimateUnit(undefined, { label: 'Мешок', value: 'меш.' });
  const archive = [{ id: 'old-archive', title: 'Архивная смета', stages: [] }];
  fs.writeFileSync(path.join(directory, 'estimate-archive.json'), JSON.stringify(archive));
  const content = { stages: [{ id: 2, title: 'Фундамент', photos: [] }], projects: [{ id: 'project', estimateRunId: run.id }] };
  t.mock.method(contentStore, 'getContent', () => structuredClone(content));
  t.mock.method(contentStore, 'saveContent', () => { throw new Error('Deleting a template must not rewrite project links'); });
  const preserved = { units: store.getEstimateUnits(), materials: store.getMaterials(), archive, content: structuredClone(content), catalog: structuredClone(catalog) };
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
  const headers = { 'x-test-role': 'superadmin', 'Content-Type': 'application/json' };
  const regular = { 'x-test-role': 'admin', 'Content-Type': 'application/json' };
  const submit = (pathname, values, requestHeaders = headers) => fetch(origin + pathname, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(values), redirect: 'manual',
  });
  const unchangedOtherCollections = () => {
    assert.deepEqual(store.getEstimates().find((entry) => entry.id === unrelated.id), unrelated);
    assert.deepEqual(store.getEstimateUnits(), preserved.units);
    assert.deepEqual(store.getMaterials(), preserved.materials);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'estimate-archive.json'), 'utf8')), preserved.archive);
    assert.deepEqual(content, preserved.content);
    assert.deepEqual(catalog, preserved.catalog);
  };
  return { origin, store, target, unrelated, run, headers, regular, submit, unchangedOtherCollections };
}

test('only an authenticated superadmin can delete the current template revision, preserving saved runs and unrelated records', async (t) => {
  const { origin, store, target, unrelated, run, headers, regular, submit, unchangedOtherCollections } = await fixture(t);
  const templatePath = '/admin/estimates/' + target.id;
  const deletePath = templatePath + '/delete';
  const originalTemplates = store.getEstimates();
  const guest = await submit(deletePath, { revision: target.revision }, { 'Content-Type': 'application/json' });
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get('location'), '/admin/login');
  assert.equal((await submit(deletePath, { revision: target.revision }, regular)).status, 403);
  assert.equal((await fetch(origin + deletePath, { headers, redirect: 'manual' })).status, 404);
  assert.deepEqual(store.getEstimates(), originalTemplates);
  for (const revision of [undefined, null, '', '0', 0, -1, 1.5, '1.5', '1x', false, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    const response = await submit(deletePath, { revision });
    const html = await response.text();
    assert.equal(response.status, 422, html);
    assert.match(response.headers.get('content-type'), /text\/html/u);
    assert.match(html, /alert-error/u);
    assert.ok(html.includes(target.title));
    assert.deepEqual(store.getEstimates(), originalTemplates);
    assert.deepEqual(store.getEstimateRuns(), [run]);
    unchangedOtherCollections();
  }
  const editResponse = await submit(templatePath, { ...target, title: 'Изменённый в другой вкладке шаблон' });
  assert.equal(editResponse.status, 200, await editResponse.text());
  const latest = store.getEstimates().find((entry) => entry.id === target.id);
  assert.equal(latest.revision, target.revision + 1);
  const stale = await submit(deletePath, { revision: target.revision });
  const staleHtml = await stale.text();
  assert.equal(stale.status, 409, staleHtml);
  assert.match(staleHtml, /alert-error/u);
  assert.ok(staleHtml.includes(latest.title));
  assert.deepEqual(store.getEstimates().find((entry) => entry.id === target.id), latest);
  const deleted = await fetch(origin + deletePath, {
    method: 'POST', headers: { 'x-test-role': 'superadmin' }, body: new URLSearchParams({ revision: String(latest.revision) }), redirect: 'manual',
  });
  assert.equal(deleted.status, 303);
  assert.equal(deleted.headers.get('location'), '/admin/estimates?deleted=1');
  assert.deepEqual(store.getEstimates(), [unrelated]);
  assert.deepEqual(store.getEstimateRuns(), [run]);
  unchangedOtherCollections();
  const list = await fetch(origin + deleted.headers.get('location'), { headers });
  const listHtml = await list.text();
  assert.equal(list.status, 200);
  assert.match(listHtml, /alert-success/u);
  assert.ok(!listHtml.includes(latest.title));
  assert.ok(listHtml.includes(unrelated.title));
  assert.equal((await fetch(origin + templatePath, { headers })).status, 404);
  assert.equal((await fetch(origin + '/admin/estimate-runs/new?template=' + target.id, { headers: regular })).status, 404);
  assert.equal((await submit('/admin/estimate-runs', { title: 'Новый расчёт', templateId: target.id, templateRevision: target.revision, entries: run.entries }, regular)).status, 404);
  const missing = await submit(deletePath, { revision: latest.revision });
  const missingHtml = await missing.text();
  assert.equal(missing.status, 404, missingHtml);
  assert.match(missing.headers.get('content-type'), /text\/html/u);
  assert.ok(missingHtml.includes(unrelated.title));
  assert.deepEqual(store.getEstimates(), [unrelated]);

  const runPath = '/admin/estimate-runs/' + run.id;
  const runList = await (await fetch(origin + '/admin/estimate-runs', { headers: regular })).text();
  assert.ok(runList.includes(runPath));
  assert.equal((await fetch(origin + runPath, { headers: regular })).status, 200);
  let exported = await fetch(origin + runPath + '/export.xlsx', { headers: regular });
  assert.equal(exported.status, 200);
  let workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()));
  assert.equal(workbook.getWorksheet('Смета').getCell('D6').value, 12.3456);
  assert.equal(workbook.getWorksheet('Смета').lastRow.getCell(6).value, 30.86);
  const editRun = await submit(runPath, { title: 'Смета после удаления шаблона', revision: run.revision, entries: { 4: { quantity: '3' } } }, regular);
  assert.equal(editRun.status, 200, await editRun.text());
  const updatedRun = store.getEstimateRuns()[0];
  assert.equal(updatedRun.totalCents, '3704');
  assert.deepEqual(updatedRun.template, run.template);
  exported = await fetch(origin + runPath + '/export.xlsx', { headers: regular });
  assert.equal(exported.status, 200);
  workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()));
  assert.equal(workbook.getWorksheet('Смета').lastRow.getCell(6).value, 37.04);
  unchangedOtherCollections();
});

test('template deletion accepts a positive integer revision in a JSON body', async (t) => {
  const { store, target, unrelated, run, submit, unchangedOtherCollections } = await fixture(t);
  const response = await submit('/admin/estimates/' + target.id + '/delete', { revision: target.revision });
  assert.equal(response.status, 303, await response.text());
  assert.equal(response.headers.get('location'), '/admin/estimates?deleted=1');
  assert.deepEqual(store.getEstimates(), [unrelated]);
  assert.deepEqual(store.getEstimateRuns(), [run]);
  unchangedOtherCollections();
});
