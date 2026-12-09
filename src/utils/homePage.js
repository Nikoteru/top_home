const { getHomeHeadings } = require('../data/homeHeadings');
const { normalizeHeroTitle } = require('../data/branding');
const { availableImage, stageGallery } = require('./publicMedia');

const defaultDesignText = 'Если у вас есть эскиз или несколько удачных примеров, обсудим их с архитектором и разработаем дом с учётом участка, планировки и бюджета.';
const defaultDesignImage = '/images/individual-studio.webp';
const defaultAdvantageImages = new Map([
  ['1', '/images/advantages/architecture-v1.webp'],
  ['2', '/images/advantages/step-free-v1.webp'],
  ['3', '/images/advantages/daylight-v1.webp'],
  ['4', '/images/advantages/natural-materials-v1.webp'],
  ['5', '/images/advantages/garden-v1.webp'],
]);
const legacyAdvantageImages = new Set([
  '/uploads/1788433354138-2a4a2abc91ce.jpg',
  '/images/advantage-1.svg',
  '/images/advantage-2.svg',
  '/images/advantage-3.svg',
  '/images/advantage-4.svg',
  '/images/advantage-5.svg',
]);

function resolveAdvantageImage(item) {
  const defaultImage = defaultAdvantageImages.get(String(item.id));
  const available = availableImage(item.image);
  if (defaultImage && (!available || legacyAdvantageImages.has(item.image))) return defaultImage;
  return available ? item.image : null;
}

function getHomePage(content) {
  const hero = content.hero;
  const illustrated = !availableImage(hero.image) || hero.image === '/images/placeholder-hero.svg';
  const design = content.homeDesign;

  return {
    hero: { ...hero, title: normalizeHeroTitle(hero.title), image: illustrated ? '/images/site/hero.webp' : hero.image, illustrated },
    headings: getHomeHeadings(content),
    projects: content.houses.filter((house) => house.showOnHome !== false).slice(0, 4),
    stages: (content.stages || []).slice(0, 4).map((stage) => ({
      id: stage.id,
      title: stage.title,
      cover: stageGallery(stage).find((image) => image.kind !== 'example'),
    })),
    portfolio: (content.portfolio || []).slice(0, 3),
    advantages: content.advantages.map((item) => ({ ...item, image: resolveAdvantageImage(item) })),
    design: {
      text: typeof design?.text === 'string' ? design.text : defaultDesignText,
      image: availableImage(design?.image) ? design.image : defaultDesignImage,
    },
  };
}

module.exports = { getHomePage };
