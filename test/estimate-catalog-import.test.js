const assert = require('node:assert/strict');
const test = require('node:test');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { EstimateValidationError } = require('../src/utils/estimates');
const {
  EstimateCatalogImportError, normalizeCatalogUnit, parseEstimateCatalogWorkbook,
} = require('../src/utils/estimateCatalogImport');

function fixture({ positions = true } = {}) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Смета');
  function section(label) {
    const row = sheet.addRow([label]);
    sheet.mergeCells(row.number, 1, row.number, 6);
    return row;
  }
  function subtotal(label) {
    const row = sheet.addRow([label, null, null, null, null, 999999]);
    sheet.mergeCells(row.number, 1, row.number, 5);
    return row;
  }
  section('Расчёт из Excel');
  sheet.addRow(['Шаблон', 'Пример']);
  sheet.addRow(['№', 'Наименование', 'Ед. изм.', 'Цена за ед.', 'Количество', 'Сумма']);
  section('Этап · Фундамент');
  section('Материалы');
  if (positions) {
    sheet.addRow([1, ' Антисептик\nдля дерева ', '10л.', 123.4567, 45, 99]);
    sheet.addRow([7, 'Сваи', 'шт', '9007199254740993.125000', 0, { formula: '1/0', result: { error: '#DIV/0!' } }]);
    sheet.addRow([42]);
    subtotal('Итого по подблоку');
    section('Работы');
    sheet.addRow([1, 'Настил обрешетки', 'м2', 1.25, 2, 2.5]);
    sheet.addRow([1, 'Настил обрешетки', 'м²', 2.5, 2, 5]);
    subtotal('Итого по этапу');
    section('Этап · Доставка');
    section('Работы');
    sheet.addRow([1, 'Доставка', 'рейс', '1\u00a0234,5678', 1, 1234.5678]);
    subtotal('Итого по смете');
  }
  return { workbook, sheet, section, subtotal };
}

async function parse(workbook, options) {
  return parseEstimateCatalogWorkbook(await workbook.xlsx.writeBuffer(), options);
}

test('catalog import keeps every position, custom units, stage and exact default price, excluding totals and quantities', async () => {
  const { workbook } = fixture();
  const appendix = workbook.addWorksheet('Прибыль');
  appendix.addRow(['Эти данные не являются справочником']);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const original = Buffer.from(buffer);
  const result = await parseEstimateCatalogWorkbook(buffer, { sourceName: 'C:\\Downloads\\Пример.xlsx' });
  assert.deepEqual(buffer, original);
  assert.deepEqual(result.summary, {
    sourceName: 'Пример.xlsx', sheet: 'Смета', total: 5, materials: 2, works: 3,
    stages: ['Фундамент', 'Доставка'], units: ['10л.', 'шт.', 'м²', 'рейс'],
  });
  assert.deepEqual(result.rows.map(({ type, title, category, unit, price, source }) => ({
    type, title, category, unit, price, row: source.row,
  })), [
    { type: 'material', title: 'Антисептик для дерева', category: 'Фундамент', unit: '10л.', price: '123.4567', row: 6 },
    { type: 'material', title: 'Сваи', category: 'Фундамент', unit: 'шт.', price: '9007199254740993.125000', row: 7 },
    { type: 'work', title: 'Настил обрешетки', category: 'Фундамент', unit: 'м²', price: '1.25', row: 11 },
    { type: 'work', title: 'Настил обрешетки', category: 'Фундамент', unit: 'м²', price: '2.5', row: 12 },
    { type: 'work', title: 'Доставка', category: 'Доставка', unit: 'рейс', price: '1234.5678', row: 16 },
  ]);
  assert.equal(new Set(result.rows.map((row) => row.source.key)).size, 5);
  assert.ok(result.rows.every((row) => row.source.sheet === 'Смета' && row.source.name === 'Пример.xlsx'));
  assert.ok(result.rows.every((row) => !('quantity' in row) && !('amount' in row)));
});

test('row identity survives renamed exports, workbook titles, changed prices and amounts and equivalent unit spelling', async () => {
  const { workbook, sheet } = fixture();
  const first = await parse(workbook, { sourceName: 'Первый экспорт.xlsx' });
  sheet.getCell('A1').value = 'Другой расчёт';
  sheet.getCell('B2').value = 'Название файла не определяет шаблон';
  sheet.getCell('C7').value = 'шт.';
  sheet.getCell('C11').value = 'м²';
  sheet.getCell('D6').value = 987.6543;
  sheet.getCell('E6').value = 9999;
  sheet.getCell('F6').value = 8888;
  const second = await parse(workbook, { sourceName: 'Второй экспорт.xlsx' });
  assert.deepEqual(first.rows.map((row) => row.source.key), second.rows.map((row) => row.source.key));
  assert.notEqual(first.rows[0].price, second.rows[0].price);
  assert.notEqual(first.rows[0].source.name, second.rows[0].source.name);
});

test('catalog unit aliases preserve dimensions and custom packaging', () => {
  for (const [value, expected] of [
    ['м2', 'м²'], ['м²', 'м²'], ['м3', 'м³'], ['м³', 'м³'], [' ШТ ', 'шт.'],
    ['шт.', 'шт.'], [' пог.м ', 'пог. м'], ['пог. м', 'пог. м'], ['пог м', 'пог. м'],
    ['10л.', '10л.'], ['рейс', 'рейс'], ['  канистра  10 л  ', 'канистра 10 л'],
    ['constructor', 'constructor'], ['л', 'л'],
  ]) assert.equal(normalizeCatalogUnit(value), expected);
});

test('numeric XLSX values retain digits beyond JavaScript Number precision and expand scientific notation exactly', async () => {
  const { workbook } = fixture();
  const archive = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  const file = archive.file('xl/worksheets/sheet1.xml');
  const xml = (await file.async('string'))
    .replace(/(<c\b[^>]*\br="D6"[^>]*><v>)[^<]*(<\/v>)/, '$19007199254740993.123456789012345$2')
    .replace(/(<c\b[^>]*\br="D11"[^>]*><v>)[^<]*(<\/v>)/, '$11.2300e-7$2');
  archive.file(file.name, xml);
  const { rows } = await parseEstimateCatalogWorkbook(await archive.generateAsync({ type: 'nodebuffer' }));
  assert.equal(rows[0].price, '9007199254740993.123456789012345');
  assert.equal(rows[2].price, '0.00000012300');
});

test('formulas import their saved exact price result and reject absent or erroneous results', async () => {
  const { workbook, sheet } = fixture();
  sheet.getCell('D6').value = { formula: '1/8', result: 0.125 };
  assert.equal((await parse(workbook)).rows[0].price, '0.125');
  sheet.getCell('D6').value = { formula: '1/8' };
  await assert.rejects(parse(workbook), /D6.*сохранённый результат/u);
  sheet.getCell('D6').value = { formula: '1/0', result: { error: '#DIV/0!' } };
  await assert.rejects(parse(workbook), /D6/u);
});

test('invalid input, unrelated workbooks, unsupported headers and empty estimates produce validation errors', async () => {
  await assert.rejects(parseEstimateCatalogWorkbook(Buffer.from('not an xlsx')), EstimateCatalogImportError);
  await assert.rejects(parseEstimateCatalogWorkbook(Buffer.alloc(0)), EstimateValidationError);
  await assert.rejects(parseEstimateCatalogWorkbook(null), /XLSX/u);
  const unrelated = new ExcelJS.Workbook();
  unrelated.addWorksheet('Данные');
  await assert.rejects(parse(unrelated), /отсутствует лист «Смета»/u);
  const { workbook, sheet } = fixture();
  sheet.getCell('D3').value = 'Другая колонка';
  await assert.rejects(parse(workbook), /Неизвестный формат/u);
  await assert.rejects(parse(fixture({ positions: false }).workbook), /не найдены позиции/u);
});

test('invalid item rows fail the whole import instead of silently importing the remaining positions', async () => {
  const invalidCases = [
    ['A4', 'Фундамент', /неизвестный раздел|проверьте номер/u],
    ['A5', 'Другой подблок', /неизвестный раздел/u],
    ['A6', null, /номер позиции/u],
    ['B6', null, /наименования/u],
    ['C6', null, /единицы измерения/u],
    ['D6', null, /D6/u],
    ['D6', -1, /D6/u],
    ['D6', '12 34,56', /D6/u],
    ['D6', '1.2.3', /D6/u],
    ['D6', '1e1000', /длинная/u],
    ['D6', new Date('2026-01-01T00:00:00Z'), /D6/u],
  ];
  for (const [address, value, message] of invalidCases) {
    const { workbook, sheet } = fixture();
    sheet.getCell(address).value = value;
    await assert.rejects(parse(workbook), (error) => {
      assert.ok(error instanceof EstimateCatalogImportError, address);
      assert.match(error.message, message, address);
      return true;
    });
  }
  const { workbook, sheet } = fixture();
  sheet.getCell('A10').value = 'Этап · Новый этап';
  await assert.rejects(parse(workbook), /подблоке «Материалы» или «Работы»/u);
});
