const { normalizeUnit } = require('./materialPricePolicy');

function amount(value) {
  if (typeof value !== 'string' || value.length > 50 || !/^\d+(?:[.,]\d+)?$/u.test(value)) return null;
  const [whole, fraction = ''] = value.replace(',', '.').split('.');
  const head = whole.replace(/^0+(?=\d)/u, ''), tail = fraction.replace(/0+$/u, '');
  const result = head + (tail ? '.' + tail : '');
  return /^0(?:\.0*)?$/u.test(result) ? null : result;
}
/** Match a primary SKU's actual container size; never convert kilograms to litres. */
function matchesAllowedPackageSize(offer, entry) {
  const tracking = entry?.priceTracking;
  if (tracking?.packageSizeValue === undefined && tracking?.packageSizeUnits === undefined) return true;
  const expected = amount(tracking?.packageSizeValue);
  if (!expected || !Array.isArray(tracking.packageSizeUnits) || !tracking.packageSizeUnits.length
    || tracking.packageSizeUnits.length > 3
    || tracking.packageSizeUnits.some(value => typeof value !== 'string' || !['кг', 'л', 'м2'].includes(normalizeUnit(value)))) return false;
  const allowedUnits = tracking.packageSizeUnits.map(normalizeUnit);
  // Run after any independently proven source-unit conversion. The catalog
  // counts one physical container, not one kilogram/litre or an arbitrary pack.
  if (normalizeUnit(offer?.unit) !== 'шт' || typeof offer?.title !== 'string' || offer.title.length > 3000) return false;
  const title = offer.title.normalize('NFC');
  if (/(?:комплект|набор|(?:^|[^\p{L}])(?:или|либо|примерно|около)(?=$|[^\p{L}])|[≈~±+])/iu.test(title)
    || /\d+(?:[.,]\d+)?\s*[-–—/]\s*\d+(?:[.,]\d+)?\s*(?:кг|л|[мm][²2]|кв\.?\s*м\.?)(?=$|[^\p{L}])/iu.test(title)) return false;
  const pieces = [...title.matchAll(/(?<![\p{L}\d.,/-])(\d+)\s*(?:шт\.?|штук(?:а|и)?|канистр(?:а|ы)?|бан(?:ка|ки|ок)|рулон(?:а|ов|ы)?)(?=$|[^\p{L}])/giu)];
  if (pieces.some(match => amount(match[1]) !== '1')) return false;
  const sizes = [...title.matchAll(/(?<![\d.,/–—-])(\d+(?:[.,]\d+)?)\s*(кг|л|[мm][²2]|кв\.?\s*м\.?)(?=$|[^\p{L}\d])/giu)]
    .map(match => ({ value: amount(match[1]), unit: normalizeUnit(match[2]) }));
  const matches = sizes.filter(size => allowedUnits.includes(size.unit) && size.value === expected);
  if (!matches.length) return false;
  // Conflicting alternatives such as "5 кг и 10 кг" are not one proven SKU.
  return matches.some(match => sizes.filter(size => size.unit === match.unit).every(size => size.value === expected));
}

module.exports = { matchesAllowedPackageSize };
