const { createHash } = require('node:crypto');
const path = require('node:path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { EstimateValidationError } = require('./estimates');

class EstimateCatalogImportError extends EstimateValidationError {}

function normalizedText(value) {
  return String(value ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ');
}

function normalizeCatalogUnit(value) {
  const unit = normalizedText(value);
  const aliases = {
    'м2': 'м²', 'м²': 'м²', 'м^2': 'м²',
    'м3': 'м³', 'м³': 'м³', 'м^3': 'м³',
    'шт': 'шт.', 'шт.': 'шт.',
    'пог.м': 'пог. м', 'погм': 'пог. м',
    'компл': 'компл.', 'компл.': 'компл.',
    'рул': 'рул.', 'рул.': 'рул.',
    'упак': 'упак.', 'упак.': 'упак.',
  };
  const key = unit.toLocaleLowerCase('ru-RU').replace(/\s/gu, '');
  return Object.hasOwn(aliases, key) ? aliases[key] : unit;
}

function validation(message) {
  throw new EstimateCatalogImportError(message);
}

function decodeXml(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (_, entity) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)));
    return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }[entity];
  });
}

function xmlAttributes(tag) {
  return Object.fromEntries(Array.from(tag.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs),
    ([, key, , value]) => [key, decodeXml(value)]));
}

async function numericCellValues(archive, sheetName) {
  const workbookXml = await archive.file('xl/workbook.xml')?.async('string');
  const relationshipsXml = await archive.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (!workbookXml || !relationshipsXml) validation('Не удалось прочитать структуру XLSX.');
  const sheet = Array.from(workbookXml.matchAll(/<(?:[\w.-]+:)?sheet\b[^>]*>/g),
    ([tag]) => xmlAttributes(tag)).find((entry) => entry.name === sheetName);
  const relationship = Array.from(relationshipsXml.matchAll(/<(?:[\w.-]+:)?Relationship\b[^>]*>/g),
    ([tag]) => xmlAttributes(tag)).find((entry) => entry.Id === sheet?.['r:id']);
  if (!relationship?.Target || relationship.TargetMode === 'External') {
    validation('Не удалось прочитать лист «Смета» в XLSX.');
  }
  const target = relationship.Target.startsWith('/')
    ? relationship.Target.slice(1)
    : path.posix.normalize(path.posix.join('xl', relationship.Target));
  const xml = await archive.file(target)?.async('string');
  if (!xml) validation('Не удалось прочитать лист «Смета» в XLSX.');

  // ExcelJS has already parsed the XML. Keep its original numeric lexemes as well:
  // conversion to a JavaScript Number can lose digits before catalog validation.
  const numbers = new Map();
  for (const [, attributes, body] of xml.matchAll(/<(?:[\w.-]+:)?c\b(?![^>]*\/>)([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?c>/g)) {
    const cell = xmlAttributes(attributes);
    if (cell.t && cell.t !== 'n') continue;
    const value = body.match(/<(?:[\w.-]+:)?v\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?v>/)?.[1];
    if (cell.r && value !== undefined) numbers.set(cell.r, value.trim());
  }
  return numbers;
}

function decimalPrice(value, address) {
  let text = normalizedText(value);
  if (/\s/u.test(text)) {
    if (!/^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/u.test(text)) {
      validation(`Ячейка ${address}: укажите неотрицательную цену числом.`);
    }
    text = text.replace(/ /g, '');
  }
  const match = text.match(/^\+?(\d+)(?:[.,](\d+))?(?:e([+-]?\d+))?$/i);
  if (!match) validation(`Ячейка ${address}: укажите неотрицательную цену числом.`);
  const [, whole, fraction = '', exponent = '0'] = match;
  const power = Number(exponent);
  if (!Number.isSafeInteger(power) || Math.abs(power) > 100) {
    validation(`Ячейка ${address}: цена слишком длинная для справочника.`);
  }
  const digits = whole + fraction;
  const point = whole.length + power;
  let result;
  if (point <= 0) result = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) result = digits + '0'.repeat(point - digits.length);
  else result = `${digits.slice(0, point)}.${digits.slice(point)}`;
  result = result.replace(/^0+(?=\d)/, '');
  if (result.length > 100) validation(`Ячейка ${address}: цена слишком длинная для справочника.`);
  return result;
}

function readPrice(cell, numbers) {
  const value = cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
  if (typeof value === 'number') {
    const original = numbers.get(cell.address);
    if (!Number.isFinite(value) || original === undefined) {
      validation(`Ячейка ${cell.address}: не удалось прочитать точную цену.`);
    }
    return decimalPrice(original, cell.address);
  }
  if (typeof value === 'string') return decimalPrice(value, cell.address);
  validation(`Ячейка ${cell.address}: укажите цену; для формулы нужен сохранённый результат.`);
}

function isTableHeader(row) {
  const headers = ['№', 'наименование', 'едизм', 'ценазаед', 'количество', 'сумма'];
  return headers.every((header, index) => !row.getCell(index + 1).isMerged
    && normalizedText(row.getCell(index + 1).text).toLocaleLowerCase('ru-RU').replace(/[\s.,₽]/gu, '') === header);
}

function isSection(row) {
  const first = row.getCell(1);
  const second = row.getCell(2);
  return (second.isMerged && second.master.address === first.address)
    || [2, 3, 4, 5, 6].every((index) => !normalizedText(row.getCell(index).text));
}

async function parseEstimateCatalogWorkbook(buffer, { sourceName = 'Смета.xlsx' } = {}) {
  if (!(buffer instanceof Uint8Array) || buffer.byteLength === 0) {
    validation('Загрузите файл сметы в формате XLSX.');
  }
  const workbook = new ExcelJS.Workbook();
  let archive;
  try {
    [, archive] = await Promise.all([workbook.xlsx.load(buffer), JSZip.loadAsync(buffer)]);
  } catch {
    validation('Не удалось открыть XLSX. Выберите экспорт сметы в формате XLSX, а не XLS.');
  }
  const sheet = workbook.getWorksheet('Смета');
  if (!sheet) validation('В XLSX отсутствует лист «Смета».');
  let headerRow;
  sheet.eachRow((row) => {
    if (headerRow === undefined && isTableHeader(row)) headerRow = row.number;
  });
  if (headerRow === undefined) {
    validation('Неизвестный формат сметы: нужны колонки №, Наименование, Ед. изм., Цена за ед., Количество, Сумма.');
  }
  const numbers = await numericCellValues(archive, sheet.name);
  const name = path.win32.basename(path.posix.basename(normalizedText(sourceName))) || 'Смета.xlsx';
  const rows = [];
  let category = '';
  let type;
  sheet.eachRow((row) => {
    if (row.number <= headerRow) return;
    const marker = normalizedText(row.getCell(1).text);
    const title = normalizedText(row.getCell(2).text);
    const unit = normalizeCatalogUnit(row.getCell(3).text);
    if (/^итого(?:\s|$)/iu.test(marker)) return;
    if (/^\d+$/u.test(marker) && !title && !unit && !normalizedText(row.getCell(4).text)) return;
    if (isSection(row)) {
      const stage = marker.match(/^этап\s*·\s*(.+)$/iu);
      if (stage) {
        category = normalizedText(stage[1]);
        type = undefined;
        return;
      }
      const lower = marker.toLocaleLowerCase('ru-RU');
      const group = lower === 'материалы' ? 'material' : lower === 'работы' ? 'work' : undefined;
      if (group) {
        if (!category) validation(`Строка ${row.number}: перед подблоком укажите «Этап · Название».`);
        type = group;
        return;
      }
      if (!marker) return;
      validation(`Строка ${row.number}: неизвестный раздел сметы.`);
    }
    if (!title && !unit && !normalizedText(row.getCell(4).text)) return;
    if (!/^[1-9]\d*$/u.test(marker)) validation(`Строка ${row.number}: проверьте номер позиции.`);
    if (!category || !type) validation(`Строка ${row.number}: позиция должна находиться в подблоке «Материалы» или «Работы» своего этапа.`);
    if (!title || !unit || row.getCell(2).isMerged || row.getCell(3).isMerged || row.getCell(4).isMerged) {
      validation(`Строка ${row.number}: заполните отдельные ячейки наименования, единицы измерения и цены.`);
    }
    rows.push({
      type, title, category, unit, price: readPrice(row.getCell(4), numbers),
      source: { name, sheet: sheet.name, row: row.number },
    });
  });
  if (!rows.length) validation('На листе «Смета» не найдены позиции материалов или работ.');
  // Identity follows the exported template layout, not its filename, quantities,
  // calculated totals or prices. Reimporting another export finds the same rows.
  const structure = rows.map((row) => [row.source.row, row.type, row.category, row.title, row.unit]
    .map((value) => typeof value === 'string' ? value.toLocaleLowerCase('ru-RU') : value));
  const fingerprint = createHash('sha256').update(JSON.stringify([sheet.name, structure])).digest('hex');
  for (const row of rows) row.source.key = `estimate-catalog:v1:${fingerprint}:${row.source.row}`;
  return {
    rows,
    summary: {
      sourceName: name, sheet: sheet.name, total: rows.length,
      materials: rows.filter((row) => row.type === 'material').length,
      works: rows.filter((row) => row.type === 'work').length,
      stages: [...new Set(rows.map((row) => row.category))],
      units: [...new Set(rows.map((row) => row.unit))],
    },
  };
}

module.exports = { EstimateCatalogImportError, normalizeCatalogUnit, parseEstimateCatalogWorkbook };
