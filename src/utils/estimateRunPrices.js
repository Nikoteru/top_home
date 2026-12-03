const { getWorksheetRows, isBaseCell, normalizeEntry } = require('../../public/js/estimate-formulas');
const { normalizeCatalogUnit } = require('./estimateCatalogImport');

function nameKey(value) {
  return typeof value === 'string'
    ? value.trim().replace(/\s+/gu, ' ').normalize('NFC').toLocaleLowerCase('ru-RU')
    : '';
}

function unitKey(value) {
  return typeof value === 'string' ? nameKey(normalizeCatalogUnit(value)) : '';
}

/** Prefill editable calculation prices without changing template cells or saved overrides. */
function prepareEstimateRunPrices(template, entries, { catalogEntries = [], estimateUnits = [] } = {}) {
  const prepared = structuredClone(entries);
  // Keep malformed requests intact so the run validator still reports them as invalid.
  if (!prepared || typeof prepared !== 'object' || Array.isArray(prepared)) return { entries: prepared };
  const units = new Map(estimateUnits.map((unit) => [unit.id, unit]));
  const catalog = new Map(catalogEntries.map((entry) => [entry.id, entry]));

  for (const [row, position] of getWorksheetRows(template)) {
    const { item, stageIndex, groupIndex } = position;
    if (!isBaseCell(item, 'price')) continue;
    const current = prepared[row];
    if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) continue;
    const price = current?.price;
    if (price !== undefined && (typeof price !== 'string' || price.trim())) continue;
    const stage = template.stages[stageIndex];
    const group = stage.groups[groupIndex];
    const sameUnit = (entry) => {
      const catalogUnit = units.get(entry.unitId);
      return catalogUnit && unitKey(item.unit) && unitKey(catalogUnit.value) === unitKey(item.unit);
    };
    let selected;
    if (item.catalogId) {
      const linked = catalog.get(item.catalogId);
      if (linked?.type === group.type && sameUnit(linked)) selected = linked;
    } else {
      let matches = catalogEntries.filter((entry) => !entry.archived && entry.type === group.type
        && nameKey(entry.title) === nameKey(item.title) && sameUnit(entry));
      if (matches.length > 1) matches = matches.filter((entry) => nameKey(entry.category) === nameKey(stage.title));
      if (matches.length === 1) selected = matches[0];
    }
    // The catalog retains arbitrary source precision. Unsupported prices stay unfilled;
    // neither extra decimal digits nor large integer parts are rounded away here.
    const selectedPrice = selected && normalizeEntry(selected.price, 'price');
    if (selectedPrice === undefined || selectedPrice === null) continue;
    (prepared[row] ??= {}).price = selectedPrice;
  }
  return { entries: prepared };
}

module.exports = { prepareEstimateRunPrices };
