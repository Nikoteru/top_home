const test = require('node:test');
const assert = require('node:assert/strict');
const { getOptionMaterial, isWallBlock, normalizeCalculatorMaterials } = require('../src/data/projectMaterialTypes');
const { normalizeHouseParameters, getHouseSpecs } = require('../src/utils/houseParameters');
const { matchProjects } = require('../src/utils/projectMatcher');

test('material identity comes from an explicit category or a known legacy name, not the shared timber icon', () => {
  assert.equal(getOptionMaterial({ title: 'Клееный брус', icon: 'timber' }), 'glued-timber');
  assert.equal(getOptionMaterial({ title: 'Клеёный брус', icon: 'check' }), 'glued-timber');
  assert.equal(getOptionMaterial({ title: 'Оцилиндрованный брус', icon: 'timber' }), 'rounded-log');
  assert.equal(getOptionMaterial({ title: 'Оцилиндрованное бревно', icon: 'timber' }), 'rounded-log');
  assert.equal(getOptionMaterial({ title: 'Деревянный комплект', icon: 'timber' }), null, 'an ambiguous timber icon must not guess the technology');
  assert.equal(getOptionMaterial({ title: 'Клеёный брус', icon: 'timber', material: 'custom' }), null, 'the administrator can deliberately choose a custom material');
  assert.equal(getOptionMaterial({ title: 'Оцилиндрованный брус', material: '' }), 'rounded-log', 'an empty category keeps automatic detection');
  for (const material of ['glued-timber', 'rounded-log']) {
    assert.equal(getOptionMaterial({ title: 'Переименованный стеновой комплект', icon: 'frame', image: '/uploads/own-image.webp', material }), material);
  }
});

test('legacy calculator normalization is immutable and idempotent and keeps unrelated blocks and option IDs', () => {
  const calculator = { area: { min: 60, max: 400 }, blocks: [
    { id: 3, title: 'Стены', options: [
      { id: 11, title: 'Клеёный брус', icon: 'timber', hint: 'Описание бруса', image: '' },
      { id: 31, title: 'Оцилиндрованный брус', icon: 'timber', hint: 'Брёвна одинакового диаметра', image: '' },
      { id: 90, title: 'Деревянный комплект', icon: 'timber' },
      { id: 91, title: 'Клеёный брус', icon: 'timber', material: 'custom' },
    ] },
    { id: 2, title: 'Кровля', options: [{ id: 77, title: 'Оцилиндрованный брус', icon: 'check' }] },
  ] };
  const before = structuredClone(calculator);
  const normalized = normalizeCalculatorMaterials(calculator);
  assert.notEqual(normalized, calculator);
  assert.deepEqual(calculator, before, 'reading legacy data must not rewrite the caller-owned data');
  assert.deepEqual(normalizeCalculatorMaterials(normalized), normalized, 'repeated reads must not accumulate changes');
  const wall = normalized.blocks[0];
  assert.deepEqual(wall.options.map(({ id }) => id), [11, 31, 90, 91]);
  assert.equal(wall.options[0].material, 'glued-timber');
  assert.equal(wall.options[1].material, 'rounded-log');
  assert.equal(wall.options[1].title, 'Оцилиндрованное бревно');
  assert.equal(wall.options[1].hint, 'Брёвна одинакового диаметра');
  assert.equal(getOptionMaterial(wall.options[2]), null);
  assert.equal(wall.options[3].material, 'custom');
  assert.deepEqual(normalized.blocks[1], before.blocks[1]);
  assert.equal(isWallBlock(normalized.blocks[0]), true);
  assert.equal(isWallBlock(normalized.blocks[1]), false);
  assert.equal(isWallBlock({ id: 20, title: 'Переименованный блок', options: [{ id: 31, material: 'rounded-log' }] }), true);
});

test('the two existing timber option IDs keep their project selections, matching and specifications after normalization', () => {
  const calculator = normalizeCalculatorMaterials({ area: { min: 60, max: 400 }, blocks: [
    { id: 3, title: 'Стены', options: [
      { id: 11, title: 'Клеёный брус', icon: 'timber' },
      { id: 31, title: 'Оцилиндрованный брус', icon: 'timber' },
    ] },
  ] });
  const houses = [
    { id: 1, area: '120 м²', parameters: { 3: ['11'] } },
    { id: 2, area: '120 м²', parameters: { 3: ['31'] } },
  ];
  const before = structuredClone(houses);
  for (const house of houses) assert.deepEqual(normalizeHouseParameters(calculator, house.parameters), house.parameters);
  assert.deepEqual(matchProjects(houses, calculator, { selection: { 3: ['11'] } }).map(({ id }) => id), [1]);
  assert.deepEqual(matchProjects(houses, calculator, { selection: { 3: ['31'] } }).map(({ id }) => id), [2]);
  assert.equal(getHouseSpecs(houses[0], calculator).find(({ label }) => label === 'Стены').value, 'Клеёный брус');
  assert.equal(getHouseSpecs(houses[1], calculator).find(({ label }) => label === 'Стены').value, 'Оцилиндрованное бревно');
  assert.deepEqual(houses, before);
});
