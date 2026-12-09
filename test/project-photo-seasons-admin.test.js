const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');

test('project image seasons are optional, CSRF protected and editable by admins for existing photos only', async t => {
  const contentStore = require('../src/data/store');
  const leads = require('../src/data/leadsStore');
  const estimates = require('../src/data/estimatesStore');
  const stateSeed = structuredClone(require('../src/data/content.json'));
  const cover = '/images/test-season-cover.webp', summer = '/images/test-season-summer.webp', winter = '/images/test-season-winter.webp';
  let state = { ...stateSeed, houses: [{ ...stateSeed.houses[0], id: 901, title: 'Сезонный проект', image: cover, gallery: [summer, winter, cover],
    photoSeasons: { [cover]: 'winter', [summer]: 'summer', [winter]: 'winter' } }] };
  let saves = 0;
  t.mock.method(contentStore, 'getContent', async () => structuredClone(state));
  t.mock.method(contentStore, 'saveContent', async value => { state = structuredClone(value); saves++; });
  t.mock.method(leads, 'getLeads', async () => []);
  t.mock.method(estimates, 'getEstimateRuns', async () => []);
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs'); app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true })); app.use(express.json());
  const sessions = Object.fromEntries(['admin', 'superadmin', 'manager'].map(role => [role, { isAdmin: true, adminRole: role }]));
  app.use((req, res, next) => { req.session = sessions[req.get('x-test-role')] || {}; next(); });
  const routerFile = require.resolve('../src/routes/admin'); delete require.cache[routerFile];
  app.use('/admin', require(routerFile));
  app.use((error, req, res, next) => res.status(500).send(error.message));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const uploadFiles = [];
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    delete require.cache[routerFile];
    const uploads = path.resolve(__dirname, '..', 'public', 'uploads') + path.sep;
    for (const url of uploadFiles) {
      assert.match(url, /^\/uploads\/\d+-[a-f0-9]{12}\.png$/u);
      const target = path.resolve(__dirname, '..', 'public', '.' + url);
      assert.ok(target.startsWith(uploads));
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (route, init = {}) => fetch(origin + route, { redirect: 'manual', ...init });
  const post = (body, role = 'admin', headers = {}) => request('/admin/house/901/photo-seasons', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-role': role, Origin: origin, ...headers }, body: JSON.stringify(body),
  });
  const fields = (role = 'admin') => ({ csrfToken: sessions[role].housePhotoCsrfToken, photoCount: '3',
    photoUrl0: cover, photoSeason0: 'summer', photoUrl1: summer, photoSeason1: '', photoUrl2: winter, photoSeason2: 'winter' });
  const upload = (route, field, values = {}) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(values)) body.set(key, value);
    body.set(field, new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'season.png');
    return request(route, { method: 'POST', headers: { 'x-test-role': 'admin' }, body });
  };

  for (const role of ['admin', 'superadmin']) {
    const response = await request('/admin/houses', { headers: { 'x-test-role': role } });
    assert.equal(response.status, 200); const html = await response.text();
    assert.match(html, /Сезон изображения/); assert.match(html, /Весна \/ лето/); assert.match(html, /Осень \/ зима/); assert.match(html, /Не указан/);
    assert.equal((html.match(/name="photoSeason\d+"/gu) || []).length, 3, 'One field per physical image, including a duplicate cover URL only once');
    assert.match(sessions[role].housePhotoCsrfToken, /^[\w-]{43}$/u);
    let depth = 0;
    for (const match of html.matchAll(/<\/?form\b[^>]*>/giu)) {
      depth += match[0].startsWith('</') ? -1 : 1;
      assert.ok(depth >= 0 && depth <= 1, 'Photo season controls must not create nested forms');
    }
    assert.equal(depth, 0);
    const saved = await post(fields(role), role); assert.equal(saved.status, 302);
    assert.equal(saved.headers.get('location'), '/admin/houses?saved=1&open=901');
    assert.deepEqual(state.houses[0].photoSeasons, { [cover]: 'summer', [winter]: 'winter' });
    assert.deepEqual(state.houses[0].gallery, [summer, winter, cover], 'Legacy gallery remains an array of URLs');
  }
  const before = structuredClone(state), priorSaves = saves;
  for (const [body, status] of [
    [{ ...fields(), csrfToken: undefined }, 403], [{ ...fields(), csrfToken: 'invalid' }, 403],
    [{ ...fields(), photoSeason0: false }, 422], [{ ...fields(), photoSeason0: 'autumn' }, 422],
    [{ ...fields(), photoSeason0: ['summer', 'winter'] }, 422], [{ ...fields(), photoUrl0: 'https://other.example/photo.jpg' }, 422],
    [{ ...fields(), photoUrl1: cover }, 422], [{ ...fields(), photoCount: '2' }, 409], [{ ...fields(), photoCount: 3 }, 409],
  ]) assert.equal((await post(body)).status, status, JSON.stringify(body));
  assert.equal((await post(fields(), 'admin', { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post(fields(), 'manager')).status, 403);
  assert.equal((await post(fields(), 'visitor')).status, 302);
  assert.deepEqual(state, before); assert.equal(saves, priorSaves, 'Invalid requests never write content');

  const unmarked = { ...fields(), photoSeason0: '', photoSeason1: '', photoSeason2: '' };
  assert.equal((await post(unmarked)).status, 302); assert.equal(state.houses[0].photoSeasons, undefined);
  state.houses[0].photoSeasons = { [cover]: 'summer', [summer]: 'summer', [winter]: 'winter', '/images/orphan.webp': 'winter' };
  const textSaved = await request('/admin/house/901', { method: 'POST', headers: { 'x-test-role': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Сезонный проект исправлен' }) });
  assert.equal(textSaved.status, 302);
  assert.deepEqual(state.houses[0].photoSeasons, { [cover]: 'summer', [summer]: 'summer', [winter]: 'winter' });

  const added = await upload('/admin/house/901/gallery', 'images'); assert.equal(added.status, 302);
  const newGallery = state.houses[0].gallery.at(-1); uploadFiles.push(newGallery);
  assert.equal(state.houses[0].photoSeasons[newGallery], undefined, 'New photos stay unmarked');
  assert.equal(state.houses[0].photoSeasons[summer], 'summer');
  assert.equal((await request('/admin/house/901/gallery/0/delete', { method: 'POST', headers: { 'x-test-role': 'admin' } })).status, 302);
  assert.equal(state.houses[0].photoSeasons[summer], undefined); assert.equal(state.houses[0].photoSeasons[winter], 'winter');
  assert.equal((await request('/admin/house/901/gallery/1/delete', { method: 'POST', headers: { 'x-test-role': 'admin' } })).status, 302);
  assert.equal(state.houses[0].photoSeasons[cover], 'summer', 'Removing a repeated gallery photo retains metadata while the cover still uses it');
  const replaced = await upload('/admin/house/901', 'image', { title: 'Новая обложка' }); assert.equal(replaced.status, 302);
  const newCover = state.houses[0].image; uploadFiles.push(newCover);
  assert.equal(state.houses[0].photoSeasons[cover], undefined); assert.equal(state.houses[0].photoSeasons[newCover], undefined);
  assert.equal(state.houses[0].photoSeasons[winter], 'winter');
  const created = await request('/admin/house', { method: 'POST', headers: { 'x-test-role': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Новый проект' }) });
  assert.equal(created.status, 302); assert.equal(state.houses.at(-1).photoSeasons, undefined);
});
