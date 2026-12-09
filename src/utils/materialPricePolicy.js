const SCALE = 10n ** 18n;
const aliases = new Map([
  ['м²', 'м2'], ['квм', 'м2'], ['кв.м', 'м2'], ['m2', 'м2'],
  ['м³', 'м3'], ['кубм', 'м3'], ['куб.м', 'м3'], ['m3', 'м3'],
  ['штука', 'шт'], ['штук', 'шт'], ['шт.', 'шт'],
  ['лист', 'шт'], ['листа', 'шт'], ['листов', 'шт'],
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
const woodTitle = /(?:^|[^\p{L}])(?:брус(?:ок|ки|а|ья)?|доск(?:а|и|у|ой|е)|рейк(?:а|и)|вагонка|планкен|пиломатериал(?:ы)?)(?=$|[^\p{L}])/iu;
const osbTitle = /(?:^|[^\p{L}])(?:осб|осп|osb)(?=$|[^\p{L}])/iu;
const scandicTitle = /(?:^|[^\p{L}])(?:лайт\s*баттс\s+скандик|light\s+batts\s+scandic)(?=$|[^\p{L}])/iu;
const izospanSeriesPattern = /(?<![\p{L}])изоспан\s*[-–—]?\s*(ам|am|aм|аm|а|a|в|b)(?=$|[^\p{L}\d])/giu;
function izospanSeries(value) {
  const found = String(value || '').matchAll(new RegExp(izospanSeriesPattern));
  const series = [...found].map(match => match[1].toLowerCase().replaceAll('а', 'a').replaceAll('м', 'm').replaceAll('в', 'b'));
  return series.length === 1 ? series[0] : '';
}
function isTimberProduct(value) {
  const title = String(value || '').normalize('NFC');
  const firstWoodWord = woodTitle.exec(title);
  if (!firstWoodWord) return false;
  // In "опора бруса" the timber is the supported object, not the product.
  // Restrict this distinction to nouns preceding the first timber noun so a
  // real board "для опоры" keeps its dimensions and treatment requirements.
  const prefix = title.slice(0, firstWoodWord.index);
  if (/(?:^|[^\p{L}])(?:для|под|по|на)\s*$/iu.test(prefix)) return false;
  return !/(?:^|[^\p{L}])(?:опор(?:а|ы|у|ой|е)|держател(?:ь|и|я)|кронштейн(?:ы|а)?|креп[её]ж(?:и|а)?|подвес(?:ы|а)?|башмак(?:и|а)?|угол(?:ок|ки|ка)|соединител(?:ь|и|я)|саморез(?:ы|а)?|шуруп(?:ы|а)?|антисептик(?:и|а)?|краск(?:а|и|ой)|масл(?:о|а)|лак(?:и|а)?|пропитк(?:а|и)|грунтовк(?:а|и)|эмал(?:ь|и)|герметик(?:и|а)?|кле(?:й|я|и))(?=$|[^\p{L}])/iu.test(prefix);
}
const dimensionNumber = '\\d+(?:[.,]\\d+)?';
const dimensionsPattern = `${dimensionNumber}(?:\\s*[xх×*]\\s*${dimensionNumber})+`;
const gradeWords = [
  ['перв(?:ый|ого|ому|ым|ом)', '1'], ['втор(?:ой|ого|ому|ым|ом)', '2'],
  ['трет(?:ий|ьего|ьему|ьим|ьем)', '3'], ['четверт(?:ый|ого|ому|ым|ом)', '4'],
  ['пят(?:ый|ого|ому|ым|ом)', '5'],
];
const gradeValue = '(?:\\d+(?:[.,]\\d+)?(?:\\s*[/–—-]\\s*\\d+(?:[.,]\\d+)?)*|экстра|прима|[абвсabc]{1,3}(?:/[абвсabc]{1,3})?)';
function numericText(value) {
  return value.replace(',', '.').replace(/^0+(?=\d)/u, '').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '');
}
function canonicalDimensions(value, orientWood, orientSheet) {
  return value.replace(new RegExp(dimensionsPattern, 'giu'), chain => {
    const parts = chain.split(/\s*[xх×*]\s*/iu).map(numericText);
    // A timber section may be turned on its side; its length is always third.
    // Known rectangular sheets/slabs retain all three measurements. Other
    // products keep axis order; timber length remains the third measurement.
    if (orientSheet && parts.length === 3) {
      parts.sort((left, right) => {
        const a = decimal(left);
        const b = decimal(right);
        return a !== null && b !== null ? a < b ? -1 : a > b ? 1 : 0 : left.localeCompare(right);
      });
    } else if (orientWood && (parts.length === 2 || parts.length === 3)) {
      const left = decimal(parts[0]);
      const right = decimal(parts[1]);
      if (left !== null && right !== null && left > right) [parts[0], parts[1]] = [parts[1], parts[0]];
    }
    return parts.join('х');
  });
}
function semanticTitle(value, orientWood = false, orientOsb = false) {
  // Normalize separators first so a trailing dimension in "50 х 100 сорт 1"
  // cannot be mistaken for a grade preceding the word сорт.
  let title = canonicalDimensions(String(value || '').normalize('NFC'), orientWood, orientOsb);
  if (/(?<![\p{L}])опора\s+бруса(?=$|[^\p{L}])/iu.test(title)) {
    if (/(?<![\p{L}])опора\s+бруса\s+(?:открытая|раскрытая)(?=$|[^\p{L}])/iu.test(title)) {
      title = title.replace(/(?<![\p{L}])раскрытая(?=$|[^\p{L}])/giu, 'открытая')
        .replace(/\(\s*опора\s+открытая\s*\)/giu, ' ');
    }
    title = title.replace(/(?<![\p{L}])(?:сталь|стальн(?:ая|ой|ые|ую))(?=$|[^\p{L}])/giu, 'стальная');
  }
  if (isTimberProduct(title)) {
    title = title.replace(/(?<![\p{L}])имитация\s+брус(?=$|[^\p{L}])/giu, 'имитация бруса')
      .replace(/(?<![\p{L}])(?:[аa]\s*\/\s*[бвb]|[аa][бвb])(?=$|[^\p{L}])/giu, (grade, offset, source) => {
        const alreadyLabelled = /сорт\s*$/iu.test(source.slice(0, offset)) || /^\s+сорт(?=$|[^\p{L}])/iu.test(source.slice(offset + grade.length));
        return alreadyLabelled ? 'AB' : 'AB сорт';
      });
  }
  for (const [word, grade] of gradeWords) {
    title = title.replace(new RegExp(`(?<![\\p{L}\\d])(?:из\\s+)?${word}\\s+сорт(?:а|у|ом|е)?(?:\\s+древесины)?(?=$|[^\\p{L}])`, 'giu'), `${grade} сорт`);
  }
  title = title
    .replace(new RegExp(`(?<![\\p{L}\\d.,×*])(?:(?:из\\s+)?(${gradeValue})(?:-?(?:й|ый|ой|го))?\\s+сорт(?:а|у|ом|е)?(?:\\s+древесины)?|сорт(?:а|у|ом|е)?\\s+(${gradeValue}))(?=$|[^\\p{L}\\d])`, 'giu'), (_, before, after) => `${(before || after).replace(/\s+/gu, '')} сорт`)
    .replace(/(?<![\p{L}])строган(?:н?(?:ая|ый|ое|ые|ой|ого|ую|ых))?(?=$|[^\p{L}])/giu, 'строг.')
    .replace(/(?<![\p{L}])сух(?:ая|ой|ое|ие|ого|ую|их)?\.?(?=$|[^\p{L}])/giu, 'сух.')
    .replace(/(?<![\p{L}])кв\.?\s*м\.?(?=$|[^\p{L}])/giu, 'м²')
    .replace(/(?<![\p{L}])куб\.?\s*м\.?(?=$|[^\p{L}])/giu, 'м³')
    .replace(/(?<![\p{L}])(?:осб|осп|osb)\s*-?\s*(\d+)?(?=$|[^\p{L}\d])/giu, (_, grade) => grade ? `OSB ${grade}` : 'OSB');
  if (scandicTitle.test(title)) {
    title = title.replace(/(?<![\p{L}])(?:rockwool|роквул)(?=$|[^\p{L}])/giu, 'Роквул')
      .replace(/(?<![\p{L}])(?:лайт\s*баттс\s+скандик|light\s+batts\s+scandic)(?=$|[^\p{L}])/giu, 'Лайт Баттс Скандик');
  }
  title = title.replace(izospanSeriesPattern, (_, series) => 'Изоспан ' + series.toUpperCase().replaceAll('А', 'A').replaceAll('М', 'M').replaceAll('В', 'B'));
  // The missing separator here is unambiguous only for a timber section and
  // an explicitly labelled length. Never join a package count to dimensions.
  if (isTimberProduct(title)) {
    title = title.replace(new RegExp(`(${dimensionNumber}\\s*[xх×*]\\s*${dimensionNumber})\\s+(${dimensionNumber})\\s*мм(?=$|[^\\p{L}])`, 'giu'), '$1х$2 мм');
  }
  if (orientWood) {
    // The catalog's deck board already states thickness and width. A labelled
    // section is equivalent to T×W, without filling an omitted board length.
    title = title
      .replace(new RegExp(`(?<![\\p{L}])толщин(?:а|ой)\\s+(${dimensionNumber})\\s*мм\\s+ширин(?:а|ой)\\s+(${dimensionNumber})\\s*мм(?=$|[^\\p{L}])`, 'giu'), '$1х$2 мм')
      .replace(new RegExp(`(?<![\\p{L}])ширин(?:а|ой)\\s+(${dimensionNumber})\\s*мм\\s+толщин(?:а|ой)\\s+(${dimensionNumber})\\s*мм(?=$|[^\\p{L}])`, 'giu'), '$2х$1 мм')
      .replace(/(?<![\p{L}])терраская(?=$|[^\p{L}])/giu, 'террасная');
  }
  if (orientOsb) {
    // OSB may label thickness separately from the face dimensions. All three
    // measurements must explicitly use mm; package counts and cm stay separate.
    const pair = `${dimensionNumber}\\s*[xх×*]\\s*${dimensionNumber}`;
    title = title
      .replace(new RegExp(`(?<![\\p{L}\\d.,])(${dimensionNumber})\\s*мм\\s+(${pair})\\s*мм(?=$|[^\\p{L}\\d])`, 'giu'), '$1х$2 мм')
      .replace(new RegExp(`(?<![\\p{L}\\d.,])(${pair})\\s*мм\\s+(${dimensionNumber})\\s*мм(?=$|[^\\p{L}\\d])`, 'giu'), '$1х$2 мм');
  }
  return canonicalDimensions(title, orientWood, orientOsb)
    .replace(/(?<=\d)\s*мм(?=$|[^\p{L}])/giu, ' мм')
    .replace(/\s+/gu, ' ').trim();
}
// Only known construction roles are removable notes. Unknown words, numbers,
// brands, moisture, treatment, grades and packaging remain part of identity.
const roleWords = /^(?:для|при|используется|используют|как|доска|устройства|устройстве|монтажа|монтаже|строительства|строительстве|изготовления|основания|фундамента|лаг|лаги|балок|балки|пола|полов|пол|потолки|потолков|стен|стены|каркасных|стропило|стропил|стропильной|системы|обвязка|обрешетка|обрешетки|обналичка|обналички|окон|откосы|откосов|контр|контробрешетка|контробрешетки|снизу|сверху|чернового|черного|первый|второй|этаж|этажа|карнизы|и)$/u;
function usageNote(value, wood) {
  const text = normalized(value).trim();
  if (!text || /[\d%/]/u.test(text)) return false;
  if (!wood && !/^(?:для|при)\s/u.test(text)) return false;
  const words = text.match(/[\p{L}]+/gu) || [];
  return words.length > 0 && words.every(word => roleWords.test(word));
}
function derivedMatchTitle(value) {
  let title = String(value || '').normalize('NFC');
  const wood = isTimberProduct(title);
  title = title.replace(/\(([^()]*)\)/gu, (note, content) => usageNote(content, wood) ? ' ' : note);
  if (wood) {
    title = title.replace(/(?<![\p{L}])(?:для|используется\s+как)\s+[^()]+$/giu, note => usageNote(note, true) ? ' ' : note)
      .replace(/(?<![\p{L}])черно(?:го|вого)\s+пола(?=$|[^\p{L}])/giu, ' ');
  }
  // These trailing location labels accompany an otherwise specified insulation
  // SKU in the Excel catalog; product names and application specifications stay.
  if (/утеплитель/iu.test(title)) title = title.replace(/\s+(?:стены|полы\s+потолки)\s*$/iu, '');
  title = semanticTitle(title, wood, osbTitle.test(title))
    .replace(/(?<![\p{L}])(?:размером|размерами|сечением)\s+(?=\d)/giu, '')
    .replace(/(?<![\p{L}])относящ(?:ийся|аяся|ееся|иеся)\s+к\s+(?=\d+(?:[./-]\d+)?\s+сорт)/giu, '')
    .replace(/(?<!\d)[,;]\s*(?=\d|строг\.|сух\.)/giu, ' ')
    .replace(/\s+/gu, ' ').trim();
  return title;
}
function productTerms(value, excludeDimensions = false) {
  let text = normalized(value).replaceAll('м²', 'м2').replaceAll('м³', 'м3').replace(/(?<=\d)\s*[xх×*]\s*(?=\d)/gu, 'x')
    .replace(new RegExp(`(${dimensionsPattern})\\s*мм(?=$|[^\\p{L}])`, 'giu'), '$1');
  if (excludeDimensions) text = text.replace(new RegExp(`${dimensionsPattern}(?:\\s*(?:мм|см|м)(?=$|[^\\p{L}\\d]))?`, 'gu'), ' ');
  const ignore = new Set(['для', 'или', 'при', 'под', 'над', 'из', 'материал', 'материалы', 'купить', 'поставка', 'руб']);
  if (osbTitle.test(text)) ignore.add('плита');
  if (scandicTitle.test(text)) ignore.add('утеплитель');
  const filmSeries = izospanSeries(text);
  if (filmSeries) {
    for (const word of ['мембрана', 'пленка']) ignore.add(word);
    if (filmSeries === 'b') for (const word of ['пароизоляция', 'пароизоляционная', 'паробарьер']) ignore.add(word);
  }
  return [...new Set((text.match(/\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)*|[а-яa-z]+\d+(?:[.-]\d+)*|[а-яa-z]{2,}/gu) || [])
    .map(term => /^\d+(?:\.\d+)?$/u.test(term) ? numericText(term) : term))].filter(term => !ignore.has(term));
}
function grades(value) {
  const title = normalized(value);
  const explicit = [...title.matchAll(new RegExp(`(?<![\\p{L}\\d])(${gradeValue})\\s+сорт(?=$|[^\\p{L}\\d])`, 'gu'))].map(match => match[1]);
  const osb = [...title.matchAll(/(?<![\p{L}])osb\s+(\d+(?:\.\d+)?(?:[/–—-]\d+(?:\.\d+)?)?)(?=$|[^\p{L}\d])/gu)].map(match => `osb:${match[1]}`);
  return [...new Set([...explicit, ...osb])];
}
function dimensions(value) {
  return [...new Set(normalized(value).match(new RegExp(dimensionsPattern, 'gu')) || [])];
}
function dimensionUnits(value) {
  return [...normalized(value).matchAll(new RegExp(`(${dimensionsPattern})\\s*(мм|см|м)?(?=$|[^\\p{L}])`, 'gu'))]
    .map(match => ({ size: match[1], unit: match[2] || '' }));
}
function sizeMatches(required, actual, wood) {
  if (required === actual) return true;
  const section = required.split('х');
  const dimensions = actual.split('х');
  // A section-only catalog entry does not constrain length. A specified length
  // always remains required, and no length is added to the catalog identity.
  return wood && section.length === 2 && dimensions.length === 3 && section.every((value, index) => value === dimensions[index]);
}
function quantities(value) {
  const pattern = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(кв\.?\s*м\.?|м[²³23]|мм|см|кг|мл|шт\.?|уп(?:ак)?\.?|л|м|г|%)(?=$|[^\p{L}\d])/giu;
  // Dimensions are checked separately, including their optional length unit.
  return [...normalized(value).replace(new RegExp(`${dimensionsPattern}\\s*(?:мм|см|м)?`, 'gu'), ' ').matchAll(pattern)]
    .map(match => `${numericText(match[1])}:${normalizeUnit(match[2])}`);
}
function termMatches(required, actual) {
  if (required === actual) return true;
  // Inflected Russian adjectives are equivalent, arbitrary six-letter brand
  // prefixes are not (e.g. Скандик and Скандинавия are different identities).
  const adjective = /^([а-я]{5,})(?:ыми|ими|ого|его|ому|ему|ая|яя|ой|ый|ий|ое|ее|ые|ие|ую|юю|ых|их|ым|им)$/u;
  const a = required.match(adjective);
  const b = actual.match(adjective);
  return Boolean(a && b && a[1] === b[1]);
}
function thinRectangularStock(value) {
  if (!isTimberProduct(value) || /имитац|профил|клеен|террас|половая|паркет|вагон|планкен/iu.test(value)) return false;
  if (!/(?:^|[^\p{L}])(?:брус(?:ок)?|доска)(?=$|[^\p{L}])/iu.test(value)) return false;
  const sizes = dimensions(value);
  if (sizes.length !== 1 || sizes[0].split('х').length !== 3) return false;
  const [thickness, width] = sizes[0].split('х').map(decimal);
  return thickness !== null && width !== null && thickness < 100n * SCALE && width > 2n * thickness;
}
function stockNoun(value) {
  return value.replace(/(?<![\p{L}])(?:брус(?:ок)?|доска)(?=$|[^\p{L}])/giu, 'доска');
}
function titleMatches(wanted, actual) {
  const orientWood = isTimberProduct(wanted) && isTimberProduct(actual);
  const orientOsb = osbTitle.test(String(wanted || '')) && osbTitle.test(String(actual || ''));
  const orientSlab = scandicTitle.test(String(wanted || '')) && scandicTitle.test(String(actual || ''));
  const requiredTitle = canonicalDimensions(semanticTitle(wanted, orientWood, orientOsb), orientWood, orientSlab);
  const actualTitle = canonicalDimensions(semanticTitle(actual, orientWood, orientOsb), orientWood, orientSlab);
  const requiredFilmSeries = izospanSeries(requiredTitle);
  if (requiredFilmSeries && requiredFilmSeries !== izospanSeries(actualTitle)) return false;
  if (requiredFilmSeries && /(?<![\p{L}])аналог(?:ичный|и|а)?(?=$|[^\p{L}])/iu.test(actualTitle)
    && !/(?<![\p{L}])аналог(?:ичный|и|а)?(?=$|[^\p{L}])/iu.test(requiredTitle)) return false;
  const requiredGrades = grades(requiredTitle);
  const actualGrades = grades(actualTitle);
  if (requiredGrades.length && (requiredGrades.length !== actualGrades.length || requiredGrades.some(grade => !actualGrades.includes(grade)))) return false;
  const requiredDimensions = dimensions(requiredTitle);
  const actualDimensions = dimensions(actualTitle);
  if (requiredDimensions.length && (requiredDimensions.length !== actualDimensions.length
    || requiredDimensions.some(size => !actualDimensions.some(actualSize => sizeMatches(size, actualSize, orientWood))))) return false;
  if (dimensionUnits(requiredTitle).some(requiredSize => dimensionUnits(actualTitle).some(actualSize =>
    sizeMatches(requiredSize.size, actualSize.size, orientWood) && actualSize.unit && requiredSize.unit && actualSize.unit !== requiredSize.unit))) return false;
  // Dimension groups have already passed the physical checks. Requiring a 2-D
  // token to equal a 3-D token here would incorrectly reimpose an unknown length.
  // The Excel names two board-shaped stocks "брус/брусок". Only a complete,
  // thin rectangular stock section permits that commercial noun difference;
  // the dimensions, grade, species and processing checks remain mandatory.
  const equivalentStock = orientWood && thinRectangularStock(requiredTitle) && thinRectangularStock(actualTitle);
  const required = productTerms(equivalentStock ? stockNoun(requiredTitle) : requiredTitle, requiredDimensions.length > 0);
  const found = productTerms(equivalentStock ? stockNoun(actualTitle) : actualTitle, requiredDimensions.length > 0);
  if (!required.length || !found.length) return false;
  const actualQuantities = quantities(actualTitle);
  if (quantities(requiredTitle).some(quantity => !actualQuantities.includes(quantity))) return false;
  const negatedTerms = title => [...normalized(title).matchAll(/(?:^|[^\p{L}])(?:не|без)\s+([а-я]+)/gu)].map(match => match[1]);
  const requiredNegations = negatedTerms(requiredTitle);
  if (negatedTerms(actualTitle).some(term => required.some(requiredTerm => termMatches(requiredTerm, term))
    && !requiredNegations.some(requiredTerm => termMatches(requiredTerm, term)))) return false;
  return required.every(term => found.some(word => termMatches(term, word)));
}
function materialMatchTitle(entry) {
  const curated = entry?.priceTracking?.matchTitle;
  return typeof curated === 'string' && curated.trim() ? curated.trim() : derivedMatchTitle(entry?.title);
}
function materialPriceEligibilityIssue(entry, unit) {
  const wantedUnit = normalizeUnit(unit?.value);
  if (!wantedUnit || ['-', '—', '–', 'н/д'].includes(wantedUnit)) {
    return 'Не задана точная единица измерения материала; проверьте единицу в справочнике.';
  }
  const title = normalized(materialMatchTitle(entry)).trim().replace(/\s+/gu, ' ');
  if (!title) return 'Не задан точный товар для сопоставления цены.';
  if (wantedUnit === 'шт' && isTimberProduct(title) && dimensions(title).some(size => size.split('х').length === 2)) {
    return 'Нужна длина пиломатериала: при цене за штуку одного сечения недостаточно для сопоставления товара.';
  }
  // These catalog labels describe unspecified materials or project bundles.
  // Punctuation and conjunctions are not reliable signs of a composite SKU.
  if (/^(?:расх\.?\s*материалы|расходные материалы|расходный матреиалы)(?:\.?$|\s*[:;])/u.test(title)
    || /^(?:материалы|прочие(?: материалы)?|материал под лестницу|подоконники)\.?$/u.test(title)
    || /^(?:комплект|комплет)(?:\s*[:;]|\s+(?:материалов|окон|кровельного покрытия)(?:\s|[.:,;(-]|$))/u.test(title)) {
    return 'Составная или неопределённая позиция: укажите один точный товар со всеми характеристиками для сопоставления цены либо оцените позицию вручную.';
  }
  const coverage = entry?.priceTracking?.coverageM2PerLitre;
  const layers = entry?.priceTracking?.coatingLayers;
  let validCoverageSource = false;
  try { const url = new URL(entry?.priceTracking?.coverageSourceUrl); validCoverageSource = url.protocol === 'https:' && !url.username && !url.password; } catch { /* Missing technical data is not a conversion basis. */ }
  const explicitCoatingCoverage = typeof coverage === 'string' && /^\d+(?:\.\d{1,6})?$/u.test(coverage)
    && Number(coverage) > 0 && Number(coverage) <= 1000 && [1, 2].includes(layers) && validCoverageSource;
  if (wantedUnit === 'м2' && !isTimberProduct(title) && !explicitCoatingCoverage
    && /(?:^|[^\p{L}])(?:краска|масло|лак|грунтовка|эмаль)(?=$|[^\p{L}])/u.test(title)) {
    return 'Нужна проверка единицы измерения: покрытие задано в м²; укажите точную товарную единицу или фасовку без пересчета площади в объем.';
  }
  if (/(?:размер|сорт|марка|модель|толщина|длина|сечение|плотность)\s+(?:по\s+проекту|на\s+выбор|не\s+(?:указан[аы]?|задан[аы]?))/u.test(title)
    || /(?:^|\s)(?:или|либо|на выбор)(?:\s|$)/u.test(title)) {
    return 'Неоднозначные характеристики материала: уточните один размер, сорт и исполнение товара; автоматический выбор варианта невозможен.';
  }
  if ((isTimberProduct(title) && entry?.priceTracking?.allowAnyDimensions !== true && !new RegExp(dimensionsPattern, 'u').test(title))
    || /^(?:утеплитель|цемент|фанера|osb(?: плита)?|гидроизоляция|пароизоляция|краска|крепеж)\.?$/u.test(title)) {
    return 'Не заданы характеристики материала для точного сопоставления: укажите размер или конкретную марку товара.';
  }
  return '';
}
function selectMaterialPrice({ entry, unit, offers = [], settings = {} }) {
  const skip = reason => ({ status: 'skipped', reason, offers: valid.map(({ amount, ...offer }) => offer) });
  const valid = [];
  if (entry.type !== 'material' || entry.archived || entry.priceTracking?.enabled === false) return skip('Автообновление для этой позиции отключено.');
  const eligibilityIssue = materialPriceEligibilityIssue(entry, unit);
  if (eligibilityIssue) return skip(eligibilityIssue);
  const wantedUnit = normalizeUnit(unit?.value);
  const seen = new Set();
  for (const offer of offers.slice(0, 30)) {
    if (!require('./materialPricePackageSize').matchesAllowedPackageSize(offer, entry)) continue;
    const key = supplierKey(offer.url);
    const amount = decimal(offer.price);
    // Unknown tax treatment is usable only for a verified, exact retail price.
    // Sources/adapters derive this marker from native product/price facts; a
    // model's claim or an explicitly tax-exclusive price cannot set this flag.
    const acceptedTax = offer.vatIncluded === true || offer.vatIncluded === null
      && offer.retailPrice === true && offer.taxStatus === 'not-stated';
    if (!key || !amount || amount > 1000000000000n * SCALE || offer.verified !== true || offer.match !== true
      || offer.inStock !== true || !acceptedTax || offer.condition !== 'new' || offer.priceKind !== 'exact'
      || normalizeUnit(offer.unit) !== wantedUnit || !/моск(?:ва|ве|вы|ву|овск)/iu.test(offer.region || '')
      || !titleMatches(materialMatchTitle(entry), offer.title) || typeof offer.evidenceQuote !== 'string' || !offer.evidenceQuote.trim()) continue;
    const existing = valid.find(item => item.supplierKey === key);
    if (existing && existing.amount <= amount) continue;
    if (existing) valid.splice(valid.indexOf(existing), 1);
    valid.push({ ...offer, price: priceString(offer.price), supplierKey: key, amount });
    seen.add(key);
  }
  const minimum = Number.isSafeInteger(settings.minSources) ? Math.max(1, settings.minSources) : 2;
  if (seen.size < minimum) return skip(`Недостаточно сопоставимых предложений: ${seen.size}; нужно ${minimum} независимых поставщика.`);
  valid.sort((a, b) => a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0);
  const middle = Math.floor(valid.length / 2);
  const median = valid.length % 2 ? valid[middle].amount : (valid[middle - 1].amount + valid[middle].amount) / 2n;
  const ratio = Number.isFinite(settings.minPriceToMedian) ? Math.max(0.5, Math.min(1, settings.minPriceToMedian)) : 0.65;
  const comparable = valid.filter(offer => offer.amount * 10000n >= median * BigInt(Math.round(ratio * 10000)));
  if (comparable.length < minimum) return skip('Предложения слишком сильно различаются по цене; прежняя цена сохранена.');
  const winner = comparable[0];
  // The stored estimate price may be stale or use an old price basis. Choose
  // among today's comparable supplier offers, independently of that baseline.
  const clean = ({ amount, ...offer }) => offer;
  return { status: 'candidate', price: winner.price, offer: clean(winner), offers: comparable.map(clean), reason: 'Минимальная подтверждённая цена среди сопоставимых предложений; доставка не включена.' };
}
module.exports = { normalizeUnit, decimal, titleMatches, materialMatchTitle, materialPriceEligibilityIssue, supplierKey, selectMaterialPrice, isTimberProduct };
