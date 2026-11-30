const { isValidEmail } = require('./validate');

const OFFICE_PATH = '/contacts/central-office';
const DEFAULT_OFFICE_TITLE = 'Центральный офис';
const DEFAULT_PAGE_INTRO = 'Приезжайте знакомиться и обсудить строительство вашего дома.';

const CONTACT_FIELDS = {
  phone: { label: 'Телефон', max: 100 },
  email: { label: 'E-mail', max: 254 },
  address: { label: 'Адрес офиса', max: 600 },
  officeTitle: { label: 'Название офиса', max: 120 },
  pageIntro: { label: 'Вступительный текст', max: 1000 },
  hours: { label: 'Режим работы', max: 1000 },
  postalAddress: { label: 'Почтовый адрес', max: 600 },
  latitude: { label: 'Широта', max: 40 },
  longitude: { label: 'Долгота', max: 40 },
  directionsIntro: { label: 'Текст раздела «Как добраться»', max: 2000 },
  carDirections: { label: 'Маршрут на автомобиле', max: 6000 },
  transportDirections: { label: 'Маршрут на общественном транспорте', max: 6000 },
  directionsUrl: { label: 'Ссылка на схему проезда', max: 2048 },
};

const REQUISITE_FIELDS = {
  companyName: { label: 'Наименование организации', max: 300 },
  inn: { label: 'ИНН', max: 20 },
  kpp: { label: 'КПП', max: 20 },
  ogrn: { label: 'ОГРН', max: 30 },
  legalAddress: { label: 'Юридический адрес', max: 1000 },
  bankName: { label: 'Банк', max: 300 },
  bik: { label: 'БИК', max: 20 },
  account: { label: 'Расчётный счёт', max: 40 },
  correspondentAccount: { label: 'Корреспондентский счёт', max: 40 },
  description: { label: 'Дополнение к реквизитам', max: 3000 },
};

class OfficeContactsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OfficeContactsValidationError';
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readText(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function postedText(value, { label, max }) {
  if (typeof value !== 'string') {
    throw new OfficeContactsValidationError(`Проверьте поле «${label}».`);
  }
  const text = value.trim();
  if (text.length > max) {
    throw new OfficeContactsValidationError(`Поле «${label}» должно содержать не более ${max} символов.`);
  }
  return text;
}

function coordinatePair(latitude, longitude) {
  const parse = (value, min, max) => {
    const text = typeof value === 'number' ? String(value) : readText(value);
    if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
    const coordinate = Number(text.replace(',', '.'));
    return Number.isFinite(coordinate) && coordinate >= min && coordinate <= max ? String(coordinate) : null;
  };
  const lat = parse(latitude, -90, 90);
  const lng = parse(longitude, -180, 180);
  return lat !== null && lng !== null ? { latitude: lat, longitude: lng } : null;
}

function validZoom(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
  const zoom = Number(value);
  return Number.isInteger(zoom) && zoom >= 3 && zoom <= 20 ? zoom : null;
}

function safeHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f]/.test(value)) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

function googleUrl(pathname, parameters) {
  const url = new URL(pathname, 'https://www.google.com');
  url.search = new URLSearchParams(parameters).toString();
  return url.href;
}

function getOfficeContacts(content) {
  const contacts = isRecord(content?.contacts) ? content.contacts : {};
  const office = Object.fromEntries(Object.keys(CONTACT_FIELDS).map((field) => [field, readText(contacts[field])]));
  office.officeTitle ||= DEFAULT_OFFICE_TITLE;
  if (contacts.pageIntro === undefined) office.pageIntro = DEFAULT_PAGE_INTRO;
  office.mapZoom = validZoom(contacts.mapZoom) || 15;
  const coordinates = coordinatePair(contacts.latitude, contacts.longitude);
  if (coordinates) Object.assign(office, coordinates);
  office.coordinatesLabel = coordinates ? `${coordinates.latitude}, ${coordinates.longitude}` : '';
  office.directionsUrl = safeHttpUrl(office.directionsUrl);

  const requisites = isRecord(contacts.requisites) ? contacts.requisites : {};
  office.requisites = Object.fromEntries(Object.keys(REQUISITE_FIELDS).map((field) => [field, readText(requisites[field])]));
  office.requisitesRows = Object.entries(REQUISITE_FIELDS)
    .filter(([field]) => !['companyName', 'description'].includes(field) && office.requisites[field])
    .map(([field, { label }]) => ({ label, value: office.requisites[field] }));

  const location = office.coordinatesLabel || office.address;
  office.mapEmbedUrl = location ? googleUrl('/maps', { q: location, z: office.mapZoom, output: 'embed' }) : '';
  office.mapLinkUrl = location ? googleUrl('/maps/search/', { api: 1, query: location }) : '';
  office.drivingUrl = location ? googleUrl('/maps/dir/', { api: 1, destination: location, travelmode: 'driving' }) : '';
  office.transitUrl = location ? googleUrl('/maps/dir/', { api: 1, destination: location, travelmode: 'transit' }) : '';
  return office;
}

function normalizeOfficeContacts(body, previousContacts) {
  if (!isRecord(body)) throw new OfficeContactsValidationError('Проверьте контактные данные.');
  const previous = isRecord(previousContacts) ? previousContacts : {};
  const next = { ...previous };
  for (const [field, limits] of Object.entries(CONTACT_FIELDS)) {
    if (Object.hasOwn(body, field)) next[field] = postedText(body[field], limits);
  }
  if (!readText(next.phone)) throw new OfficeContactsValidationError('Укажите телефон.');
  if (Object.hasOwn(body, 'email') && next.email && !isValidEmail(next.email)) {
    throw new OfficeContactsValidationError('Укажите корректный e-mail или оставьте поле пустым.');
  }
  if (Object.hasOwn(body, 'latitude') || Object.hasOwn(body, 'longitude')) {
    const latitude = typeof next.latitude === 'number' ? String(next.latitude) : readText(next.latitude);
    const longitude = typeof next.longitude === 'number' ? String(next.longitude) : readText(next.longitude);
    const coordinates = coordinatePair(latitude, longitude);
    if ((latitude || longitude) && !coordinates) {
      throw new OfficeContactsValidationError('Укажите обе координаты: широту от −90 до 90 и долготу от −180 до 180.');
    }
    Object.assign(next, coordinates || { latitude: '', longitude: '' });
  }
  if (Object.hasOwn(body, 'mapZoom')) {
    const value = postedText(body.mapZoom, { label: 'Масштаб карты', max: 2 });
    const zoom = value === '' ? 15 : validZoom(value);
    if (zoom === null) throw new OfficeContactsValidationError('Масштаб карты должен быть целым числом от 3 до 20.');
    next.mapZoom = zoom;
  }
  if (Object.hasOwn(body, 'directionsUrl') && next.directionsUrl) {
    const url = safeHttpUrl(next.directionsUrl);
    if (!url) throw new OfficeContactsValidationError('Укажите полную ссылку на схему проезда, начинающуюся с https:// или http://.');
    next.directionsUrl = url;
  }
  if (Object.hasOwn(body, 'requisites')) {
    if (!isRecord(body.requisites)) throw new OfficeContactsValidationError('Проверьте реквизиты организации.');
    next.requisites = isRecord(previous.requisites) ? { ...previous.requisites } : {};
    for (const [field, limits] of Object.entries(REQUISITE_FIELDS)) {
      if (Object.hasOwn(body.requisites, field)) next.requisites[field] = postedText(body.requisites[field], limits);
    }
  }
  return next;
}

module.exports = { OFFICE_PATH, getOfficeContacts, normalizeOfficeContacts, OfficeContactsValidationError };
