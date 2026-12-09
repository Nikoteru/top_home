const SITE_NAME = 'Флоэма';
const DEFAULT_HERO_TITLE = `Современные дома «${SITE_NAME}»`;
const DEFAULT_PROJECTS_HEADING = 'Проекты домов';

function replaceLegacyBrand(value) {
  return typeof value === 'string'
    ? value.replace(/Топ[\s‐‑–—-]*5[\s‐‑–—-]*Домов|Ладога|Онега/giu, SITE_NAME)
    : '';
}

// Старые значения могут оставаться в PostgreSQL: меняем только представление,
// сохраняя пользовательские тексты и исходные данные в хранилище.
function normalizeHeroTitle(value) {
  const title = replaceLegacyBrand(value);
  return /^Топ[\s‐‑–—-]*5\s+современных\s+одноэтажных\s+домов[.!]?$/iu.test(title.trim())
    ? DEFAULT_HERO_TITLE : title;
}

function normalizeProjectsHeading(value) {
  const title = replaceLegacyBrand(value);
  return /^Топ[\s‐‑–—-]*5\s+проектов[.!]?$/iu.test(title.trim())
    ? DEFAULT_PROJECTS_HEADING : title;
}

function pageTitle(value = '') {
  const title = replaceLegacyBrand(value).trim();
  if (!title) return `${SITE_NAME} — строительство загородных домов`;
  if (title === SITE_NAME || title.endsWith(` — ${SITE_NAME}`)) return title;
  return `${title} — ${SITE_NAME}`;
}

module.exports = { SITE_NAME, DEFAULT_HERO_TITLE, DEFAULT_PROJECTS_HEADING, replaceLegacyBrand, normalizeHeroTitle, normalizeProjectsHeading, pageTitle };
