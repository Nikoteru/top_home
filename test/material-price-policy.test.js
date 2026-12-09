const test = require('node:test');
const assert = require('node:assert/strict');
const { selectMaterialPrice, titleMatches, normalizeUnit, decimal, materialMatchTitle, materialPriceEligibilityIssue, isTimberProduct } = require('../src/utils/materialPricePolicy');
test('a count-priced timber section requires length, while an explicit full size or volume unit is usable', () => {
  assert.match(materialPriceEligibilityIssue({type:'material',title:'Брус 200х150 мм'}, {value:'шт'}), /Нужна длина/u);
  assert.equal(materialPriceEligibilityIssue({type:'material',title:'Брус 200х150х6000 мм'}, {value:'шт'}), '');
  assert.equal(materialPriceEligibilityIssue({type:'material',title:'Брус 200х150 мм'}, {value:'м³'}), '');
});
test('a metal timber support is hardware, while genuine timber retains its length and orientation checks', () => {
  const support = 'Опора бруса открытая (опора раскрытая) 50х180, стальная оцинкованная';
  for (const title of [support, 'Стальная оцинкованная опора бруса 50х180', 'Крепеж для доски 50х180', 'Антисептик для бруса', 'Клей для бруса']) {
    assert.equal(isTimberProduct(title), false, title);
    if (!/Антисептик|Клей/u.test(title)) assert.equal(materialPriceEligibilityIssue({ type: 'material', title }, { value: 'шт.' }), '', title);
  }
  assert.equal(titleMatches(support, support.replace('50х180', '180х50')), false, 'hardware axes are not rotated like a timber section');
  assert.equal(titleMatches(support, support.replace('50х180', '50х180х6000')), false, 'a support does not inherit timber section-only matching');
  assert.equal(isTimberProduct('Доска 50х180 мм (для опоры)'), true);
  assert.match(materialPriceEligibilityIssue({ type: 'material', title: 'Доска 50х180 мм' }, { value: 'шт.' }), /Нужна длина/u);
  assert.match(materialPriceEligibilityIssue({ type: 'material', title: 'Масло для бруса' }, { value: 'м²' }), /единицы измерения/u);
  assert.equal(titleMatches(support, 'Опора бруса раскрытая OBR R 50х180 мм Сталь Оцинкованная'), true);
  assert.equal(titleMatches(support, 'Опора бруса закрытая 50х180 мм Сталь Оцинкованная'), false);
  assert.equal(titleMatches(support, 'Опора бруса раскрытая 50х180 мм Сталь Окрашенная'), false);
});

test('labelled timber thickness and width are real dimensions, and only role notes are removed', () => {
  const deck = { type: 'material', title: 'Терраская доска сорт А толщина 28мм ширина 140мм' };
  assert.equal(materialPriceEligibilityIssue(deck, { value: 'м²' }), '');
  const wanted = materialMatchTitle(deck);
  assert.equal(titleMatches(wanted, 'Террасная доска 28х140х6000 мм сорт А'), true);
  assert.equal(titleMatches(wanted, 'Террасная доска 140х28х3000 мм сорт А'), true, 'area-priced section does not imply a board length');
  for (const title of ['Террасная доска 28х140х6000 мм сорт Б', 'Террасная доска 27х140х6000 мм сорт А', 'Террасная доска 28х140х6000 см сорт А']) {
    assert.equal(titleMatches(wanted, title), false, title);
  }
  assert.match(materialPriceEligibilityIssue({ ...deck, title: deck.title.replace('28мм', '28см') }, { value: 'м²' }), /характеристик/u, 'measurement units are not silently changed');
  assert.equal(materialMatchTitle({ title: 'Имитация брус АБ(потолки первый этаж)' }), 'имитация бруса AB сорт');
  assert.equal(materialMatchTitle({ title: 'Имитация брус АБ(карнизы, потолки второй этаж)' }), 'имитация бруса AB сорт');
});

test('plain thin rectangular lumber may use the imported stock noun, preserving dimensions and quality', () => {
  const cases = [
    ['Брус размером 200х50х6000 мм, относящийся к первому сорту (используется как лаги и балки)', 'Доска обрезная 50х200х6000 мм 1 сорт'],
    ['Брусок 150х25 6000мм первый сорт (обрешетка)', 'Доска обрезная 25х150х6000 мм 1 сорт'],
  ];
  for (const [title, source] of cases) {
    const wanted = materialMatchTitle({ title });
    assert.equal(titleMatches(wanted, source), true, source);
    for (const incorrect of [source.replace('6000', '3000'), source.replace('1 сорт', '2 сорт'), source.replace('1 сорт', ''),
      source.replace('обрезная', 'террасная'), source.replace('обрезная', 'профилированная')]) {
      assert.equal(titleMatches(wanted, incorrect), false, incorrect);
    }
  }
  assert.equal(titleMatches('Брус 100х200х6000 мм 1 сорт', 'Доска 100х200х6000 мм 1 сорт'), false, 'thick stock kinds retain their own identity');
  assert.equal(titleMatches('Брус сосна 50х200х6000 мм 1 сорт', 'Доска лиственница 50х200х6000 мм 1 сорт'), false);
  assert.equal(titleMatches('Брус 50х200х6000 мм строг. камерной сушки', 'Доска 50х200х6000 мм сухая'), false);
});

test('known rectangular Scandic slabs permit axis order and transliteration without changing SKU or pack facts', () => {
  const wanted = 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м';
  for (const source of ['Роквул Лайт Баттс Скандик 800х600х100 мм 2,88 м²', 'Rockwool Light Batts Scandic 800х600х100 мм 2.88 м²']) {
    assert.equal(titleMatches(wanted, source), true, source);
  }
  for (const source of ['Роквул Лайт Баттс Скандик 800х600х50 мм 2,88 м²', 'Роквул Лайт Баттс Скандик 800х600х100 см 2,88 м²',
    'Роквул Лайт Баттс Оптима 800х600х100 мм 2,88 м²', 'Роквул Лайт Баттс Скандик 800х600х100 мм 5,76 м²',
    'Р-ВУЛ Лайт Баттс Скандик 800х600х100 мм 2,88 м²']) {
    assert.equal(titleMatches(wanted, source), false, source);
  }
  assert.equal(titleMatches('Утеплитель 100х600х800 мм', 'Утеплитель 800х600х100 мм'), false, 'unknown product shapes do not receive automatic axis equivalence');
});

test('Izospan letter scripts describe the same series, while different series and analogues never match', () => {
  assert.equal(titleMatches('Пароизоляция Изоспан B', 'Изоспан В 35 м²'), true);
  assert.equal(titleMatches('Пароизоляция Изоспан В', 'Пленка Изоспан B 70 м²'), true);
  assert.equal(titleMatches('Изоспан АМ', 'Мембрана Изоспан AM 70 м²'), true);
  assert.equal(titleMatches('Изоспан А', 'Изоспан A 70 м²'), true);
  for (const source of ['Изоспан С 35 м²', 'Изоспан A 35 м²', 'Изоспан AM 35 м²', 'Изоспан 35 м²', 'Пленка иной марки — аналог Изоспан В 35 м²', 'Изоспан B + Изоспан A']) {
    assert.equal(titleMatches('Пароизоляция Изоспан B', source), false, source);
  }
  assert.equal(titleMatches('Изоспан А', 'Изоспан AM 70 м²'), false);
  assert.equal(titleMatches('Цемент М500', 'Цемент M500'), false, 'script aliases are not applied to unrelated brands or specifications');
});

test('any-size cladding needs explicit permission and still requires the declared material and AB grade', () => {
  const generic = { type: 'material', title: 'Имитация брус АБ(стены)' };
  assert.match(materialPriceEligibilityIssue(generic, { value: 'м²' }), /характеристик/u);
  for (const flag of [false, 'true', 1]) assert.match(materialPriceEligibilityIssue({ ...generic, priceTracking: { allowAnyDimensions: flag } }, { value: 'м²' }), /характеристик/u);
  const permitted = { ...generic, priceTracking: { allowAnyDimensions: true } };
  assert.equal(materialPriceEligibilityIssue(permitted, { value: 'м²' }), '');
  for (const grade of ['АБ', 'АВ', 'AB', 'A/B', 'А/В']) {
    assert.equal(titleMatches(materialMatchTitle(permitted), `Имитация бруса 20х140х6000 мм сорт ${grade}`), true, grade);
  }
  for (const source of ['Имитация бруса 20х140х6000 мм сорт А', 'Имитация бруса 20х140х6000 мм сорт ВС', 'Имитация бруса 20х140х6000 мм', 'Вагонка 20х140х6000 мм сорт AB']) {
    assert.equal(titleMatches(materialMatchTitle(permitted), source), false, source);
  }
  assert.match(materialPriceEligibilityIssue({ type: 'material', title: 'Брус 50х200 мм', priceTracking: { allowAnyDimensions: true } }, { value: 'шт.' }), /Нужна длина/u);
});

test('area-priced coatings require explicit positive coverage and layer count', () => {
  const coating = { type: 'material', title: 'Gnature 280 Масло для внешних работ' };
  const coverageSourceUrl = 'https://www.gnature.ru/catalog/tverdoe-maslo-245';
  for (const coverage of [undefined, 0, -20, Infinity, NaN, 1001, 20, '0', '-20', '1001', 'Infinity']) {
    assert.match(materialPriceEligibilityIssue({ ...coating, priceTracking: { coverageM2PerLitre: coverage, coatingLayers: 1 } }, { value: 'м²' }), /единицы измерения/u);
  }
  for (const layers of [undefined, 0, 3, '1', true]) {
    assert.match(materialPriceEligibilityIssue({ ...coating, priceTracking: { coverageM2PerLitre: '20', coatingLayers: layers, coverageSourceUrl } }, { value: 'м²' }), /единицы измерения/u);
  }
  for (const coatingLayers of [1, 2]) {
    assert.equal(materialPriceEligibilityIssue({ ...coating, priceTracking: { coverageM2PerLitre: '20', coatingLayers, coverageSourceUrl } }, { value: 'м²' }), '');
  }
});

test('named lists of consumables and mixed construction bundles require composition before price lookup', () => {
  for (const title of [
    'Расходные материалы: скобы для степлера, строительные скобы, горюче-смазочные материалы, компенсаторы, саморезы, цепи для пилы и прочее.',
    'Расх. Материалы: скобы на стейплер, скользящие опоры, пластины, ГСМ',
    'Комплект: саморезы, Герметик Теплый шов, ГСМ',
    'Комплект кровельного покрытия гибкой черепицы Технониколь Шинглас со снегозадержателями и водосточной системой.',
  ]) {
    assert.match(materialPriceEligibilityIssue({ type: 'material', title }, { value: 'компл.' }), /Составная или неопределённая/u, title);
  }
  assert.equal(materialPriceEligibilityIssue({ type: 'material', title: 'Комплект крепежа Fischer SX 8x40' }, { value: 'компл.' }), '');
});
const entry = { id: 'm1', revision: 1, type: 'material', title: 'Цемент М500 50 кг', price: '500' };
const unit = { value: 'шт.' };
const offer = (price, domain = 'shop.ru', overrides = {}) => ({ price, url: `https://${domain}/cement`, title: entry.title, unit: 'шт', match: true, verified: true, inStock: true, region: 'Московская область', vatIncluded: true, condition: 'new', priceKind: 'exact', evidenceQuote: `Цемент М500 50 кг: ${price} руб.`, ...overrides });
const select = (offers, overrides = {}) => selectMaterialPrice({ entry, unit, offers, ...overrides });
test('chooses the cheapest independently confirmed price with decimal precision', () => {
  const result = select([offer('490.123456789'), offer('500', 'other.ru')]);
  assert.equal(result.price, '490.123456789');
  assert.equal(result.status, 'candidate');
  assert.equal(normalizeUnit('м²'), normalizeUnit('кв. м.'));
});
test('verified native retail prices may explicitly leave VAT unstated without inventing tax', () => {
  const nativeRetail = offer('480', 'retail.ru', { vatIncluded: null, retailPrice: true, taxStatus: 'not-stated' });
  const chosen = select([nativeRetail, offer('500', 'other.ru')]);
  assert.equal(chosen.status, 'candidate');
  assert.equal(chosen.price, '480');
  assert.equal(chosen.offer.vatIncluded, null);
  assert.equal(chosen.offer.taxStatus, 'not-stated');
  assert.equal(chosen.offer.retailPrice, true);
  assert.equal(chosen.offers[1].vatIncluded, true, 'explicit tax-inclusive offers remain comparable');
  const before = structuredClone(nativeRetail);
  select([nativeRetail, offer('500', 'other.ru')]);
  assert.deepEqual(nativeRetail, before, 'selection never turns unstated tax into VAT included');
});
test('unstated VAT needs the typed trusted retail contract and every normal product safeguard', () => {
  const nativeRetail = { vatIncluded: null, retailPrice: true, taxStatus: 'not-stated' };
  for (const overrides of [
    { vatIncluded: false }, { vatIncluded: undefined }, { vatIncluded: 'null' },
    { retailPrice: false }, { retailPrice: undefined }, { retailPrice: 'true' },
    { taxStatus: undefined }, { taxStatus: 'included' }, { taxStatus: 'excluded' },
    { verified: false }, { verified: undefined }, { priceKind: 'conditional' }, { priceKind: 'from' },
    { inStock: false }, { match: false }, { condition: 'used' }, { region: 'Санкт-Петербург' },
    { unit: 'кг' }, { title: 'Цемент М400 50 кг' }, { evidenceQuote: '' },
  ]) {
    const result = select([offer('480', 'retail.ru', { ...nativeRetail, ...overrides }), offer('500', 'other.ru')]);
    assert.equal(result.status, 'skipped', JSON.stringify(overrides));
  }
  assert.equal(select([offer('480', 'retail.ru', { vatIncluded: null }), offer('500', 'other.ru')]).status, 'skipped', 'a model-like tax-unknown result without native retail proof remains unusable');
});
test('supplier subdomains do not count as independent confirmations', () => {
  assert.equal(select([offer('490', 'shop.ru'), offer('500', 'msk.shop.ru')]).status, 'skipped');
});
test('rejects package, quality, availability, region and evidence mismatches', () => {
  for (const overrides of [{ unit: 'кг' }, { title: 'Цемент М400 25 кг' }, { verified: false }, { inStock: false }, { region: 'Санкт-Петербург' }, { vatIncluded: false }, { priceKind: 'from' }, { match: false }]) {
    assert.equal(select([offer('490'), offer('500', 'other.ru', overrides)]).status, 'skipped', JSON.stringify(overrides));
  }
  assert.equal(titleMatches('Брус 200х150х6000', 'Брус 200×150×6000'), true);
});
test('drops implausible cheap outliers using current supplier prices', () => {
  assert.equal(select([offer('1'), offer('490', 'second.ru'), offer('500', 'third.ru')]).price, '490');
  assert.equal(select([offer('1'), offer('500', 'second.ru')]).status, 'skipped');
});

test('chooses the current market minimum even when the stored price is much lower or higher', () => {
  for (const oldPrice of ['50', '500', '50000', '']) {
    const selected = select([offer('1000'), offer('1100', 'second.ru')], {
      entry: { ...entry, price: oldPrice }, settings: { maxChangePercent: 5 },
    });
    assert.equal(selected.status, 'candidate');
    assert.equal(selected.price, '1000');
  }
  assert.equal(select([offer('100'), offer('110', 'second.ru')]).price, '100');
});
test('works, archived materials and disabled entries cannot change', () => {
  for (const override of [{ type: 'work' }, { archived: true }, { priceTracking: { enabled: false } }]) {
    assert.equal(select([offer('490'), offer('500', 'second.ru')], { entry: { ...entry, ...override } }).status, 'skipped');
  }
});

test('curated product identity excludes display notes while retaining grade, dimensions and package matching', () => {
  const curated = { ...entry, title: 'Цемент М500 50 кг (для устройства фундамента)',
    priceTracking: { matchTitle: 'Цемент М500 50 кг', query: 'Цемент дешево' } };
  const offers = [offer('490'), offer('500', 'other.ru')];
  assert.equal(select(offers, { entry: curated }).status, 'candidate');
  assert.equal(select(offers, { entry: { ...curated, priceTracking: { query: 'Цемент М400 25 кг' } } }).status, 'candidate', 'a search query does not override the automatically derived identity');
  assert.equal(select(offers, { entry: { ...curated, priceTracking: { matchTitle: '' } } }).status, 'candidate', 'blank curated identity falls back to automatic cleanup');
  for (const title of ['Цемент М400 50 кг', 'Цемент М500 25 кг']) {
    assert.equal(select([offer('490'), offer('500', 'other.ru', { title })], { entry: curated }).status, 'skipped');
  }
  const timber = { ...entry, title: 'Брус (для монтажа стропил)', priceTracking: { matchTitle: 'Брус 200х150х6000 сорт 1' } };
  const matching = { title: 'Брус 200×150×6000 сорт 1' };
  assert.equal(select([offer('490', 'shop.ru', matching), offer('500', 'other.ru', matching)], { entry: timber }).status, 'candidate');
  for (const title of ['Брус 200×100×6000 сорт 1', 'Брус 200×150×6000 сорт 2']) {
    assert.equal(select([offer('490', 'shop.ru', matching), offer('500', 'other.ru', { title })], { entry: timber }).status, 'skipped');
  }
});

test('known generic material labels and project bundles require a precise product identity', () => {
  const labels = ['Расх.материалы', 'Расх. материалы', 'Расходные материалы', 'Комплект материалов по электрике',
    'Комплект окон (по проекту)', 'Материалы', 'Прочие', 'Прочие материалы', 'Материал под лестницу', 'Подоконники'];
  for (const title of labels) {
    const generic = { ...entry, title };
    assert.match(materialPriceEligibilityIssue(generic, unit), /Составная или неопределённая/u, title);
    assert.equal(select([offer('490'), offer('500', 'other.ru')], { entry: generic }).status, 'skipped');
    assert.equal(materialPriceEligibilityIssue({ ...generic, priceTracking: { matchTitle: 'Цемент М500 50 кг' } }, unit), '', 'a precise curated identity makes a generic display label eligible');
    assert.match(materialPriceEligibilityIssue({ ...entry, priceTracking: { matchTitle: title } }, unit), /Составная или неопределённая/u, 'a generic curated identity is still ineligible');
  }
});

test('eligibility preserves exact kits and product punctuation, and never infers missing units', () => {
  for (const title of ['Комплект крепежа Fischer SX 8x40', 'Клей и герметик Soudal Fix ALL 290 мл', 'Фитинг 3/4 дюйма Valtec',
    'Грунт+краска Tikkurila 2,7 л', 'Подоконник ПВХ 300х1500 мм', 'Цемент М500 50 кг']) {
    assert.equal(materialPriceEligibilityIssue({ ...entry, title }, unit), '', title);
  }
  for (const value of ['', ' ', '-', '—', '–', 'н/д', ' Н/Д ']) {
    assert.match(materialPriceEligibilityIssue(entry, { value }), /единица измерения/u, JSON.stringify(value));
  }
  assert.match(materialPriceEligibilityIssue(entry), /единица измерения/u);
  assert.equal(materialPriceEligibilityIssue(entry, { value: '10л.' }), '', 'custom package units retain their own identity');
  assert.equal(materialPriceEligibilityIssue(entry, { value: 'компл.' }), '', 'a kit unit alone does not make an exact product ambiguous');
});

test('ordinary Excel timber needs no manual match title to identify the same physical section', () => {
  const timber = { ...entry, id: '6994351b', title: 'Брус размером 200х100х6000 мм из первого сорта древесины (для лаг и балок)' };
  const original = structuredClone(timber);
  assert.equal(materialMatchTitle(timber), 'Брус 100х200х6000 мм 1 сорт');
  const matching = { title: 'Брус 200×100×6000 мм сорт 1' };
  const offers = [offer('490', 'shop.ru', { ...matching, unit: 'м3' }), offer('500', 'other.ru', { ...matching, unit: 'куб.м' })];
  assert.equal(select(offers, { entry: timber, unit: { value: 'м³' } }).status, 'candidate');
  assert.deepEqual(timber, original, 'automatic matching never changes display data or installs manual overrides');
  for (const title of ['Брус 200х100х6000 мм сорт 2', 'Брус 200х100х6000 мм', 'Брус 200х100х3000 мм сорт 1',
    'Брус 200х150х6000 мм сорт 1', 'Доска 200х100х6000 мм сорт 1']) {
    assert.equal(titleMatches(materialMatchTitle(timber), title), false, title);
  }
});

test('automatic catalog cleanup removes only recognized role text and grammatical filler', () => {
  const cases = [
    ['Брус размером 200х50х6000 мм, относящийся к первому сорту (используется как лаги и балки)', 'Брус 50х200х6000 мм 1 сорт'],
    ['Брусок 150х25 6000мм первый сорт (обрешетка)', 'Брусок 25х150х6000 мм 1 сорт'],
    ['Брус 200х150мм(обвязка)', 'Брус 150х200 мм'],
    ['Доска обрезная 50х200 6000мм первый сорт (стропило)', 'Доска обрезная 50х200х6000 мм 1 сорт'],
    ['Доска сух строг. 150х20х6000мм(обналичка окон)', 'Доска сух. строг. 20х150х6000 мм'],
    ['Доска сух строг. 150х20х6000мм(откосы)', 'Доска сух. строг. 20х150х6000 мм'],
    ['Доска черного пола,150х25х6000мм(снизу)', 'Доска 25х150х6000 мм'],
    ['Брусок 50х50мм(контр обрешётка)', 'Брусок 50х50 мм'],
    ['Брусок 50х50х6000мм строг. камерной сушки', 'Брусок 50х50х6000 мм строг. камерной сушки'],
    ['Доска 90х40х6000мм(доска для каркасных стен)', 'Доска 40х90х6000 мм'],
    ['Доска обрезная 50х200 6000мм строг. камерной сушки', 'Доска обрезная 50х200х6000 мм строг. камерной сушки'],
    ['Доска сухая строганная 140х25Х6000мм (Сверху)', 'Доска сух. строг. 25х140х6000 мм'],
    ['Фанера 21 мм ФК шлифованная 1525x1525 мм сорт 3/4 2.325 м²', 'Фанера 21 мм ФК шлифованная 1525х1525 мм 3/4 сорт 2.325 м²'],
    ['Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м Стены', 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 м²'],
    ['Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м полы потолки', 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 м²'],
  ];
  for (const [title, expected] of cases) assert.equal(materialMatchTitle({ title }), expected, title);
  for (const note of ['камерной сушки', 'влажность 12%', 'для лаг и балок, влажность 12%', 'сосна', 'ГОСТ 8486-86', 'упаковка 5 шт', 'для наружных работ']) {
    const title = `Доска 25х150х6000 мм (${note})`;
    assert.ok(materialMatchTitle({ title }).includes(`(${note})`), note);
  }
  const manual = 'Брус размером 200х100х6000 мм (для лаг и балок)';
  assert.equal(materialMatchTitle({ title: 'Другое', priceTracking: { matchTitle: manual } }), manual);
  assert.equal(titleMatches(manual, 'Брус 100х200х6000 мм'), false, 'manual identity requirements are not automatically removed');
});

test('actual unbound tie-beam and rafter role notes leave size and grade requirements strict', () => {
  const tie = materialMatchTitle({ title: 'Брус 200х150мм(обвязка)' });
  assert.equal(titleMatches(tie, 'Брус 150х200х6000 мм 1 сорт'), true);
  assert.equal(titleMatches(tie, 'Брус 100х200х6000 мм 1 сорт'), false);
  const rafter = materialMatchTitle({ title: 'Доска обрезная 50х200 6000мм первый сорт (стропило)' });
  assert.equal(titleMatches(rafter, 'Доска обрезная 50х200х6000 мм 1 сорт'), true);
  for (const title of ['Доска обрезная 50х200х3000 мм 1 сорт', 'Доска обрезная 50х150х6000 мм 1 сорт',
    'Доска обрезная 50х200х6000 мм 2 сорт', 'Доска обрезная 50х200х6000 мм']) {
    assert.equal(titleMatches(rafter, title), false, title);
  }
  for (const note of ['обвязка, камерной сушки', 'стропило, влажность 12%', 'стропило неизвестной марки']) {
    assert.ok(materialMatchTitle({ title: `Доска 50х200х6000 мм(${note})` }).includes(`(${note})`), note);
  }
});

test('timber orientation preserves the length axis and all other products preserve their axis meanings', () => {
  assert.equal(titleMatches('Брус 200х100х6000 мм 1 сорт', 'Брус 100х200х6000 мм первый сорт'), true);
  assert.equal(titleMatches('Брус 200 х 100 х 6000 сорт 1', 'Брус 100 × 200 × 6000 сорт 1'), true);
  assert.equal(titleMatches('Брусок 50х100 мм', 'Брусок 100×50 мм'), true);
  assert.equal(titleMatches('Доска 25,0х150,00х6000.0 мм', 'Доска 150х25х6000 мм'), true);
  for (const title of ['Брус 100х6000х200 мм 1 сорт', 'Брус 100х200 мм 1 сорт', 'Брус 100х200х6000 см 1 сорт',
    'Брус 100х200х6000 мм 1 сорт или Брус 150х200х6000 мм 1 сорт']) {
    assert.equal(titleMatches('Брус 200х100х6000 мм 1 сорт', title), false, title);
  }
  assert.equal(titleMatches('Утеплитель 100х600х800 мм', 'Утеплитель 800х600х100 мм'), false);
  assert.equal(titleMatches('Фанера 1250х2500х9 мм', 'Фанера 9х1250х2500 мм'), false);
  assert.equal(titleMatches('Брусок 50х50 мм', 'Брусок 50х50х6000 мм'), true, 'section-only identity leaves length unconstrained');
  assert.equal(titleMatches('Брус 200х150 мм 1 сорт', 'Брус 150х200х6000 мм первый сорт'), true);
  assert.equal(titleMatches('Брус 200х150 мм 1 сорт', 'Брус 150х200х3000 мм первый сорт'), true, 'no particular length is assumed');
  for (const title of ['Брус 100х200х6000 мм 1 сорт', 'Брус 150х200х6000 см 1 сорт', 'Брус 150х200х6000 мм 2 сорт']) {
    assert.equal(titleMatches('Брус 200х150 мм 1 сорт', title), false, title);
  }
  assert.equal(titleMatches('Брус 200х150х3000 мм 1 сорт', 'Брус 150х200х6000 мм 1 сорт'), false, 'a specified length remains strict');
  assert.equal(materialMatchTitle({ title: 'Брус 200х150 мм 1 сорт' }), 'Брус 150х200 мм 1 сорт', 'matching never fills an omitted length');
});

test('OSB aliases and sheet orientation preserve every physical dimension and explicit grade', () => {
  for (const title of ['Плита OSB 9х1250х2500 мм', 'ОСП плита 1250×2500×9мм', 'ОСБ плита 2500х1250х9мм']) {
    assert.equal(titleMatches('ОСБ плита 2500х1250х9мм', title), true, title);
  }
  for (const title of ['OSB плита 12х1250х2500 мм', 'ДСП плита 9х1250х2500 мм', 'ОСП плита 9х1220х2440 мм']) {
    assert.equal(titleMatches('ОСБ плита 2500х1250х9мм', title), false, title);
  }
  assert.equal(titleMatches('OSB-3 плита 2500х1250х9мм', 'ОСП-3 плита 9х1250х2500 мм'), true);
  assert.equal(titleMatches('ОСБ плита 2500х1250х9мм', 'OSB-3 9 мм 1250х2500 мм'), true);
  assert.equal(titleMatches('OSB-3 плита 2500х1250х9мм', 'ОСП-3 1250х2500 мм 9 мм'), true);
  for (const title of ['OSB-3 12 мм 1250х2500 мм', 'OSB-3 9 мм 1250х2440 мм', 'OSB-3 9 см 1250х2500 мм',
    'OSB-3 9 шт 1250х2500 мм', 'OSB-3 9 мм 1250х2500 см', 'OSB-2 9 мм 1250х2500 мм']) {
    assert.equal(titleMatches('OSB-3 плита 2500х1250х9мм', title), false, title);
  }
  for (const title of ['OSB плита 9х1250х2500 мм 3 шт', 'OSB-2 плита 9х1250х2500 мм', 'OSB-3/4 плита 9х1250х2500 мм']) {
    assert.equal(titleMatches('OSB-3 плита 2500х1250х9мм', title), false, title);
  }
  assert.equal(materialMatchTitle({ title: 'ОСБ плита 2500х1250х9мм' }).includes('OSB 3'), false, 'unspecified grade is not invented');
  for (const value of ['лист', 'листа', 'листов']) assert.equal(normalizeUnit(value), 'шт');
  assert.notEqual(normalizeUnit('уп'), normalizeUnit('шт'), 'a sheet is one count; packs remain distinct');
});

test('grades, short specification codes, moisture, treatment and package quantities remain strict', () => {
  for (const title of ['Брус 50х100х6000 мм 2 сорт 1 шт', 'Брус 50х100х6000 мм 1/2 сорт', 'Брус 50х100х6000 мм 1.5 сорт',
    'Брус 50х100х6000 мм 1 сорт 2 сорт', 'Брус 50х100х6000 мм']) {
    assert.equal(titleMatches('Брус 50х100х6000 мм 1 сорт', title), false, title);
  }
  assert.equal(titleMatches('Фанера ФК 21 мм 3/4 сорт', 'Фанера ФК 21 мм сорт 3/4'), true);
  assert.equal(titleMatches('Фанера ФК 21 мм 3/4 сорт', 'Фанера ФК 21 мм сорт 3'), false);
  assert.equal(titleMatches('Фанера ФК 21 мм', 'Фанера ФСФ 21 мм'), false);
  assert.equal(titleMatches('Доска сух. строг. 25х150х6000 мм', 'Доска сухая строганная 25х150х6000 мм'), true);
  for (const title of ['Доска сухая 25х150х6000 мм', 'Доска строганная 25х150х6000 мм', 'Доска сухая нестроганная 25х150х6000 мм',
    'Доска не сухая строганная 25х150х6000 мм']) {
    assert.equal(titleMatches('Доска сух. строг. 25х150х6000 мм', title), false, title);
  }
  assert.equal(titleMatches('Брусок 50х50х6000 мм камерной сушки', 'Брусок 50х50х6000 мм сухой'), false);
  assert.equal(titleMatches('Доска сосна 25х150х6000 мм влажность 12%', 'Доска сосна 25х150х6000 мм влажность 20%'), false);
  assert.equal(titleMatches('Доска 25х150х6000 мм влажность 12%', 'Доска 25х150х6000 мм влажность 20% упаковка 12 шт'), false);
  assert.equal(titleMatches('Цемент М500 50 кг', 'Цемент М400 50 кг'), false);
  assert.equal(titleMatches('Смесь 21 мм 25 кг', 'Смесь 25 мм 21 кг'), false, 'numbers stay paired with the specified units');
  assert.equal(titleMatches('Грунтовка 2,70 л', 'Грунтовка 2.7 л'), true);
  assert.equal(titleMatches('Грунтовка 2,7 л', 'Грунтовка 2.7 кг'), false);
  const insulation = materialMatchTitle({ title: 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м Стены' });
  assert.equal(titleMatches(insulation, insulation.replace('2,88', '5,76')), false);
  assert.equal(titleMatches(insulation, insulation.replace('2,88', '2.880')), true);
  assert.equal(titleMatches(insulation, insulation.replace('Скандик', 'Оптима')), false);
  assert.equal(titleMatches(insulation, insulation.replace('Скандик', 'Скандинавия')), false, 'shared word prefixes do not prove a brand or product line');
  assert.equal(decimal('490.123456789012345678'), 490123456789012345678n);
  assert.equal(decimal('490.123456789012345679') - decimal('490.123456789012345678'), 1n);
});

test('ambiguous catalog labels and liquid coverage units receive specific eligibility reasons', () => {
  for (const title of ['Комплет материалов по сантехники и отоплению', 'Расходный матреиалы']) {
    assert.match(materialPriceEligibilityIssue({ ...entry, title }, unit), /Составная или неопределённая/u, title);
  }
  assert.match(materialPriceEligibilityIssue({ ...entry, title: 'Gnature 280 Масло-краска для дерева' }, { value: 'м²' }), /проверка единицы измерения/u);
  assert.equal(materialPriceEligibilityIssue({ ...entry, title: 'Gnature 280 Масло-краска для дерева 2,5 л' }, { value: 'шт' }), '');
  for (const title of ['Брус', 'Утеплитель', 'Доска размер по проекту', 'Брус 100х100х6000 мм или 150х150х6000 мм']) {
    assert.match(materialPriceEligibilityIssue({ ...entry, title }, unit), /характеристики|характеристик/u, title);
  }
  assert.equal(materialPriceEligibilityIssue({ ...entry, title: 'Брусок 50х50 мм' }, { value: 'м³' }), '', 'unspecified grade or length is not invented');
});
