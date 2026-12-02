const { CUSTOMER_JOURNEY } = require('../data/customerJourney');
const { getProjectMaterials, projectCatalogUrl } = require('./projectMaterials');
const { stageGallery, portfolioMedia } = require('./publicMedia');

const stepImages = [
  '/images/individual-studio.webp',
  '/images/individual-house.webp',
  '/images/individual-studio.webp',
  '/images/stages/illustrations/timber-stage-3.webp',
  '/images/stages/illustrations/stage-7.webp',
  '/images/stages/illustrations/stage-22.webp',
  '/images/site/horizon.webp',
];

const materialDescriptions = {
  'glued-timber': 'Дома из клеёного бруса с выразительной фактурой дерева и современными планировками. Сравните площадь, архитектуру и варианты отделки.',
  'rounded-log': 'Дома из оцилиндрованного бревна с характерными округлыми венцами. Выберите планировку и площадь, затем обсудите конструктивные решения и отделку.',
  ceramic: 'Проекты каменных домов с керамическими стенами. Архитектуру, конструктивные решения и инженерные системы важно рассматривать вместе.',
  'aerated-concrete': 'Дома из газобетона с разными планировками и вариантами фасадов. Выберите подходящий проект, затем уточните комплектацию и состав работ.',
  brick: 'Кирпичные дома для загородной жизни. Начните с площади и планировки, а внешний вид фасадов и детали согласуйте в проекте.',
  frame: 'Каркасные дома с разными архитектурными решениями. Обсудите назначение помещений, конструкцию стен и инженерные системы на этапе проекта.',
};

function getCustomerJourney(content) {
  const materials = getProjectMaterials(content).materials.map((material) => ({
    ...material,
    illustrated: /^\/images\/(?:materials\/|site\/|stages\/illustrations\/|individual-(?:house|studio)\.webp$)/.test(material.image),
    text: materialDescriptions[material.id] || 'Сравните проекты с выбранным материалом, планировки и площадь. Состав работ и комплектацию можно обсудить на встрече.',
    href: projectCatalogUrl({ material: material.id }),
  }));
  const gallery = (content.stages || []).flatMap((stage) => {
    const image = stageGallery(stage).find(({ kind }) => kind !== 'example');
    return image ? [{ ...image, title: stage.title, href: `/stages#stage-${encodeURIComponent(stage.id)}` }] : [];
  }).slice(0, 4);
  const portfolio = (content.portfolio || []).map((item) => ({ ...item, media: portfolioMedia(item) })).filter((item) => item.media.cover).slice(0, 3);
  return {
    ...CUSTOMER_JOURNEY,
    heroImage: '/images/site/panorama.webp',
    steps: CUSTOMER_JOURNEY.steps.map((step, index) => ({ ...step, image: stepImages[index] })),
    materials, gallery, portfolio,
    portfolioImage: portfolio[0]?.media.cover || '/images/site/horizon.webp',
    portfolioIllustrated: portfolio[0] ? portfolio[0].media.illustrated : true,
    stagesImage: gallery.find((image) => image.src.includes('timber-stage-3')) || gallery[0] || {
      src: '/images/stages/illustrations/timber-stage-3.webp', kind: 'illustration',
    },
  };
}

module.exports = { getCustomerJourney };
