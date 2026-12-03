const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const content = require('../src/data/content.json');
const contentStore = require('../src/data/store');
const { matchProjects, projectArea } = require('../src/utils/projectMatcher');

const houses = [
  { id: 901, title: 'Каркас без площади', area: '', parameters: { 3: ['12'] } },
  { id: 902, title: 'Больший известный', area: '150 м²', parameters: { 3: ['11'] } },
  { id: 903, title: 'Меньший известный', area: '100 м²', parameters: { 3: ['12'] } },
  { id: 904, title: 'Второй каркас без площади', area: null, parameters: { 3: ['12'] } },
];
const matchIds = (filters, candidates = houses) => matchProjects(candidates, content.calculator, filters).map((house) => house.id);

test('unknown areas remain eligible across the full configured range and still respect selected materials', () => {
  assert.equal(projectArea(''), null);
  assert.equal(projectArea('Площадь уточняется'), null);
  assert.deepEqual(matchIds({}), [901, 902, 903, 904]);
  assert.deepEqual(matchIds({ areaMin: content.calculator.area.min, areaMax: content.calculator.area.max }), [901, 902, 903, 904]);
  assert.deepEqual(matchIds({ selection: { 3: ['12'] } }), [901, 903, 904]);
  assert.deepEqual(matchIds({ selection: { 3: ['11'] } }), [902]);
  const outsideLimits = { id: 905, area: `${content.calculator.area.max + 1} м²`, parameters: { 3: ['12'] } };
  assert.deepEqual(matchIds({}, [...houses, outsideLimits]), [901, 902, 903, 904]);
});

test('narrowing either area bound excludes unknown areas without guessing a numeric size', () => {
  assert.deepEqual(matchIds({ areaMin: content.calculator.area.min + 1 }), [902, 903]);
  assert.deepEqual(matchIds({ areaMax: content.calculator.area.max - 1 }), [902, 903]);
  assert.deepEqual(matchIds({ areaMin: 90, areaMax: 160, selection: { 3: ['12'] } }), [903]);
});

test('public picker keeps unknown areas last in both sorts and labels missing areas consistently', async (t) => {
  const state = structuredClone(content);
  state.houses = houses.map((house) => ({
    ...structuredClone(content.houses[0]), ...structuredClone(house), price: '', specs: [], description: '', fullDescription: '',
  }));
  t.mock.method(contentStore, 'getContent', () => structuredClone(state));
  const routerPath = require.resolve('../src/routes/public');
  delete require.cache[routerPath];
  t.after(() => { delete require.cache[routerPath]; });
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use('/', require(routerPath));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const htmlFor = async (pathname) => {
    const response = await fetch(origin + pathname);
    const html = await response.text();
    assert.equal(response.status, 200, html);
    return html;
  };
  const resultIds = (html) => [...html.matchAll(/data-project-id="(\d+)"/g)].map(([, id]) => Number(id));
  const picker = await htmlFor('/calculator');
  assert.match(picker, /data-match-count="4"/);
  assert.equal((picker.match(/class="calc-project__area">Площадь уточняется<\/span>/g) || []).length, 2);
  assert.deepEqual(resultIds(await htmlFor('/calculator/matches?block-3=12')), [901, 903, 904]);
  assert.deepEqual(resultIds(await htmlFor('/calculator/matches?block-3=12&areaMin=90&areaMax=160')), [903]);
  for (const [sort, expected] of [['area-asc', [903, 902, 901, 904]], ['area-desc', [902, 903, 901, 904]]]) {
    assert.deepEqual(resultIds(await htmlFor('/calculator/matches?sort=' + sort)), expected);
    const catalog = await htmlFor('/projects?sort=' + sort);
    const cardIds = [...catalog.matchAll(/<article class="house-card">([\s\S]*?)<\/article>/g)]
      .map(([, card]) => Number(card.match(/href="\/houses\/(\d+)"/)[1]));
    assert.deepEqual(cardIds, expected);
    assert.equal((catalog.match(/<span>Площадь уточняется<\/span>/g) || []).length, 2);
  }
  const detail = await htmlFor('/houses/901');
  assert.match(detail, /<span class="house-detail-area">Площадь уточняется<\/span>/);
});
