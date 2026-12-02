const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { once } = require('node:events');
const { getProjectMaterials, findProjectMaterial, filterProjectsByMaterial, projectCatalogUrl } = require('../src/utils/projectMaterials');

function fixture() {
  const content = structuredClone(require('../src/data/content.json'));
  const options = [
    { id: 11, title: 'Клеёный брус', icon: 'timber' },
    { id: 31, title: 'Оцилиндрованный брус', icon: 'timber' },
    { id: 'ceramic', title: 'Керамический блок', icon: 'ceramic' },
    { id: 'brick', title: 'Кирпич', icon: 'brick' },
    { id: 'concrete', title: 'Газобетон', icon: 'block' },
    { id: 'frame', title: 'Каркас', icon: 'frame' },
  ];
  content.calculator = { blocks: [{ id: 20, title: 'Материал стен', options }] };
  content.houses = options.map((option, index) => ({
    id: index + 1,
    title: `Проект ${option.title}`,
    area: `${100 + index} м²`,
    price: `${6000000 - index * 100000} ₽`,
    image: '/images/site/compact.webp',
    parameters: { 20: [String(option.id)] },
  }));
  content.houses.push({ id: 7, title: 'Без материала', area: '200 м²', parameters: {}, image: '/images/site/compact.webp' });
  return content;
}

test('material navigation separates glued timber and rounded logs without changing project selections', () => {
  const content = fixture();
  const before = structuredClone(content);
  const catalog = getProjectMaterials(content);
  assert.equal(catalog.blockId, '20');
  assert.deepEqual(catalog.materials.map((material) => material.id), ['glued-timber', 'rounded-log', 'ceramic', 'aerated-concrete', 'brick', 'frame']);
  const glued = catalog.materials.find((material) => material.id === 'glued-timber');
  const rounded = catalog.materials.find((material) => material.id === 'rounded-log');
  assert.deepEqual(glued.optionIds, ['11']);
  assert.deepEqual(rounded.optionIds, ['31']);
  assert.match(glued.description, /Клеёный брус/);
  assert.match(rounded.description, /Оцилиндрованное бревно/);
  assert.notEqual(glued.image, rounded.image, 'the two timber technologies have different pictures');
  assert.deepEqual(filterProjectsByMaterial(content, catalog, glued).map((house) => house.id), [1]);
  assert.deepEqual(filterProjectsByMaterial(content, catalog, rounded).map((house) => house.id), [2]);
  const legacyWood = findProjectMaterial(catalog, 'wood');
  assert.deepEqual(legacyWood.optionIds, ['11', '31']);
  assert.deepEqual(filterProjectsByMaterial(content, catalog, legacyWood).map((house) => house.id), [1, 2]);
  assert.equal(catalog.materials.includes(legacyWood), false);
  assert.equal(filterProjectsByMaterial(content, catalog, null).length, 7);
  for (const material of catalog.materials) assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', material.image)));
  assert.deepEqual(content, before);
});

test('explicit material categories survive changing an option name, icon and custom picture', () => {
  const content = fixture();
  Object.assign(content.calculator.blocks[0].options[0], {
    material: 'glued-timber', title: 'Наш стеновой комплект', icon: 'frame', image: '/uploads/custom-wall-picture.webp',
  });
  Object.assign(content.calculator.blocks[0].options[1], {
    material: 'rounded-log', title: 'Деревянный комплект для сруба', icon: 'check', image: '/uploads/another-wall-picture.webp',
  });
  const catalog = getProjectMaterials(content);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'glued-timber').optionIds, ['11']);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'rounded-log').optionIds, ['31']);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'frame').optionIds, ['frame']);
});

test('custom materials remain selectable and missing material settings have a safe fallback', () => {
  const content = fixture();
  content.calculator.blocks[0].options.push({ id: 90, title: 'Новый материал', icon: 'check' });
  content.calculator.blocks[0].options.push({ id: 91, title: 'Особое дерево', icon: 'timber' });
  content.calculator.blocks[0].options.push({ id: 92, title: 'Клеёный брус', icon: 'timber', material: 'custom' });
  const catalog = getProjectMaterials(content);
  const custom = catalog.materials.find((material) => material.id === 'custom-90');
  assert.equal(custom.title, 'Новый материал');
  assert.deepEqual(custom.optionIds, ['90']);
  assert.deepEqual(filterProjectsByMaterial(content, catalog, custom), []);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'custom-91').optionIds, ['91']);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'custom-92').optionIds, ['92']);
  assert.deepEqual(catalog.materials.find(({ id }) => id === 'glued-timber').optionIds, ['11']);
  assert.deepEqual(getProjectMaterials({}), { blockId: null, materials: [] });
  assert.deepEqual(getProjectMaterials({ calculator: { blocks: [{ id: 3, title: 'Фундамент', options: [{ icon: 'slab' }] }] } }).materials, []);
});

test('catalog links retain material when sorting and retain sort when clearing material', () => {
  assert.equal(projectCatalogUrl({ material: 'glued-timber', sort: 'area-desc' }), '/projects?material=glued-timber&sort=area-desc');
  assert.equal(projectCatalogUrl({ material: 'rounded-log', sort: 'price-asc' }), '/projects?material=rounded-log&sort=price-asc');
  assert.equal(projectCatalogUrl({ material: 'wood', sort: 'price-desc' }), '/projects?material=wood&sort=price-desc');
  assert.equal(projectCatalogUrl({ sort: 'price-desc' }), '/projects?sort=price-desc');
  assert.equal(projectCatalogUrl({ material: 'wood' }), '/projects?material=wood');
  assert.equal(projectCatalogUrl(), '/projects');
});

test('catalog renders the selected material, filters before sorting, and handles empty and invalid filters', async (t) => {
  const content = fixture();
  const store = require('../src/data/store');
  t.mock.method(store, 'getContent', async () => structuredClone(content));
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use('/', require('../src/routes/public'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function render(url) {
    const response = await fetch(origin + url);
    assert.equal(response.status, 200, url);
    return response.text();
  }
  function projectIds(html) {
    return [...html.matchAll(/<h3><a href="\/houses\/(\d+)" class="house-card__title-link">/g)].map(([, id]) => id);
  }

  const html = await render('/projects?material=glued-timber&sort=price-asc');
  assert.deepEqual(projectIds(html), ['1']);
  assert.equal([...html.matchAll(/data-projects-menu/g)].length, 2, 'desktop and mobile navigation');
  assert.match(html, /href="\/projects\?material=glued-timber&amp;sort=area-desc"/);
  assert.match(html, /href="\/projects\?sort=price-asc"/);
  const header = html.split('</header>')[0];
  const menuIds = [...header.matchAll(/href="\/projects\?material=([^"]+)" class="projects-menu__card"/g)].map(([, id]) => id);
  assert.equal(menuIds.length, 12, 'six categories appear in both navigation menus');
  assert.deepEqual([...new Set(menuIds)], ['glued-timber', 'rounded-log', 'ceramic', 'aerated-concrete', 'brick', 'frame']);
  assert.ok(!menuIds.includes('wood'), 'the legacy aggregate is not an extra menu card');
  const rounded = await render('/projects?material=rounded-log&sort=area-desc');
  assert.deepEqual(projectIds(rounded), ['2']);
  assert.match(rounded, /href="\/projects\?material=rounded-log&amp;sort=price-asc"/);
  const legacyWood = await render('/projects?material=wood&sort=price-asc');
  assert.deepEqual(projectIds(legacyWood), ['2', '1'], 'existing aggregate links still return both timber technologies');
  assert.match(legacyWood, /href="\/projects\?material=wood&amp;sort=area-desc"/);
  const ceramic = await render('/projects?material=ceramic');
  assert.deepEqual(projectIds(ceramic), ['3']);
  assert.equal(projectIds(await render('/projects?sort=area-desc')).length, 7);
  assert.equal(projectIds(await render('/projects?material=not-a-material')).length, 7);
  assert.equal(projectIds(await render('/projects?material=wood&material=brick')).length, 7);

  content.houses = content.houses.filter((house) => house.id !== 4);
  const empty = await render('/projects?material=brick&sort=price-desc');
  assert.deepEqual(projectIds(empty), []);
  assert.match(empty, /Проектов по выбранному материалу пока нет/);
  assert.match(empty, /href="\/projects\?sort=price-desc" class="btn btn-outline">Показать все проекты/);

  content.calculator.blocks = [];
  const plain = await render('/projects');
  assert.doesNotMatch(plain, /projects-menu__grid|Фильтр проектов по материалу/);
  assert.equal([...plain.matchAll(/href="\/calculator" class="projects-menu__all"/g)].length, 2, 'project selection remains in both menus without materials');
  assert.equal(projectIds(plain).length, 6);
});
