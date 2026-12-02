const { normalizeHouseParameters } = require('./houseParameters');
const { projectMedia } = require('./publicMedia');

const materialTypes = [
  { id: 'wood', icon: 'timber', name: 'Деревянные', image: '/images/materials/wood.webp' },
  { id: 'ceramic', icon: 'ceramic', name: 'Керамические', image: '/images/materials/ceramic.webp' },
  { id: 'aerated-concrete', icon: 'block', name: 'Газобетонные', image: '/images/materials/aerated-concrete.webp' },
  { id: 'brick', icon: 'brick', name: 'Кирпичные', image: '/images/materials/brick.webp' },
  { id: 'frame', icon: 'frame', name: 'Каркасные', image: '/images/materials/frame.webp' },
];

function getProjectMaterials(content) {
  const blocks = content.calculator?.blocks || [];
  const walls = blocks.find((block) => /^(стены|материал стен|материал дома)$/i.test(String(block.title || '').trim()))
    || blocks.find((block) => String(block.id) === '3' && block.options?.some((option) => materialTypes.some((type) => type.icon === option.icon)));
  if (!walls) return { blockId: null, materials: [] };

  const options = walls.options || [];
  const knownIcons = new Set(materialTypes.map((type) => type.icon));
  const materials = materialTypes.flatMap((type) => {
    const variants = options.filter((option) => option.icon === type.icon);
    return variants.length ? [{
      id: type.id,
      name: type.name,
      title: `${type.name} дома`,
      description: variants.map((option) => String(option.title || '').replace(/^Оцилиндрованный брус$/i, 'Оцилиндрованное бревно')).join(' · '),
      image: type.image,
      optionIds: variants.map((option) => String(option.id)),
    }] : [];
  });
  for (const option of options.filter((option) => !knownIcons.has(option.icon))) {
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

module.exports = { getProjectMaterials, filterProjectsByMaterial, projectCatalogUrl };
