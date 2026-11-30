const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');

test('the existing portfolio manages completed houses and remains the only public photo destination', async (t) => {
  let state = structuredClone(require('../src/data/content.json'));
  const originalProjects = structuredClone(state.houses);
  const store = require('../src/data/store');
  const leads = require('../src/data/leadsStore');
  t.mock.method(store, 'getContent', async () => structuredClone(state));
  t.mock.method(store, 'saveContent', async (value) => { state = structuredClone(value); });
  t.mock.method(leads, 'getLeads', async () => []);
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    req.session = { isAdmin: req.get('x-test-admin') === '1', adminRole: 'admin' };
    next();
  });
  app.use('/admin', require('../src/routes/admin'));
  app.use('/', require('../src/routes/public'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function submit(route, entries) {
    const body = new FormData();
    for (const [key, value] of entries) body.append(key, value);
    return fetch(origin + route, { method: 'POST', body, redirect: 'manual', headers: { 'x-test-admin': '1' } });
  }

  const denied = await fetch(origin + '/admin/portfolio', { redirect: 'manual' });
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), '/admin/login');
  const admin = await fetch(origin + '/admin/portfolio', { headers: { 'x-test-admin': '1' } });
  assert.equal(admin.status, 200);
  const adminHtml = await admin.text();
  assert.match(adminHtml, /Портфолио — построенные дома/);
  assert.match(adminHtml, /Параметры построенного дома/);
  assert.match(adminHtml, /name="area"/);
  assert.doesNotMatch(adminHtml, /href="\/admin\/built-houses"/);

  const created = await submit('/admin/portfolio', [
    ['title', 'Построенный дом для проверки'], ['area', '146 м²'], ['price', '6 800 000 ₽'],
    ['address', 'Истра'], ['description', 'Готовый дом с террасой'],
    ['specs', 'Спальни: 3\nГод постройки: 2026'], ['parametersPresent', '1'],
    ['parameters[1]', '1'], ['parameters[3]', '11'], ['parameters[7][]', '23'], ['parameters[7][]', '26'],
  ]);
  assert.equal(created.status, 302);
  const item = state.portfolio.at(-1);
  const id = item.id;
  assert.equal(created.headers.get('location'), `/admin/portfolio?saved=1&open=${id}`);
  assert.equal(item.area, '146 м²');
  assert.deepEqual(item.parameters[3], ['11']);
  assert.deepEqual(item.parameters[7], ['23', '26']);
  assert.deepEqual(item.specs, [{ label: 'Спальни', value: '3' }, { label: 'Год постройки', value: '2026' }]);
  assert.deepEqual(state.houses, originalProjects);

  const listing = await fetch(origin + '/portfolio');
  assert.equal(listing.status, 200);
  const listingHtml = await listing.text();
  assert.match(listingHtml, /href="\/portfolio" class="portfolio-menu__link" aria-current="page"/);
  assert.doesNotMatch(listingHtml, /href="\/portfolio\/photos"/);
  assert.doesNotMatch(listingHtml, /href="\/stages" class="main-nav__all/);
  assert.match(listingHtml, /Построенный дом для проверки/);
  const detail = await fetch(origin + `/portfolio/${id}`);
  const detailHtml = await detail.text();
  assert.equal(detail.status, 200);
  assert.match(detailHtml, /Характеристики дома/);
  assert.match(detailHtml, /Клеёный брус/);
  assert.match(detailHtml, /Год постройки/);
  const alias = await fetch(origin + '/portfolio/photos', { redirect: 'manual' });
  assert.equal(alias.status, 301);
  assert.equal(alias.headers.get('location'), '/portfolio');

  state.portfolio.at(-1).photos = ['/images/site/minimal.webp'];
  const updated = await submit(`/admin/portfolio/${id}`, [
    ['title', 'Обновлённый построенный дом'], ['area', '160 м²'], ['specs', 'Спальни: 4'],
    ['parametersPresent', '1'], ['parameters[3]', '8'], ['parameters[7][]', '26'],
  ]);
  assert.equal(updated.status, 302);
  assert.equal(state.portfolio.at(-1).area, '160 м²');
  assert.deepEqual(state.portfolio.at(-1).parameters[3], ['8']);
  assert.deepEqual(state.portfolio.at(-1).photos, ['/images/site/minimal.webp']);
  const beforeInvalid = structuredClone(state);
  const invalid = await submit(`/admin/portfolio/${id}`, [['title', '  '], ['area', '999 м²']]);
  assert.equal(invalid.status, 400);
  assert.deepEqual(state, beforeInvalid);

  const cleared = await submit(`/admin/portfolio/${id}`, [
    ['title', 'Обновлённый построенный дом'], ['area', ''], ['specs', ''], ['parametersPresent', '1'],
  ]);
  assert.equal(cleared.status, 302);
  assert.equal(state.portfolio.at(-1).area, '');
  assert.deepEqual(state.portfolio.at(-1).specs, []);
  assert.ok(Object.values(state.portfolio.at(-1).parameters).every((ids) => !ids.length));
  assert.deepEqual(state.portfolio.at(-1).photos, ['/images/site/minimal.webp']);
  assert.deepEqual(state.houses, originalProjects);
  assert.doesNotMatch(await (await fetch(origin + `/portfolio/${id}`)).text(), /Характеристики дома/);

  const removed = await submit(`/admin/portfolio/${id}/delete`, []);
  assert.equal(removed.status, 302);
  assert.ok(!state.portfolio.some((entry) => entry.id === id));
  assert.deepEqual(state.houses, originalProjects);
});
