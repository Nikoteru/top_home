const { columns, isBaseCell, validateTemplateFormulas } = require('../../public/js/estimate-formulas');
const { EstimateValidationError } = require('./estimates');
const { createTemplateCatalogResolver } = require('./estimateTemplateCatalog');

const fields = Object.keys(columns);

function structureError() {
  return new EstimateValidationError('В расчёте можно менять позиции внутри существующих этапов и подблоков.');
}

function normalizeItem(item, type, stage, resolveCatalogItem, preserveSourceIdentity) {
  // Always validate the live catalog and consume archived occurrence allowances first.
  const resolvedIdentity = resolveCatalogItem(item, type, stage);
  const identity = preserveSourceIdentity(item) || resolvedIdentity;
  const legacyBase = item.baseCells === undefined && typeof item.base === 'boolean';
  if (!legacyBase && (!Array.isArray(item.baseCells) || item.baseCells.some((field) => !fields.includes(field)))) {
    throw new EstimateValidationError(`Проверьте базовые ячейки позиции «${identity.title}».`);
  }
  if (item.formulas !== undefined && (!item.formulas || typeof item.formulas !== 'object' || Array.isArray(item.formulas)
    || Object.keys(item.formulas).some((field) => !fields.includes(field)))) {
    throw new EstimateValidationError(`Проверьте формулы позиции «${identity.title}».`);
  }
  const baseCells = fields.filter((field) => isBaseCell(item, field));
  const formulas = {};
  for (const field of fields) {
    const expression = item.formulas?.[field];
    if (expression !== undefined && typeof expression !== 'string') {
      throw new EstimateValidationError(`Проверьте формулы позиции «${identity.title}».`);
    }
    if (!baseCells.includes(field) && expression?.trim()) formulas[field] = expression.trim();
  }
  return { ...identity, baseCells, formulas };
}

function sourceIdentityPreserver(items) {
  const identityFields = ['catalogId', 'title', 'unit', 'unitId'];
  const keyOf = (item) => JSON.stringify(identityFields.map((field) => [typeof item[field], item[field]]));
  const available = new Map();
  for (const item of items) {
    if (!item.catalogId) continue;
    const key = keyOf(item);
    const occurrence = available.get(key);
    if (occurrence) occurrence.remaining += 1;
    else available.set(key, { item, remaining: 1 });
  }
  return (item) => {
    const occurrence = available.get(keyOf(item));
    if (!occurrence?.remaining) return null;
    occurrence.remaining -= 1;
    const original = occurrence.item;
    return {
      catalogId: original.catalogId, title: original.title, unit: original.unit,
      ...(original.unitId !== undefined ? { unitId: original.unitId } : {}),
    };
  };
}

/** Freeze editable calculation rows while retaining the source's stage/group structure. */
function normalizeEstimateRunSheet(sheet, sourceTemplate, context) {
  if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet) || !Array.isArray(sheet.stages)
    || !Array.isArray(sourceTemplate?.stages) || sheet.stages.length !== sourceTemplate.stages.length) {
    throw structureError();
  }
  const resolveCatalogItem = createTemplateCatalogResolver(sourceTemplate, [], context, EstimateValidationError);
  const stages = sourceTemplate.stages.map((sourceStage, stageIndex) => {
    const stage = sheet.stages[stageIndex];
    if (!stage || stage.title !== sourceStage.title
      || (stage.stageId !== undefined && (sourceStage.stageId === undefined || String(stage.stageId) !== String(sourceStage.stageId)))
      || !Array.isArray(stage.groups) || !Array.isArray(sourceStage.groups) || stage.groups.length !== sourceStage.groups.length) {
      throw structureError();
    }
    const groups = sourceStage.groups.map((sourceGroup, groupIndex) => {
      const group = stage.groups[groupIndex];
      if (!group || !['work', 'material'].includes(sourceGroup.type) || group.type !== sourceGroup.type || !Array.isArray(group.items)) {
        throw structureError();
      }
      const preserveSourceIdentity = sourceIdentityPreserver(sourceGroup.items);
      return {
        ...structuredClone(sourceGroup),
        items: group.items.map((item) => normalizeItem(item, sourceGroup.type, sourceStage, resolveCatalogItem, preserveSourceIdentity)),
      };
    });
    return { ...structuredClone(sourceStage), groups };
  });
  const template = { ...structuredClone(sourceTemplate), stages };
  const firstError = Object.entries(validateTemplateFormulas(template))[0];
  if (firstError) throw new EstimateValidationError(`${firstError[0]}: ${firstError[1].message}`);
  return template;
}

function hasEstimateRunRowChanges(source, prepared) {
  const identity = (template) => (template?.stages || []).map((stage) => (stage.groups || []).map((group) => ({
    type: group.type,
    items: (group.items || []).map((item) => [item.title, item.unit, item.catalogId ?? null, item.unitId ?? null]),
  })));
  return JSON.stringify(identity(source)) !== JSON.stringify(identity(prepared));
}

module.exports = { normalizeEstimateRunSheet, hasEstimateRunRowChanges };
