function matchKey(value) {
  return typeof value === 'string'
    ? value.trim().replace(/\s+/gu, ' ').normalize('NFC').toLocaleLowerCase('ru-RU')
    : '';
}

function stageKey(stage, constructionStages) {
  if (stage?.stageId !== undefined) return `id:${String(stage.stageId)}`;
  const matches = constructionStages.filter((entry) => matchKey(entry.title) === matchKey(stage?.title));
  return matches.length === 1 ? `id:${String(matches[0].id)}` : `title:${stage?.title}`;
}

function contextLists(context, ValidationError = Error) {
  if (!context || !Array.isArray(context.catalogEntries) || !Array.isArray(context.estimateUnits)) {
    throw new ValidationError('Не удалось загрузить справочник работ, материалов и единиц измерения.');
  }
  return context;
}

function itemIdentity(entry, unit) {
  return { catalogId: entry.id, unitId: unit.id, title: entry.title, unit: unit.value };
}

/** Prepare an editor draft without changing the saved template or any run snapshot. */
function bindEstimateTemplateCatalog(template, context) {
  const { catalogEntries, estimateUnits } = contextLists(context);
  const prepared = structuredClone(template);
  const units = new Map(estimateUnits.map((unit) => [unit.id, unit]));
  const entries = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  for (const stage of prepared.stages || []) {
    for (const group of stage.groups || []) {
      for (const item of group.items || []) {
        if (item.catalogId) {
          const entry = entries.get(item.catalogId);
          const unit = entry && units.get(entry.unitId);
          if (entry?.type === group.type && unit) Object.assign(item, itemIdentity(entry, unit));
          continue;
        }
        let matches = catalogEntries.filter((entry) => !entry.archived && entry.type === group.type
          && matchKey(entry.title) === matchKey(item.title)
          && units.has(entry.unitId) && matchKey(units.get(entry.unitId).value) === matchKey(item.unit));
        if (matches.length > 1) matches = matches.filter((entry) => matchKey(entry.category) === matchKey(stage.title));
        if (matches.length === 1) Object.assign(item, itemIdentity(matches[0], units.get(matches[0].unitId)));
      }
    }
  }
  return prepared;
}

/** Resolve submitted row identity against trusted catalog records and old-row budgets. */
function createTemplateCatalogResolver(existing, constructionStages, context, ValidationError = Error) {
  const { catalogEntries, estimateUnits } = contextLists(context, ValidationError);
  const units = new Map(estimateUnits.map((unit) => [unit.id, unit]));
  const entries = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  const legacyRows = new Map();
  const linkedRows = new Map();
  const keyOf = (stage, type, identity) => JSON.stringify([stageKey(stage, constructionStages), type, ...identity]);
  for (const stage of existing?.stages || []) {
    for (const group of stage.groups || []) {
      for (const item of group.items || []) {
        if (item.catalogId) {
          const key = keyOf(stage, group.type, [item.catalogId]);
          linkedRows.set(key, (linkedRows.get(key) || 0) + 1);
        } else {
          const key = keyOf(stage, group.type, [item.title?.trim(), item.unit?.trim()]);
          if (!legacyRows.has(key)) legacyRows.set(key, []);
          legacyRows.get(key).push(item);
        }
      }
    }
  }

  return (item, type, stage) => {
    const catalogId = item?.catalogId;
    if (catalogId !== undefined && catalogId !== null && catalogId !== '') {
      if (typeof catalogId !== 'string') throw new ValidationError('Выберите позицию из справочника.');
      const entry = entries.get(catalogId);
      if (!entry) throw new ValidationError('Позиция справочника не найдена. Выберите другую позицию.');
      if (entry.type !== type) {
        throw new ValidationError(type === 'work'
          ? 'В подблок «Работы» можно добавить только работу из справочника.'
          : 'В подблок «Материалы» можно добавить только материал из справочника.');
      }
      const unit = units.get(entry.unitId);
      if (!unit) throw new ValidationError(`Единица измерения позиции «${entry.title}» не найдена.`);
      if (entry.archived) {
        const key = keyOf(stage, type, [catalogId]);
        const available = linkedRows.get(key) || 0;
        if (!available) throw new ValidationError(`Позиция «${entry.title}» в архиве. Выберите доступную позицию.`);
        linkedRows.set(key, available - 1);
      }
      return itemIdentity(entry, unit);
    }
    const key = keyOf(stage, type, [typeof item?.title === 'string' ? item.title.trim() : null,
      typeof item?.unit === 'string' ? item.unit.trim() : null]);
    const previous = legacyRows.get(key)?.shift();
    if (!previous) throw new ValidationError('Выберите позицию из справочника. Старую позицию можно сохранить только без изменения названия и единицы.');
    return {
      title: previous.title.trim(), unit: previous.unit.trim(),
      ...(previous.unitId ? { unitId: previous.unitId } : {}),
      ...(previous.materialId ? { materialId: previous.materialId } : {}),
    };
  };
}

module.exports = { bindEstimateTemplateCatalog, createTemplateCatalogResolver };
