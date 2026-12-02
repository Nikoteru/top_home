const MATERIAL_TYPES = Object.freeze([
  { id: 'glued-timber', label: 'Клеёный брус', icon: 'timber' },
  { id: 'rounded-log', label: 'Оцилиндрованное бревно', icon: 'rounded-log' },
  { id: 'ceramic', label: 'Керамический блок', icon: 'ceramic' },
  { id: 'aerated-concrete', label: 'Газобетон', icon: 'block' },
  { id: 'brick', label: 'Кирпич', icon: 'brick' },
  { id: 'frame', label: 'Каркас', icon: 'frame' },
].map(Object.freeze));

const materialIds = new Set(MATERIAL_TYPES.map(({ id }) => id));
const legacyNames = new Map([
  ['клееный брус', 'glued-timber'],
  ['оцилиндрованный брус', 'rounded-log'],
  ['оцилиндрованное бревно', 'rounded-log'],
  ['оцилиндрованные бревна', 'rounded-log'],
  ['керамический блок', 'ceramic'],
  ['керамические блоки', 'ceramic'],
  ['керамика', 'ceramic'],
  ['газобетон', 'aerated-concrete'],
  ['газобетонный блок', 'aerated-concrete'],
  ['газобетонные блоки', 'aerated-concrete'],
  ['кирпич', 'brick'],
  ['каркас', 'frame'],
  ['каркасная технология', 'frame'],
]);
const legacyIcons = new Map([
  ['ceramic', 'ceramic'], ['block', 'aerated-concrete'], ['brick', 'brick'], ['frame', 'frame'],
]);
const wallIcons = new Set(MATERIAL_TYPES.map(({ icon }) => icon));

function normalizedTitle(title) {
  return typeof title === 'string' ? title.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е') : '';
}

function getOptionMaterial(option) {
  if (!option || typeof option !== 'object' || Array.isArray(option)) return null;
  // «Другой» — явное решение администратора, а пустое значение допускает автоопределение.
  if (option.material === 'custom') return null;
  if (materialIds.has(option.material)) return option.material;
  const fromTitle = legacyNames.get(normalizedTitle(option.title));
  if (fromTitle) return fromTitle;
  // Общая иконка timber не различает клеёный брус и бревно.
  return legacyIcons.get(option.icon) || null;
}

function isWallBlock(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
  if (/^(?:стены|материал стен|материал дома|стеновые материалы)$/.test(normalizedTitle(block.title))) return true;
  const options = Array.isArray(block.options) ? block.options : [];
  if (options.some((option) => materialIds.has(option?.material))) return true;
  return String(block.id) === '3' && options.some((option) => wallIcons.has(option?.icon) || getOptionMaterial(option));
}

function normalizeCalculatorMaterials(calculator) {
  const normalized = structuredClone(calculator);
  if (!normalized || !Array.isArray(normalized.blocks)) return normalized;
  for (const block of normalized.blocks) {
    if (!isWallBlock(block) || !Array.isArray(block.options)) continue;
    for (const option of block.options) {
      const material = getOptionMaterial(option);
      if (!material) continue;
      option.material = material;
      if (material === 'rounded-log' && normalizedTitle(option.title) === 'оцилиндрованный брус') {
        option.title = 'Оцилиндрованное бревно';
      }
    }
  }
  return normalized;
}

module.exports = { MATERIAL_TYPES, getOptionMaterial, isWallBlock, normalizeCalculatorMaterials };
