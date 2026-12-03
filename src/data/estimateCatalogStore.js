const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const database = require('./database');
const defaultUnits = require('./estimateUnits');

const catalogTable = 'estimate_catalog';
const schemaFile = path.join(__dirname, 'estimate-catalog-schema.sql');

function readCollection(file, fallback = []) {
  try {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error(`В ${path.basename(file)} ожидается массив.`);
    return entries;
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeCollection(file, entries) {
  const temporary = `${file}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function text(value, field, { required = false, max = 500 } = {}) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string') throw new Error(`Некорректное поле «${field}».`);
  const normalized = value.trim().normalize('NFC');
  if ((required && !normalized) || normalized.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(normalized)) {
    throw new Error(`Некорректное поле «${field}».`);
  }
  return normalized;
}

function sourceValue(value, sourceName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Не указан источник строки.');
  const source = {
    key: text(value.key, 'ключ источника', { required: true, max: 1024 }),
    name: text(value.name || sourceName || '', 'файл источника', { max: 500 }),
    sheet: text(value.sheet, 'лист источника', { required: true, max: 500 }),
    row: value.row,
  };
  if (!Number.isSafeInteger(source.row) || source.row < 1) throw new Error('Некорректный номер строки источника.');
  return source;
}

function catalogValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Не указана запись справочника.');
  if (!['work', 'material'].includes(values.type)) throw new Error('Выберите тип: работа или материал.');
  if (values.archived !== undefined && typeof values.archived !== 'boolean') throw new Error('Некорректный статус архива.');
  const entry = {
    type: values.type,
    title: text(values.title, 'название', { required: true }),
    category: text(values.category, 'категория'),
    unitId: text(values.unitId, 'единица измерения', { required: true, max: 200 }),
    description: text(values.description, 'описание', { max: 10000 }),
    archived: values.archived ?? false,
  };
  if (values.price !== undefined && values.price !== '') {
    // Keep decimal precision from the source workbook; never convert prices to Number.
    if (typeof values.price !== 'string' || values.price.length > 100 || !/^\d+(?:[.,]\d+)?$/u.test(values.price)) {
      throw new Error('Цена должна быть неотрицательной десятичной строкой.');
    }
    entry.price = values.price.replace(',', '.').replace(/^0+(?=\d)/u, '');
  }
  if (values.source !== undefined) entry.source = sourceValue(values.source);
  return entry;
}

function invalid(error) {
  return { status: 422, error: error.message };
}

function unitKey(value) {
  // Packaging and transport units (for example 10л. and рейс) remain distinct units.
  return value.trim().replace(/\s+/gu, ' ').normalize('NFC').toLocaleLowerCase('ru-RU');
}

function importRows(rows, sourceName) {
  if (!Array.isArray(rows)) return { ...invalid(new Error('Ожидается список строк импорта.')), errors: [] };
  const normalized = [];
  const errors = [];
  rows.forEach((row, index) => {
    try {
      const source = sourceValue(row?.source, sourceName);
      const unit = text(row.unit, 'единица измерения', { required: true, max: 200 }).replace(/\s+/gu, ' ');
      const values = catalogValues({ ...row, source, unitId: 'pending', archived: false });
      delete values.unitId;
      normalized.push({ values, unit });
    } catch (error) {
      errors.push({ row: row?.source?.row || index + 1, error: error.message });
    }
  });
  if (errors.length) return { status: 422, error: 'Импорт отменён: исправьте строки с ошибками.', errors };
  return { rows: normalized };
}

function planImport(rows, entries, units) {
  const sources = new Map(entries.filter((entry) => entry.source?.key).map((entry) => [entry.source.key, entry]));
  const unitsByKey = new Map(units.map((unit) => [unitKey(unit.value), unit]));
  const addedUnits = [];
  const addedEntries = [];
  const preview = [];
  for (const { values, unit } of rows) {
    const existing = sources.get(values.source.key);
    if (existing) {
      const currentUnit = units.find(({ id }) => id === existing.unitId) || addedUnits.find(({ id }) => id === existing.unitId);
      preview.push({ ...existing, unit: currentUnit?.value || unit, action: 'skip' });
      continue;
    }
    let resolvedUnit = unitsByKey.get(unitKey(unit));
    if (!resolvedUnit) {
      resolvedUnit = { id: randomUUID(), value: unit, label: unit };
      unitsByKey.set(unitKey(unit), resolvedUnit);
      addedUnits.push(resolvedUnit);
    }
    const entry = { ...values, unitId: resolvedUnit.id, id: randomUUID(), revision: 1 };
    addedEntries.push(entry);
    sources.set(values.source.key, entry);
    preview.push({ ...entry, unit: resolvedUnit.value, action: 'create' });
  }
  const counts = { total: rows.length, created: addedEntries.length, skipped: rows.length - addedEntries.length, unitsCreated: addedUnits.length };
  return { addedEntries, addedUnits, result: { ...counts, counts, preview, applied: false } };
}

function savedEntry(id, revision, values, current, units, entries) {
  if (id && !current) return { status: 404 };
  if (current && current.revision !== revision) return { status: 409, error: 'Запись уже изменена. Обновите страницу.' };
  let normalized;
  try {
    normalized = catalogValues({ ...values, ...(current?.source ? { source: current.source } : {}) });
  } catch (error) {
    return invalid(error);
  }
  if (!units.some((unit) => unit.id === normalized.unitId)) return { status: 422, error: 'Единица измерения не существует.' };
  if (normalized.source && entries.some((entry) => entry.id !== id && entry.source?.key === normalized.source.key)) {
    return { status: 409, error: 'Эта строка источника уже импортирована.' };
  }
  return { ...normalized, id: id || randomUUID(), revision: (current?.revision || 0) + 1 };
}

function createFileEstimateCatalogStore(directory) {
  const catalogFile = path.join(directory, 'estimate-catalog.json');
  const unitsFile = path.join(directory, 'estimate-units.json');
  const getCatalogEntries = () => readCollection(catalogFile);
  const getUnits = () => readCollection(unitsFile, defaultUnits.map((unit, index) => ({ ...unit, id: String(index + 1) })));

  function saveCatalogEntry(id, revision, values) {
    const entries = getCatalogEntries();
    const current = entries.find((entry) => entry.id === id);
    const saved = savedEntry(id, revision, values, current, getUnits(), entries);
    if (saved.status) return saved;
    if (current) entries[entries.indexOf(current)] = saved;
    else entries.push(saved);
    writeCollection(catalogFile, entries);
    return { id: saved.id, revision: saved.revision };
  }

  function importCatalogEntries(rows, { apply = false, sourceName } = {}) {
    const validated = importRows(rows, sourceName);
    if (validated.status) return validated;
    const entries = getCatalogEntries();
    const units = getUnits();
    const plan = planImport(validated.rows, entries, units);
    if (apply !== true || !plan.addedEntries.length) return { ...plan.result, applied: apply === true };
    // Validation finishes before any write. Units are committed first so every catalog
    // reference resolves; restore them if committing the catalog fails.
    const previousUnits = fs.existsSync(unitsFile) ? fs.readFileSync(unitsFile) : null;
    try {
      if (plan.addedUnits.length) writeCollection(unitsFile, [...units, ...plan.addedUnits]);
      writeCollection(catalogFile, [...entries, ...plan.addedEntries]);
    } catch (error) {
      if (plan.addedUnits.length) {
        if (previousUnits === null) {
          if (fs.existsSync(unitsFile)) fs.unlinkSync(unitsFile);
        } else {
          const temporary = `${unitsFile}.tmp`;
          fs.writeFileSync(temporary, previousUnits, { mode: 0o600 });
          fs.renameSync(temporary, unitsFile);
        }
      }
      throw error;
    }
    return { ...plan.result, applied: true };
  }

  return { getCatalogEntries, saveCatalogEntry, importCatalogEntries, ensureCatalogSchema: () => ({ ready: true }) };
}

function createPostgresEstimateCatalogStore(db) {
  const listUnits = async (client) => (await client.query('SELECT data FROM estimate_units ORDER BY position DESC, id')).rows.map(({ data }) => data);
  const listEntries = async (client) => (await client.query(`SELECT data FROM ${catalogTable} ORDER BY position, id`)).rows.map(({ data }) => data);
  const catalogExists = async (client) => (await client.query("SELECT to_regclass('top_home.estimate_catalog') IS NOT NULL AS ready")).rows[0].ready;
  const createSchema = (client) => client.query(fs.readFileSync(schemaFile, 'utf8'));

  async function getCatalogEntries() {
    return await catalogExists(db) ? listEntries(db) : [];
  }

  function ensureCatalogSchema() {
    return db.transaction(async (client) => {
      await createSchema(client);
      return { ready: true };
    });
  }

  async function saveCatalogEntry(id, revision, values) {
    try {
      return await db.transaction(async (client) => {
        if (!await catalogExists(client)) return { status: 422, error: 'Сначала выполните миграцию справочника.' };
        await client.query(`LOCK TABLE ${catalogTable} IN SHARE ROW EXCLUSIVE MODE`);
        const entries = await listEntries(client);
        const current = entries.find((entry) => entry.id === id);
        const saved = savedEntry(id, revision, values, current, await listUnits(client), entries);
        if (saved.status) return saved;
        if (current) {
          const updated = await client.query(`UPDATE ${catalogTable} SET data = $2, revision = $3 WHERE id = $1 AND revision = $4`,
            [saved.id, saved, saved.revision, revision]);
          if (!updated.rowCount) return { status: 409, error: 'Запись уже изменена. Обновите страницу.' };
        } else {
          await client.query(`INSERT INTO ${catalogTable} (id, data, revision, position)
            VALUES ($1, $2, $3, (SELECT COALESCE(MAX(position), 0) + 1 FROM ${catalogTable}))`, [saved.id, saved, saved.revision]);
        }
        return { id: saved.id, revision: saved.revision };
      });
    } catch (error) {
      if (error.code === '23503') return { status: 422, error: 'Единица измерения не существует.' };
      if (error.code === '23505') return { status: 409, error: 'Эта строка источника уже импортирована.' };
      if (error.code === '23514') return { status: 422, error: 'Некорректная запись справочника.' };
      throw error;
    }
  }

  function importCatalogEntries(rows, { apply = false, sourceName } = {}) {
    const validated = importRows(rows, sourceName);
    if (validated.status) return Promise.resolve(validated);
    return db.transaction(async (client) => {
      // Only an explicit applying import or migration may create this table.
      if (apply === true) {
        await createSchema(client);
        await client.query('LOCK TABLE estimate_units IN SHARE ROW EXCLUSIVE MODE');
        await client.query(`LOCK TABLE ${catalogTable} IN SHARE ROW EXCLUSIVE MODE`);
      }
      const entries = await catalogExists(client) ? await listEntries(client) : [];
      const plan = planImport(validated.rows, entries, await listUnits(client));
      if (apply !== true) return plan.result;
      for (const unit of plan.addedUnits) {
        await client.query(`INSERT INTO estimate_units (id, data, position)
          VALUES ($1, $2, (SELECT COALESCE(MIN(position), 0) - 1 FROM estimate_units))`, [unit.id, unit]);
      }
      for (const entry of plan.addedEntries) {
        await client.query(`INSERT INTO ${catalogTable} (id, data, revision, position)
          VALUES ($1, $2, $3, (SELECT COALESCE(MAX(position), 0) + 1 FROM ${catalogTable}))`, [entry.id, entry, entry.revision]);
      }
      return { ...plan.result, applied: true };
    });
  }

  return { getCatalogEntries, saveCatalogEntry, importCatalogEntries, ensureCatalogSchema };
}

const store = database.enabled ? createPostgresEstimateCatalogStore(database) : createFileEstimateCatalogStore(__dirname);

module.exports = { ...store, createFileEstimateCatalogStore, createPostgresEstimateCatalogStore };
