const { normalizeHouseParameters } = require('./houseParameters');
const { projectMedia } = require('./publicMedia');
const { MATERIAL_TYPES, getOptionMaterial, isWallBlock, normalizeCalculatorMaterials } = require('../data/projectMaterialTypes');

const materialCards = {
  'glued-timber': { name: 'Клеёный брус', title: 'Дома из клеёного бруса', image: '/images/materials/wood.webp' },
  'rounded-log': { name: 'Оцилиндрованное бревно', title: 'Дома из оцилиндрованного бревна', image: '/images/materials/rounded-log.webp' },
  ceramic: { name: 'Керамические', title: 'Керамические дома', image: '/images/materials/ceramic.webp' },
  'aerated-concrete': { name: 'Газобетонные', title: 'Газобетонные дома', image: '/images/materials/aerated-concrete.webp' },
  brick: { name: 'Кирпичные', title: 'Кирпичные дома', image: '/images/materials/brick.webp' },
  frame: { name: 'Каркасные', title: 'Каркасные дома', image: '/images/materials/frame.webp' },
};

function getProjectMaterials(content) {
  const calculator = normalizeCalculatorMaterials(content.calculator);
  const walls = (calculator?.blocks || []).find(isWallBlock);
  if (!walls) return { blockId: null, materials: [] };

  const options = walls.options || [];
  const materials = MATERIAL_TYPES.flatMap((type) => {
    const variants = options.filter((option) => getOptionMaterial(option) === type.id);
    return variants.length ? [{
      id: type.id,
      ...materialCards[type.id],
      description: variants.map((option) => option.title).join(' · '),
      optionIds: variants.map((option) => String(option.id)),
    }] : [];
  });
  for (const option of options.filter((option) => !getOptionMaterial(option))) {
    const house = (content.houses || []).find((house) => normalizeHouseParameters(content.calculator, house.parameters)[walls.id].includes(String(option.id)));
    materials.push({
      id: `custom-${option.id}`,
      name: option.title,
      title: option.title,
      description: 'Проекты по выбранному материалу',
      image: house ? projectMedia(house).cover : '/images/site/hero.webp',
      optionIds: [String(option.id)],
    });
  }
  return { blockId: String(walls.id), materials };
}

function findProjectMaterial(catalog, id) {
  if (typeof id !== 'string') return null;
  const material = catalog.materials.find((entry) => entry.id === id);
  if (material) return material;
  // Сохраняем старые ссылки на деревянные дома, не добавляя общую карточку в меню.
  if (id === 'wood') {
    const timber = catalog.materials.filter((entry) => ['glued-timber', 'rounded-log'].includes(entry.id));
    if (timber.length) return {
      id: 'wood', name: 'Деревянные', title: 'Деревянные дома',
      optionIds: timber.flatMap((entry) => entry.optionIds),
    };
  }
  return null;
}

function filterProjectsByMaterial(content, catalog, material) {
  if (!material) return content.houses.slice();
  return content.houses.filter((house) => {
    const selected = normalizeHouseParameters(content.calculator, house.parameters)[catalog.blockId] || [];
    return material.optionIds.some((id) => selected.includes(id));
  });
}

function projectCatalogUrl({ material, sort = 'default' } = {}) {
  const query = new URLSearchParams();
  if (material) query.set('material', material);
  if (sort !== 'default') query.set('sort', sort);
  return '/projects' + (query.size ? `?${query}` : '');
}

module.exports = { getProjectMaterials, findProjectMaterial, filterProjectsByMaterial, projectCatalogUrl };
