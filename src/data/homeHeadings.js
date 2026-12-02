const { DEFAULT_PROJECTS_HEADING, normalizeProjectsHeading, replaceLegacyBrand } = require('./branding');

const DEFAULT_HOME_HEADINGS = {
  advantages: '5 причин выбрать одноэтажный дом',
  projects: DEFAULT_PROJECTS_HEADING,
  stages: 'Этапы строительства',
  design: 'Индивидуальное проектирование',
  portfolio: 'Портфолио домов',
  request: 'Получите смету строительства',
};

function getHomeHeadings(content) {
  const headings = { ...DEFAULT_HOME_HEADINGS, ...content.homeHeadings };
  for (const [field, value] of Object.entries(headings)) {
    if (typeof value === 'string') headings[field] = replaceLegacyBrand(value);
  }
  headings.projects = normalizeProjectsHeading(headings.projects);
  return headings;
}

module.exports = { DEFAULT_HOME_HEADINGS, getHomeHeadings };
