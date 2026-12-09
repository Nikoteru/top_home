const { normalizeUnit, decimal } = require('./materialPricePolicy');

const SCALE = 10n ** 18n;
const number = '\\d+(?:[.,]\\d+)?';
const wood = /(?:^|[^\p{L}])(?:брус(?:ок)?|доска|рейка|вагонка|планкен|пиломатериал)(?=$|[^\p{L}])/iu;
const sheet = /(?:^|[^\p{L}])(?:фанера|осб|осп|osb|гипсокартон|гкл|гвл|цсп|дсп|двп)(?=$|[^\p{L}])/iu;
const packageLabel = /(?:^|[^\p{L}])(?:упаковк[аеи]|упак\.?|пачк[аеи]|мешок|мешке|рулон[ае]?)(?=$|[^\p{L}])/iu;
const ambiguous = /(?:^|[^\p{L}])(?:или|либо|примерно|около|ориентировочно)(?=$|[^\p{L}])|[≈~±]/iu;
const clean = value => String(value || '').normalize('NFC').trim();
function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }
function ratio(n, d = 1n) { const g = gcd(n, d); return { n: n / g, d: d / g }; }
function multiply(a, b) { return ratio(a.n * b.n, a.d * b.d); }
function inverse(a) { return ratio(a.d, a.n); }
function exact(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const fraction = value.match(/^(\d{1,100})\/(\d{1,100})$/u);
  if (fraction) return BigInt(fraction[1]) > 0n && BigInt(fraction[2]) > 0n ? ratio(BigInt(fraction[1]), BigInt(fraction[2])) : null;
  if (!/^\d{1,40}(?:[.,]\d{1,100})?$/u.test(value)) return null;
  const [whole, part = ''] = value.replace(',', '.').split('.');
  const n = BigInt(whole + part);
  return n > 0n ? ratio(n, 10n ** BigInt(part.length)) : null;
}
function exactText(value) {
  let d = value.d;
  while (d % 2n === 0n) d /= 2n;
  while (d % 5n === 0n) d /= 5n;
  if (d !== 1n) return `${value.n}/${value.d}`;
  let scale = 1n, digits = 0;
  while (scale % value.d) { scale *= 10n; digits++; }
  const text = (value.n * scale / value.d).toString().padStart(digits + 1, '0');
  return digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}`.replace(/0+$/u, '').replace(/\.$/u, '') : text;
}
function roundedPrice(value) {
  const cents = (value.n * 100n * 2n + value.d) / (value.d * 2n);
  if (cents <= 0n || cents > 100000000000000n) return null;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}
function unitKey(value) {
  const unit = normalizeUnit(value);
  if (/^(?:рул\.?|рулон|рулона|рулонов)$/u.test(unit)) return 'рулон';
  return unit;
}
function volumeUnit(value) {
  const key = unitKey(value);
  if (/^(?:л|литр|литра|литров)$/u.test(key)) return ratio(1n);
  if (/^(?:мл|миллилитр|миллилитра|миллилитров)$/u.test(key)) return ratio(1n, 1000n);
  const match = key.match(/^(\d+(?:[.,]\d+)?)(мл|л)$/u);
  const amount = match && exact(match[1]);
  return amount ? multiply(amount, ratio(1n, match[2] === 'мл' ? 1000n : 1n)) : null;
}
function declaredVolume(title) {
  const matches = [...title.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${number})\\s*(мл|л|литр(?:а|ов)?)(?=$|[^\\p{L}\\d])`, 'giu'))];
  if (matches.length !== 1) return null;
  const amount = exact(matches[0][1]);
  return amount ? multiply(amount, ratio(1n, matches[0][2].toLowerCase() === 'мл' ? 1000n : 1n)) : null;
}
function itemCounts(title) {
  return [...clean(title).matchAll(/(?<![\p{L}\d.,/–—-])(\d{1,9})\s*(?:шт\.?|штук(?:а|и)?|плит(?:а|ы)?|лист(?:а|ов)?)(?=$|[^\p{L}\d])/giu)]
    .map(match => BigInt(match[1]));
}
function packageCount(title) {
  const counts = itemCounts(title);
  if (/\d+\s*[-–—/]\s*\d+\s*(?:шт\.?|штук|плит|лист)|комплект|набор/iu.test(title)) return null;
  return counts.length === 1 && counts[0] > 0n && !ambiguous.test(title) ? counts[0] : null;
}
function sourcePackageCount(title) {
  const explicit = packageCount(title);
  if (itemCounts(title).length && !explicit) return null;
  if (!/(?:утеплитель|минвата|каменная вата|rockwool|роквул|роквел)/iu.test(title)) return explicit ? { count: explicit } : null;
  const dimensions = sourceGeometry(title);
  const coverage = [...title.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${number})\\s*(?:м[²2]|кв\\.?\\s*м\\.?)(?=$|[^\\p{L}\\d])`, 'giu'))];
  if (!dimensions || dimensions.length !== 3 || coverage.length !== 1) return explicit ? { count: explicit } : null;
  const faces = [...dimensions].sort((a, b) => decimal(a) < decimal(b) ? -1 : decimal(a) > decimal(b) ? 1 : 0).slice(-2);
  const area = product(faces, 1000000n);
  const covered = exact(coverage[0][1]);
  if (!covered) return null;
  const count = multiply(covered, inverse(area));
  if (count.d !== 1n || count.n > 999999999n || (explicit && count.n !== explicit)) return null;
  return { count: count.n, dimensions };
}
function targetPackageCount(entry) {
  const supplied = entry?.priceTracking?.packageQuantity;
  let configured = null;
  if (supplied !== undefined) {
    const text = typeof supplied === 'number' && Number.isSafeInteger(supplied) ? String(supplied) : supplied;
    if (typeof text !== 'string' || !/^[1-9]\d{0,8}$/u.test(text)) return null;
    configured = BigInt(text);
  }
  const titles = [entry?.title, entry?.priceTracking?.matchTitle].filter(title => typeof title === 'string' && packageLabel.test(title));
  const declared = titles.map(packageCount);
  if (declared.some(count => count === null) || (configured && declared.some(count => count !== configured))) return null;
  const count = configured || declared[0];
  return count && declared.every(value => value === count) ? count : null;
}
function canUnit(value) { return /^(?:банка|канистра|ведро|бутылка)$/u.test(unitKey(value)); }
function normalizeCoverage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![1, 2].includes(value.layers)) return null;
  const coverage = exact(value.m2PerLitre), litres = exact(value.litresPerSourceUnit);
  if (!coverage || !litres || coverage.n > coverage.d * 1000n || litres.n > litres.d * 10000n) return null;
  if (typeof value.sourceUrl !== 'string' || value.sourceUrl.length > 2000) return null;
  let url;
  try { url = new URL(value.sourceUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return { m2PerLitre: exactText(coverage), litresPerSourceUnit: exactText(litres), layers: value.layers, sourceUrl: url.href };
}
function coatingCoverage(offer, entry) {
  const settings = entry?.priceTracking;
  if (!settings || ![1, 2].includes(settings.coatingLayers)
    || !/(?:краска|масло|лак|грунтовка|эмаль)/iu.test([offer.title, entry.title, settings.matchTitle].join(' '))
    || /(?:комплект|набор|\d+\s*[-–—/]\s*\d+\s*(?:л|литр|шт))/iu.test(offer.title)
    || itemCounts(offer.title).some(count => count !== 1n)) return null;
  const nativeVolume = volumeUnit(offer.unit);
  // A published price per litre is already a source volume. For a can price,
  // its capacity must be present in the exact source SKU, never in WANTED.
  const litres = nativeVolume || (unitKey(offer.unit) === 'шт' || canUnit(offer.unit) ? declaredVolume(offer.title) : null);
  if (!litres) return null;
  return normalizeCoverage({ m2PerLitre: settings.coverageM2PerLitre,
    litresPerSourceUnit: exactText(litres), layers: settings.coatingLayers, sourceUrl: settings.coverageSourceUrl });
}

function normalizeMaterialPriceConversion(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!decimal(value.sourcePrice) || typeof value.sourceUnit !== 'string' || typeof value.targetUnit !== 'string'
    || !value.sourceUnit.trim() || !value.targetUnit.trim() || value.sourceUnit.length > 50 || value.targetUnit.length > 50
    || typeof value.formula !== 'string' || !value.formula.trim() || value.formula.length > 600) return null;
  const factor = exact(value.factor);
  const source = unitKey(value.sourceUnit), target = unitKey(value.targetUnit);
  const sourceVolume = volumeUnit(value.sourceUnit), targetVolume = volumeUnit(value.targetUnit);
  const coverage = value.coverage === undefined ? null : normalizeCoverage(value.coverage);
  if (value.coverage !== undefined && (!coverage || target !== 'м2'
    || !(sourceVolume || source === 'шт' || canUnit(source)))) return null;
  if (!factor || source === target || !((counted(source) && ['м2', 'м3', 'мп', 'кг'].includes(target))
    || (counted(target) && ['м2', 'м3', 'мп', 'кг'].includes(source))
    || (source === 'уп' && target === 'шт') || (source === 'шт' && target === 'уп') || (source === 'рулон' && target === 'шт')
    || (sourceVolume && (targetVolume || counted(target))) || (targetVolume && counted(source)) || coverage)) return null;
  if (source === 'рулон' && target === 'шт' && (factor.n !== factor.d || !exact(value.quantityPerSourceUnit)
    || exact(value.quantityPerSourceUnit).n !== exact(value.quantityPerSourceUnit).d)) return null;
  const result = { sourcePrice: exactText(exact(value.sourcePrice)), sourceUnit: value.sourceUnit.trim(), targetUnit: value.targetUnit.trim(),
    factor: exactText(factor), formula: value.formula.trim() };
  if (value.quantityPerSourceUnit !== undefined) {
    const quantity = exact(value.quantityPerSourceUnit);
    if (!quantity || quantity.n * factor.n !== quantity.d * factor.d) return null;
    result.quantityPerSourceUnit = exactText(quantity);
  }
  if (coverage) {
    const quantity = multiply(exact(coverage.m2PerLitre), exact(coverage.litresPerSourceUnit));
    if (!result.quantityPerSourceUnit || quantity.n * factor.n !== quantity.d * factor.d) return null;
    if (sourceVolume && (sourceVolume.n * exact(coverage.litresPerSourceUnit).d
      !== sourceVolume.d * exact(coverage.litresPerSourceUnit).n)) return null;
    result.coverage = coverage;
  }
  if (value.dimensionsMm !== undefined) {
    if (!Array.isArray(value.dimensionsMm) || value.dimensionsMm.length < 2 || value.dimensionsMm.length > 3
      || value.dimensionsMm.some(dimension => typeof dimension !== 'string' || !decimal(dimension))) return null;
    result.dimensionsMm = value.dimensionsMm.map(dimension => exactText(exact(dimension)));
  }
  if (value.evidenceQuote !== undefined) {
    if (typeof value.evidenceQuote !== 'string' || !value.evidenceQuote.trim() || value.evidenceQuote.length > 2000) return null;
    result.evidenceQuote = value.evidenceQuote.trim();
  }
  if (value.supplierUnit !== undefined) {
    if (typeof value.supplierUnit !== 'string' || !value.supplierUnit.trim() || value.supplierUnit.length > 50) return null;
    result.supplierUnit = value.supplierUnit.trim();
  }
  return result;
}

function sourceGeometry(title) {
  if (ambiguous.test(title) || new RegExp(`${number}\\s*[-–—/]\\s*${number}\\s*(?:мм|см|м|[xх×*])`, 'iu').test(title)) return null;
  if (new RegExp(`${number}(?:\\s*(?:мм)?\\s*[xх×*]\\s*${number}){3,}`, 'iu').test(title)) return null;
  if ([...title.matchAll(new RegExp(`${number}(?:\\s*(?:мм|см|м)?\\s*[xх×*]\\s*${number})+`, 'giu'))].length !== 1) return null;
  const chainPattern = new RegExp(`(?<![\\p{L}\\d.,xх×*/–—-])(${number}(?:\\s*(?:мм)?\\s*[xх×*]\\s*${number}){1,2})\\s*мм(?=$|[^\\p{L}\\d])`, 'giu');
  const groups = [...title.matchAll(chainPattern)];
  if (groups.length !== 1) return null;
  const group = groups[0];
  const dimensions = group[1].replace(/мм/giu, '').split(/\s*[xх×*]\s*/iu).map(value => value.trim());
  const rest = title.slice(0, group.index) + ' ' + title.slice(group.index + group[0].length);
  const remaining = [...rest.matchAll(new RegExp(`(?<![\\p{L}\\d.,])(${number})\\s*мм(?=$|[^\\p{L}\\d])`, 'giu'))];
  if (remaining.length === 1 && dimensions.length === 2 && sheet.test(title)) dimensions.unshift(remaining[0][1]);
  else if (remaining.length) return null;
  if (dimensions.some(value => !decimal(value))) return null;
  return dimensions.map(value => exactText(exact(value)));
}
function product(values, divisor) {
  return values.reduce((amount, value) => multiply(amount, exact(value)), ratio(1n, divisor));
}
function geometricQuantity(title, target) {
  const dimensions = sourceGeometry(title);
  if (!dimensions) return null;
  if (target === 'м3' && dimensions.length === 3 && (wood.test(title) || sheet.test(title))) {
    return { quantity: product(dimensions, 1000000000n), dimensions };
  }
  if (target === 'м2' && sheet.test(title)) {
    const faces = [...dimensions].sort((a, b) => {
      const left = decimal(a), right = decimal(b);
      return left < right ? -1 : left > right ? 1 : 0;
    }).slice(-2);
    return { quantity: product(faces, 1000000n), dimensions };
  }
  if (target === 'мп' && wood.test(title) && dimensions.length === 3) {
    return { quantity: product([dimensions[2]], 1000n), dimensions };
  }
  return null;
}
function explicitQuantity(title, target, countedUnit) {
  if (ambiguous.test(title)) return null;
  const suffix = target === 'м2' ? '(?:м[²2]|кв\\.?\\s*м\\.?)' : target === 'кг' ? '(?:кг|kg)' : null;
  if (suffix) {
    const matches = [...title.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${number})\\s*${suffix}(?=$|[^\\p{L}\\d])`, 'giu'))];
    // Surface coverage of a liquid coating is a consumption claim, not package
    // content. A named roll/pack (or one explicitly labelled item) is required.
    if (matches.length !== 1 || (target === 'м2' && countedUnit === 'шт' && !packageLabel.test(title))) return null;
    if (/(?:краска|масло|лак|грунтовка|эмаль|расход|покрывает)/iu.test(title)) return null;
    const quantity = exact(matches[0][1]);
    return quantity && { quantity };
  }
  if (target === 'мп') {
    const matches = [...title.matchAll(new RegExp(`(?:длина|длиной|length|L\\s*=)\\s*:?\\s*(${number})\\s*(мм|см|м)(?=$|[^\\p{L}\\d])`, 'giu'))];
    if (matches.length !== 1) return null;
    const quantity = exact(matches[0][1]);
    const divisor = matches[0][2].toLowerCase() === 'мм' ? 1000n : matches[0][2].toLowerCase() === 'см' ? 100n : 1n;
    return quantity && { quantity: multiply(quantity, ratio(1n, divisor)) };
  }
  return null;
}
function counted(unit) { return ['шт', 'уп', 'рулон'].includes(unit); }
function logicalRoll(offer) {
  return /^рулон$/iu.test(clean(offer.sourcePackage?.description || offer.sourcePackage?.desc));
}
function onePhysicalRoll(offer) {
  const title = clean(offer.title);
  if (!/(?:^|[^\p{L}])рулон(?:а|е)?(?=$|[^\p{L}])/iu.test(title)
    && !logicalRoll(offer)) return false;
  if (/(?:комплект|набор|(?:^|[^\p{L}])(?:или|либо)(?=$|[^\p{L}])|[≈~±+])/iu.test(title)
    || /\d+(?:[.,]\d+)?\s*[-–—/]\s*\d+(?:[.,]\d+)?\s*(?:рулон|шт|м[²2])/iu.test(title)) return false;
  const counts = [...title.matchAll(/(?<![\p{L}\d.,/-])(\d+)\s*(?:рулон(?:а|ов|ы)?|шт\.?|штук(?:а|и)?)(?=$|[^\p{L}])/giu)];
  if (counts.some(match => match[1].replace(/^0+(?=\d)/u, '') !== '1')) return false;
  const packageCount = offer.sourcePackage?.count;
  if (packageCount !== undefined && !/^1(?:\s*шт\.?)?$/iu.test(String(packageCount).trim())) return false;
  const attributeCount = offer.evidenceAttributes?.physicalItemCount;
  if (attributeCount !== undefined && attributeCount !== '1' && attributeCount !== 1) return false;
  return true;
}

function convertedOffer(offer, unit, quantity, dimensions, coverage) {
  const factor = inverse(quantity);
  const price = roundedPrice(multiply(ratio(decimal(offer.price), SCALE), factor));
  if (!price) return null;
  const sourcePrice = exactText(exact(offer.price));
  const quantityText = exactText(quantity);
  const conversion = normalizeMaterialPriceConversion({ sourcePrice, sourceUnit: offer.unit, targetUnit: unit.value,
    factor: exactText(factor), quantityPerSourceUnit: quantityText,
    formula: coverage ? `${sourcePrice} / (${coverage.litresPerSourceUnit} × ${coverage.m2PerLitre}) = ${price}`
      : `${sourcePrice} / ${quantityText.includes('/') ? `(${quantityText})` : quantityText} = ${price}`,
    ...(coverage ? { coverage } : {}),
    ...(dimensions ? { dimensionsMm: dimensions } : {}),
    ...(typeof offer.evidenceQuote === 'string' && offer.evidenceQuote.trim() ? { evidenceQuote: offer.evidenceQuote } : {}) });
  return conversion ? { ...offer, price, unit: unit.value, conversion } : null;
}

function convertMaterialPriceOffer(offer, entry, unit) {
  if (!offer || typeof offer !== 'object') return null;
  const source = unitKey(offer.unit), target = unitKey(unit?.value);
  if (!source || !target) return null;
  // "шт" always means one physical item. A retail pack count cannot silently
  // retain its package price under the piece unit, even on a same-unit path.
  if (source === 'шт' && itemCounts(offer.title).some(count => count !== 1n)) return null;
  if (source === 'шт' && sourcePackageCount(clean(offer.title))?.count > 1n) return null;
  if (source === 'уп' && target === 'уп') {
    const targetCountPresent = entry?.priceTracking?.packageQuantity !== undefined
      || [entry?.title, entry?.priceTracking?.matchTitle].some(title => typeof title === 'string'
        && packageLabel.test(title) && itemCounts(title).length > 0);
    if (targetCountPresent) {
      const expected = targetPackageCount(entry), proof = sourcePackageCount(clean(offer.title));
      if (!expected || !proof || proof.count !== expected) return null;
    }
  }
  if (source === target) return offer;
  if (offer.verified !== true || offer.conversion || !decimal(offer.price) || typeof offer.title !== 'string') return null;
  const title = clean(offer.title);
  if (!title || title.length > 3000 || ambiguous.test(title)) return null;
  if (target === 'м2') {
    const coverage = coatingCoverage(offer, entry);
    if (coverage) return convertedOffer(offer, unit,
      multiply(exact(coverage.litresPerSourceUnit), exact(coverage.m2PerLitre)), undefined, coverage);
  }
  if (target === 'шт' && (source === 'рулон' || source === 'уп' && logicalRoll(offer))) {
    return onePhysicalRoll(offer) ? convertedOffer(offer, unit, ratio(1n)) : null;
  }
  if (source === 'уп' && target === 'шт') {
    const proof = sourcePackageCount(title);
    return proof ? convertedOffer(offer, unit, ratio(proof.count), proof.dimensions) : null;
  }
  if (source === 'шт' && target === 'уп') {
    const count = targetPackageCount(entry);
    return count ? convertedOffer(offer, unit, ratio(1n, count)) : null;
  }
  const sourceVolume = volumeUnit(offer.unit), targetVolume = volumeUnit(unit.value);
  if (sourceVolume || targetVolume) {
    let quantity;
    if (sourceVolume && targetVolume) quantity = multiply(sourceVolume, inverse(targetVolume));
    else {
      const countUnit = sourceVolume ? target : source;
      if (!counted(countUnit) || /(?:\d+\s*(?:шт\.?|листов?|мешков|рулонов|упаковок)|комплект)/iu.test(title)) return null;
      const content = declaredVolume(title);
      if (!content) return null;
      quantity = sourceVolume ? multiply(sourceVolume, inverse(content)) : multiply(content, inverse(targetVolume));
    }
    return convertedOffer(offer, unit, quantity);
  }
  const direct = counted(source) && ['м2', 'м3', 'мп', 'кг'].includes(target);
  const reverse = counted(target) && ['м2', 'м3', 'мп', 'кг'].includes(source);
  if (!direct && !reverse) return null;
  const countUnit = direct ? source : target, measureUnit = direct ? target : source;
  // A geometry is one item, never a package of an unspecified number of items.
  let proof = countUnit === 'шт' && !packageLabel.test(title) ? geometricQuantity(title, measureUnit) : null;
  if (proof && ['м2', 'м3'].includes(measureUnit)) {
    const suffix = measureUnit === 'м2' ? '(?:м[²2]|кв\\.?\\s*м\\.?)' : '(?:м[³3]|куб\\.?\\s*м\\.?)';
    const declared = [...title.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${number})\\s*${suffix}(?=$|[^\\p{L}\\d])`, 'giu'))];
    if (declared.some(match => { const quantity = exact(match[1]); return !quantity || quantity.n * proof.quantity.d !== quantity.d * proof.quantity.n; })) return null;
  }
  if (!proof) proof = explicitQuantity(title, measureUnit, countUnit);
  if (!proof) return null;
  if (reverse && countUnit !== 'шт' && !packageLabel.test(title)) return null;
  if (countUnit === 'шт' && /(?:\d+\s*(?:шт\.?|листов?|мешков|рулонов|упаковок)|комплект)/iu.test(title)) return null;
  const quantity = direct ? proof.quantity : inverse(proof.quantity);
  return convertedOffer(offer, unit, quantity, proof.dimensions);
}

module.exports = { convertMaterialPriceOffer, normalizeMaterialPriceConversion };
