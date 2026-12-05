const SCALE = 10n ** 18n;
const aliases = new Map([
  ['м²', 'м2'], ['квм', 'м2'], ['кв.м', 'м2'], ['m2', 'м2'],
  ['м³', 'м3'], ['кубм', 'м3'], ['куб.м', 'м3'], ['m3', 'м3'],
  ['штука', 'шт'], ['штук', 'шт'], ['шт.', 'шт'],
  ['килограмм', 'кг'], ['kg', 'кг'], ['тонна', 'т'],
  ['упак', 'уп'], ['упаковка', 'уп'], ['упаковок', 'уп'],
  ['п.м', 'мп'], ['пог.м', 'мп'], ['погонныйметр', 'мп'],
]);
function normalized(value) {
  return String(value || '').normalize('NFC').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/,/g, '.');
}
function normalizeUnit(value) {
  const key = normalized(value).replace(/\s+/gu, '').replace(/\.$/u, '');
  return aliases.get(key) || key;
}
function decimal(value) {
  if (typeof value !== 'string' || value.length > 100 || !/^\d{1,16}(?:[.,]\d{1,18})?$/u.test(value)) return null;
  const [whole, fraction = ''] = value.replace(',', '.').split('.');
  const amount = BigInt(whole) * SCALE + BigInt(fraction.padEnd(18, '0'));
  return amount > 0n ? amount : null;
}
function priceString(value) {
  return value.replace(',', '.').replace(/^0+(?=\d)/u, '').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '');
}
function supplierKey(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.hostname.toLowerCase().split('.').slice(-2).join('.');
  } catch { return null; }
}
function productTerms(value) {
  const text = normalized(value).replace(/(?<=\d)\s*[xх×*]\s*(?=\d)/gu, 'x');
  const ignore = new Set(['для', 'или', 'при', 'под', 'над', 'без', 'материал', 'материалы', 'купить', 'поставка', 'руб']);
  return [...new Set(text.match(/\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)*|[а-яa-z]{3,}/gu) || [])].filter(term => !ignore.has(term));
}
function titleMatches(wanted, actual) {
  const required = productTerms(wanted);
  const found = productTerms(actual);
  if (!required.length || !found.length) return false;
  return required.every(term => found.some(word => word === term || (!/\d/u.test(term) && term.length >= 6 && word.startsWith(term.slice(0, 6)))));
}
function selectMaterialPrice({ entry, unit, offers = [], settings = {} }) {
  const skip = reason => ({ status: 'skipped', reason, offers: valid.map(({ amount, ...offer }) => offer) });
  const valid = [];
  if (entry.type !== 'material' || entry.archived || entry.priceTracking?.enabled === false) return skip('Автообновление для этой позиции отключено.');
  const wantedUnit = normalizeUnit(unit?.value);
  if (!wantedUnit) return skip('Не задана единица измерения.');
  const seen = new Set();
  for (const offer of offers.slice(0, 30)) {
    const key = supplierKey(offer.url);
    const amount = decimal(offer.price);
    if (!key || !amount || amount > 1000000000000n * SCALE || offer.verified !== true || offer.match !== true
      || offer.inStock !== true || offer.vatIncluded !== true || offer.condition !== 'new' || offer.priceKind !== 'exact'
      || normalizeUnit(offer.unit) !== wantedUnit || !/моск(?:ва|ве|вы|ву|овск)/iu.test(offer.region || '')
      || !titleMatches(entry.title, offer.title) || typeof offer.evidenceQuote !== 'string' || !offer.evidenceQuote.trim()) continue;
    const existing = valid.find(item => item.supplierKey === key);
    if (existing && existing.amount <= amount) continue;
    if (existing) valid.splice(valid.indexOf(existing), 1);
    valid.push({ ...offer, price: priceString(offer.price), supplierKey: key, amount });
    seen.add(key);
  }
  const minimum = Number.isSafeInteger(settings.minSources) ? Math.max(2, settings.minSources) : 2;
  if (seen.size < minimum) return skip(`Недостаточно сопоставимых предложений: ${seen.size}; нужно ${minimum} независимых поставщика.`);
  valid.sort((a, b) => a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0);
  const middle = Math.floor(valid.length / 2);
  const median = valid.length % 2 ? valid[middle].amount : (valid[middle - 1].amount + valid[middle].amount) / 2n;
  const ratio = Number.isFinite(settings.minPriceToMedian) ? Math.max(0.5, Math.min(1, settings.minPriceToMedian)) : 0.65;
  const comparable = valid.filter(offer => offer.amount * 10000n >= median * BigInt(Math.round(ratio * 10000)));
  if (comparable.length < minimum) return skip('Предложения слишком сильно различаются по цене; прежняя цена сохранена.');
  const winner = comparable[0];
  const old = decimal(entry.price);
  const limit = Number.isFinite(settings.maxChangePercent) ? Math.max(5, Math.min(200, settings.maxChangePercent)) : 50;
  if (old && (winner.amount > old ? winner.amount - old : old - winner.amount) * 10000n > old * BigInt(Math.round(limit * 100))) {
    return skip(`Изменение больше ${limit}% от текущей цены; нужна проверка характеристики или источника.`);
  }
  const clean = ({ amount, ...offer }) => offer;
  return { status: 'candidate', price: winner.price, offer: clean(winner), offers: comparable.map(clean), reason: 'Минимальная подтверждённая цена среди сопоставимых предложений; доставка не включена.' };
}
module.exports = { normalizeUnit, decimal, titleMatches, supplierKey, selectMaterialPrice };
