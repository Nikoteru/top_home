const SERVICES = [
  { id: 'customer-journey', href: '/services/customer-journey', title: 'Весь путь клиента', icon: 'route' },
  { id: 'individual-planning', href: '/individual-planning', title: 'Индивидуальное проектирование', icon: 'design' },
  { id: 'full-size-layouts', href: '/services/full-size-layouts', title: 'Планировки в натуральную величину', icon: 'plan' },
  {
    id: 'construction', href: '/services/construction', title: 'Строительство', icon: 'house',
    children: [
      { id: 'construction-wood', href: '/services/construction/wood', title: 'Дерево', pageTitle: 'Строительство деревянных домов' },
      { id: 'construction-stone', href: '/services/construction/stone', title: 'Камень', pageTitle: 'Строительство каменных домов' },
    ],
  },
  {
    id: 'engineering-systems', href: '/services/engineering-systems', title: 'Инженерные системы', icon: 'gear',
    children: [
      { id: 'heating', href: '/services/engineering-systems/heating', title: 'Отопление' },
      { id: 'external-networks', href: '/services/engineering-systems/external-networks', title: 'Наружные инженерные сети' },
      { id: 'ventilation', href: '/services/engineering-systems/ventilation', title: 'Вентиляция и кондиционирование' },
      { id: 'water-supply', href: '/services/engineering-systems/water-supply', title: 'Водоснабжение и канализация' },
    ],
  },
  {
    id: 'finishing', href: '/services/finishing', title: 'Отделка', icon: 'palette',
    children: [
      { id: 'wood-painting', href: '/services/finishing/wood-painting', title: 'Покраска деревянных домов' },
      { id: 'interior-finishing', href: '/services/finishing/interior', title: 'Внутренняя отделка' },
      { id: 'exterior-finishing', href: '/services/finishing/exterior', title: 'Внешняя отделка' },
      { id: 'stone-facades', href: '/services/finishing/stone-facades', title: 'Отделка фасадов каменных домов' },
    ],
  },
];

// Страницы и меню используют один каталог, чтобы у каждой услуги был свой адрес.
const SERVICE_PAGES = SERVICES.flatMap((service) => [
  service,
  ...(service.children || []).map((child) => ({
    ...child,
    icon: service.icon,
    parent: { id: service.id, href: service.href, title: service.title },
  })),
]);

module.exports = { SERVICES, SERVICE_PAGES };
