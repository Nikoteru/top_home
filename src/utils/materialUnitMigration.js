const { normalizeUnit } = require('./materialPricePolicy');

const B = new Set(['f10727d2-59ce-4eb5-8de1-0fb8abab016c', '25d51e54-a5d6-4084-b068-8d650387b0b5']);
const ROCK = new Set(['c5310eff-db7b-44bd-bac0-879f01b895dc', '9cb7d44b-faf3-4223-bccd-080f7f4eb40e', 'afb3b70b-14e7-4fe6-9fe8-40eecd210e8f']);
const SILA = '61b06cf3-2333-491b-a79d-931064ff918a';
const key = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru').replaceAll('ё', 'е');
const clone = value => structuredClone(value);
function amount(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || text.length > 100 || !/^-?\d+(?:[.,]\d+)?$/u.test(text)) return null;
  const [whole, fraction = ''] = text.replace(',', '.').split('.');
  return { n: BigInt(whole + fraction), d: 10n ** BigInt(fraction.length) };
}
function decimalText(n, d) {
  const negative = n < 0n;
  if (negative) n = -n;
  const digits = d.toString().length - 1;
  const text = n.toString().padStart(digits + 1, '0');
  const formatted = digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}`.replace(/0+$/u, '').replace(/\.$/u, '') : text;
  return (negative && n ? '-' : '') + formatted;
}
function rate(value, divisor, numerator = 1n) {
  const parsed = amount(value);
  if (!parsed || parsed.n <= 0n) return null;
  const denominator = parsed.d * divisor;
  const cents = (parsed.n * numerator * 200n + denominator) / (denominator * 2n);
  return { value: decimalText(cents, 100n), rounded: parsed.n * numerator * 100n % denominator !== 0n };
}
function migrateItemPrice(item, divisor, numerator = 1n) {
  if (item.price !== undefined) {
    const value = rate(item.price, divisor, numerator);
    if (!value) return false;
    item.price = value.value;
  }
  for (const field of ['formulas', 'priceFormula']) {
    const formula = field === 'formulas' ? item.formulas?.price : item.priceFormula;
    if (!formula) continue;
    if (typeof formula !== 'string' || !/^=\s*\d+(?:[.,]\d+)?\s*$/u.test(formula)) return false;
    const value = rate(formula.slice(1).trim(), divisor, numerator);
    if (!value) return false;
    if (field === 'formulas') item.formulas.price = '=' + value.value;
    else item.priceFormula = '=' + value.value;
  }
  return true;
}
function hasExternalCellUse({ item, template, path }) {
  const amountFormula = item.formulas?.amount;
  const pair = typeof amountFormula === 'string'
    && amountFormula.replace(/\s+/gu, '').match(/^=\$?D\$?(\d+)\*\$?E\$?\1$/iu);
  // An unfamiliar cost formula cannot prove that adjusting rate and quantity
  // leaves the amount invariant. Keep this conservative rather than rewriting
  // arbitrary worksheet expressions.
  if (amountFormula && !pair) return true;
  const addresses = [item.coordinates?.price || (pair && 'D' + pair[1]), item.coordinates?.quantity || (pair && 'E' + pair[1])]
    .filter(value => typeof value === 'string').map(value => value.replaceAll('$', '').toUpperCase());
  if (!addresses.length) return false;
  function column(value) { return [...value].reduce((result, letter) => result * 26 + letter.charCodeAt(0) - 64, 0); }
  function usesAddress(formula, address) {
    const normalized = formula.replaceAll('$', '').toUpperCase();
    if (new RegExp(`(?<![A-Z\\d_])${address}(?!\\d)`, 'u').test(normalized)) return true;
    const [, letters, row] = address.match(/^([A-Z]+)(\d+)$/u) || [];
    if (!letters) return true;
    return [...normalized.matchAll(/([A-Z]+)(\d+)\s*:\s*([A-Z]+)(\d+)/gu)].some(([, left, top, right, bottom]) =>
      column(letters) >= Math.min(column(left), column(right)) && column(letters) <= Math.max(column(left), column(right))
      && Number(row) >= Math.min(Number(top), Number(bottom)) && Number(row) <= Math.max(Number(top), Number(bottom)));
  }
  const ownAmount = [...path, 'formulas', 'amount'].join('.');
  function visit(value, current = []) {
    if (typeof value === 'string' && value.trim().startsWith('=')) {
      return current.join('.') !== ownAmount && addresses.some(address => usesAddress(value, address));
    }
    return value && typeof value === 'object' && Object.entries(value).some(([field, child]) => visit(child, [...current, field]));
  }
  return Boolean(visit(template));
}
function terminalDivision(value, divisor) {
  if (typeof value !== 'string') return false;
  let formula = value.trim().replace(/^=/u, '').replace(/\s+/gu, '');
  const suffix = '/' + divisor;
  if (!formula.endsWith(suffix)) return false;
  const numerator = formula.slice(0, -suffix.length);
  if (/^\$?[A-Z]{1,3}\$?\d+$/iu.test(numerator)) return true;
  if (!numerator.startsWith('(') || !numerator.endsWith(')') || !/^[A-Z\d$().+*/-]+$/iu.test(numerator)) return false;
  let depth = 0;
  for (let i = 0; i < numerator.length; i++) {
    if (numerator[i] === '(') depth++;
    if (numerator[i] === ')') depth--;
    if (depth < 0 || (depth === 0 && i < numerator.length - 1)) return false;
  }
  return depth === 0;
}
function occurrences(templates) {
  const items = [];
  templates.forEach((template, templateIndex) => {
    if (template.isTemplate === false) return;
    (template.stages || []).forEach((stage, stageIndex) => (stage.groups || []).forEach((group, groupIndex) => {
      if (group.type && group.type !== 'material') return;
      (group.items || []).forEach((item, itemIndex) => items.push({ item, template, templateIndex,
        path: ['stages', stageIndex, 'groups', groupIndex, 'items', itemIndex] }));
    }));
  });
  return items;
}
function atPath(value, path) { return path.reduce((node, field) => node[field], value); }
function rockSku(title) {
  return /(?:роквул|rockwool)/iu.test(title)
    && /100\s*[xх×]\s*600\s*[xх×]\s*800\s*мм/iu.test(title)
    && /2[.,]88\s*(?:кв\.?\s*м|м²|м2)/iu.test(title);
}

function planMaterialUnitMigration({ catalog = [], units = [], templates = [] } = {}) {
  const result = { readOnly: true, entries: [], templates: [], warnings: [], unitCreations: [] };
  const warn = (code, entry, message, extra = {}) => result.warnings.push({ code, catalogId: entry.id, message, ...extra });
  const rows = occurrences(templates), templatePlans = new Map();
  const candidates = catalog.filter(entry => B.has(entry.id) || ROCK.has(entry.id) || entry.id === SILA);
  for (const entry of candidates) {
    if (entry.type !== 'material' || entry.archived) continue;
    const oldUnit = units.find(unit => unit.id === entry.unitId);
    if (!oldUnit) { warn('UNKNOWN_UNIT', entry, 'Не найдена текущая единица материала.'); continue; }
    const oldKey = normalizeUnit(oldUnit.value), isB = B.has(entry.id), isRock = ROCK.has(entry.id), isSila = entry.id === SILA;
    if (isB && oldKey === 'м2') continue;
    if (isRock && entry.priceTracking?.packageQuantity === '6') continue;
    const silaTitle = String(entry.priceTracking?.matchTitle || entry.title).replace(/,?\s*50\s*шт\.?\s*$/iu, '').trim();
    if (isSila && entry.priceTracking?.packageQuantity === '50' && entry.priceTracking?.matchTitle === silaTitle) continue;
    if ((isB && !['шт', 'рул', 'рулон'].includes(oldKey)) || (!isB && oldKey !== 'шт')) {
      warn('UNEXPECTED_LEGACY_UNIT', entry, 'Исходная единица не подтверждает известный исторический базис.'); continue;
    }
    if (isRock && !rockSku(entry.title)) { warn('ROCKWOOL_SKU_UNPROVEN', entry, 'Не подтверждены плита 100×600×800 мм и упаковка 2,88 м².'); continue; }
    const matched = rows.filter(({ item }) => item.catalogId === entry.id || (!item.catalogId
      && key(item.title) === key(entry.title) && normalizeUnit(item.unit) === oldKey));
    const ambiguous = matched.find(({ item }) => !item.catalogId && candidates.filter(other => other.id !== entry.id
      && key(other.title) === key(item.title) && normalizeUnit(units.find(unit => unit.id === other.unitId)?.value) === oldKey).length);
    if (ambiguous) { warn('AMBIGUOUS_TEMPLATE_ITEM', entry, 'Строка без ссылки соответствует нескольким позициям справочника.'); continue; }
    const divisor = isB ? 50n : isRock ? 6n : 1n;
    const expectedDenominator = isB ? '50' : '2.88';
    if (!isSila && (!matched.length || !matched.some(({ item }) => terminalDivision(item.formulas?.quantity || item.quantityFormula, expectedDenominator)))) {
      warn('LEGACY_BASIS_UNPROVEN', entry, 'Не найдено подтверждение исторической фасовки в формуле количества шаблона.'); continue;
    }
    const targetUnit = isB ? units.find(unit => unit.id === '5' && normalizeUnit(unit.value) === 'м2') : oldUnit;
    if (!targetUnit) { warn('TARGET_UNIT_MISSING', entry, 'Не найдена существующая единица м² с идентификатором 5.'); continue; }
    const price = isSila ? { value: entry.price, rounded: false } : rate(entry.price, divisor);
    if (!price) { warn('INVALID_LEGACY_PRICE', entry, 'Исходная цена не является точным положительным числом.'); continue; }
    const changes = [];
    let blocked = false;
    for (const occurrence of matched) {
      const { item } = occurrence, suggested = clone(item);
      if (normalizeUnit(item.unit) !== oldKey) { blocked = true; break; }
      if (!isSila) {
        if (hasExternalCellUse(occurrence)) { blocked = true; break; }
        const formulaFields = [];
        if (typeof item.formulas?.quantity === 'string') formulaFields.push(['formulas', item.formulas.quantity]);
        if (typeof item.quantityFormula === 'string') formulaFields.push(['quantityFormula', item.quantityFormula]);
        if (formulaFields.some(([, formula]) => !terminalDivision(formula, expectedDenominator))) { blocked = true; break; }
        if (!formulaFields.length && item.quantity === undefined) { blocked = true; break; }
        for (const [field, formula] of formulaFields) {
          const wrapped = `=(${formula.trim().replace(/^=/u, '')})*${divisor}`;
          if (field === 'formulas') suggested.formulas.quantity = wrapped;
          else suggested.quantityFormula = wrapped;
        }
        if (item.quantity !== undefined) {
          const quantity = amount(item.quantity);
          if (!quantity) { blocked = true; break; }
          suggested.quantity = decimalText(quantity.n * divisor, quantity.d);
        }
        if (!migrateItemPrice(suggested, divisor)) { blocked = true; break; }
      }
      suggested.catalogId = entry.id;
      suggested.unitId = targetUnit.id;
      suggested.unit = targetUnit.value;
      changes.push({ ...occurrence, current: clone(item), suggested });
    }
    if (blocked) { warn('TEMPLATE_QUANTITY_UNPROVEN', entry, 'Связанная строка содержит неподтверждённое количество или другую единицу; позиция целиком оставлена без плана.'); continue; }
    const suggested = { ...clone(entry), unitId: targetUnit.id, price: price.value };
    delete suggested.priceObservation;
    if (isRock || isSila) suggested.priceTracking = { enabled: true, query: '', sourceUrls: [], ...clone(entry.priceTracking || {}),
      packageQuantity: isRock ? '6' : '50', ...(isSila ? { matchTitle: silaTitle } : {}) };
    result.entries.push({ id: entry.id, expectedRevision: entry.revision, current: clone(entry), suggested,
      basis: { kind: 'historical-template-unit', divisor: String(divisor), oldUnit: oldUnit.value, targetUnit: targetUnit.value,
        priceRounding: price.rounded ? 'HALF_UP_2_DECIMALS' : 'exact' } });
    if (price.rounded) warn('RATE_ROUNDING', entry, 'Историческая цена делится с округлением до двух знаков; рыночная цена не используется.', { oldPrice: entry.price, divisor: String(divisor), suggestedPrice: price.value });
    for (const change of changes) {
      let plan = templatePlans.get(change.templateIndex);
      if (!plan) {
        plan = { id: change.template.id, expectedRevision: change.template.revision, current: clone(change.template), suggested: clone(change.template), itemChanges: [] };
        templatePlans.set(change.templateIndex, plan);
      }
      const parent = atPath(plan.suggested, change.path.slice(0, -1));
      parent[change.path.at(-1)] = change.suggested;
      plan.itemChanges.push({ catalogId: entry.id, path: change.path, current: change.current, suggested: clone(change.suggested) });
    }
  }
  // This one imported board row historically multiplies a cubic-metre rate by
  // a volume formula, although its displayed unit says pieces. It is separate
  // from the confirmed roll/package migrations above.
  const board = catalog.find(entry => entry.id === 'c0f37206-1c1a-404c-8ce3-48232f24807b');
  if (board && board.type === 'material' && !board.archived) {
    const unit = units.find(value => value.id === board.unitId);
    const matched = rows.filter(({ item }) => item.catalogId === board.id || (!item.catalogId
      && key(item.title) === key(board.title) && normalizeUnit(item.unit) === 'шт'));
    const legacy = '=E54*0.025/2*1.2', converted = '=(E54*0.025/2*1.2)/0.0225';
    const formula = item => String(item.formulas?.quantity || item.quantityFormula || '').replace(/\s+/gu, '');
    if (matched.length && matched.every(({ item }) => formula(item) === converted)) {
      // The wrapped formula is the explicit migration marker; never repeat it.
    } else if (normalizeUnit(unit?.value) !== 'шт' || !/(?:150\s*[xх×]\s*25|25\s*[xх×]\s*150)\s*[xх×]\s*6000\s*мм/iu.test(board.title)
      || !matched.length || matched.some(occurrence => formula(occurrence.item) !== legacy || occurrence.item.quantity !== undefined
        || normalizeUnit(occurrence.item.unit) !== 'шт' || hasExternalCellUse(occurrence)
        || !migrateItemPrice(clone(occurrence.item), 400n, 9n))) {
      warn('BOARD_VOLUME_BASIS_UNPROVEN', board, 'Известная объёмная формула или геометрия доски изменена; пересчёт в одну доску не предлагается.');
    } else {
      const price = rate(board.price, 400n, 9n);
      if (!price) warn('INVALID_LEGACY_PRICE', board, 'Исходная цена доски не является точным положительным числом.');
      else {
        const suggestedBoard = { ...clone(board), price: price.value };
        delete suggestedBoard.priceObservation;
        result.entries.push({ id: board.id, expectedRevision: board.revision, current: clone(board), suggested: suggestedBoard,
          basis: { kind: 'historical-volume-price-labelled-piece', sourcePrice: board.price, dimensionsMm: ['25', '150', '6000'], volumePerPiece: '0.0225',
            oldUnit: unit.value, targetUnit: unit.value, priceRounding: price.rounded ? 'HALF_UP_2_DECIMALS' : 'exact' } });
        for (const occurrence of matched) {
          const suggested = clone(occurrence.item);
          if (suggested.formulas?.quantity) suggested.formulas.quantity = converted;
          if (suggested.quantityFormula) suggested.quantityFormula = converted;
          migrateItemPrice(suggested, 400n, 9n);
          suggested.catalogId = board.id; suggested.unitId = unit.id; suggested.unit = unit.value;
          let plan = templatePlans.get(occurrence.templateIndex);
          if (!plan) {
            plan = { id: occurrence.template.id, expectedRevision: occurrence.template.revision, current: clone(occurrence.template), suggested: clone(occurrence.template), itemChanges: [] };
            templatePlans.set(occurrence.templateIndex, plan);
          }
          atPath(plan.suggested, occurrence.path.slice(0, -1))[occurrence.path.at(-1)] = suggested;
          plan.itemChanges.push({ catalogId: board.id, path: occurrence.path, current: clone(occurrence.item), suggested: clone(suggested) });
        }
      }
    }
  }
  result.templates = [...templatePlans.values()];
  result.changes = { entries: result.entries.length, templates: result.templates.length, items: result.templates.reduce((sum, template) => sum + template.itemChanges.length, 0) };
  return result;
}

module.exports = { planMaterialUnitMigration };
