const { materialMatchTitle, normalizeUnit } = require('./materialPricePolicy');

const canonical = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru').replaceAll('ё', 'е');
function manualSources(entry) {
  return [...new Set((entry?.priceTracking?.sourceUrls || []).map(value => {
    try { return new URL(value).href; } catch { return String(value); }
  }))].sort();
}
function materialPriceSourceIdentity(entry, unitValue) {
  return { version: 1, active: entry?.type === 'material' && !entry.archived && entry.priceTracking?.enabled !== false,
    matchTitle: canonical(materialMatchTitle(entry)), unitId: entry?.unitId || '', unitValue: normalizeUnit(unitValue),
    packageQuantity: String(entry?.priceTracking?.packageQuantity ?? '').trim().replace(/^0+(?=\d)/u, ''),
    allowAnyDimensions: entry?.priceTracking?.allowAnyDimensions === true,
    coverageM2PerLitre: String(entry?.priceTracking?.coverageM2PerLitre ?? '').trim(),
    coatingLayers: entry?.priceTracking?.coatingLayers || 0,
    coverageSourceUrl: String(entry?.priceTracking?.coverageSourceUrl ?? '').trim(),
    packageSizeValue: String(entry?.priceTracking?.packageSizeValue ?? '').trim(),
    packageSizeUnits: Array.isArray(entry?.priceTracking?.packageSizeUnits) ? [...entry.priceTracking.packageSizeUnits].sort() : [],
    sourceUrls: manualSources(entry) };
}
function sameMaterialPriceSourceIdentity(left, right) {
  return left?.version === 1 && right?.version === 1 && left.active === true && right.active === true
    && left.matchTitle === right.matchTitle && left.unitId === right.unitId && left.unitValue === right.unitValue
    && (left.packageQuantity || '') === (right.packageQuantity || '')
    && Boolean(left.allowAnyDimensions) === Boolean(right.allowAnyDimensions)
    && (left.coverageM2PerLitre || '') === (right.coverageM2PerLitre || '')
    && (left.coatingLayers || 0) === (right.coatingLayers || 0) && (left.coverageSourceUrl || '') === (right.coverageSourceUrl || '')
    && (left.packageSizeValue || '') === (right.packageSizeValue || '') && JSON.stringify(left.packageSizeUnits || []) === JSON.stringify(right.packageSizeUnits || [])
    && Array.isArray(left.sourceUrls) && Array.isArray(right.sourceUrls)
    && JSON.stringify(left.sourceUrls) === JSON.stringify(right.sourceUrls);
}
function previousMaterialPriceSources(entry, unit, checks) {
  const identity = materialPriceSourceIdentity(entry, unit.value);
  if (!identity.active) return [];
  const matching = check => check.catalogId === entry.id && sameMaterialPriceSourceIdentity(check.sourceIdentity, identity);
  const successful = check => ['updated', 'unchanged'].includes(check.status);
  const sorted = checks.filter(successful).sort((a, b) => String(b.checkedAt || '').localeCompare(String(a.checkedAt || '')));
  const latest = sorted.find(matching);
  const observation = entry.priceObservation;
  // Old observations need their successful audit check to prove the unit and
  // identity. An exact catalog revision also rules out later configuration edits.
  const linked = sorted.find(check => check.catalogId === entry.id && check.runId === observation?.runId && check.checkedAt === observation?.checkedAt);
  const legacyMatches = linked && !linked.sourceIdentity && !identity.packageQuantity && !identity.allowAnyDimensions && !identity.coverageM2PerLitre && !identity.packageSizeValue && linked.catalogRevision === entry.revision && linked.unitId === entry.unitId
    && canonical(linked.matchTitle) === identity.matchTitle && normalizeUnit(linked.unitValue) === identity.unitValue;
  const observationMatches = observation && (sameMaterialPriceSourceIdentity(observation.sourceIdentity, identity)
    || (!observation.sourceIdentity && (sameMaterialPriceSourceIdentity(linked?.sourceIdentity, identity) || legacyMatches)));
  const offers = [...(observationMatches ? observation.offers || [] : []), ...(latest?.offers || [])];
  return [...new Set(offers.filter(offer => offer?.verified === true).flatMap(offer => {
    try {
      const url = new URL(offer.url || offer.sourceUrl);
      return url.protocol === 'https:' && !url.username && !url.password ? [url.href] : [];
    } catch { return []; }
  }))].slice(0, 10);
}
module.exports = { materialPriceSourceIdentity, sameMaterialPriceSourceIdentity, previousMaterialPriceSources };
