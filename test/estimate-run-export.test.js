const assert = require('node:assert/strict');
const test = require('node:test');
const { getWorksheetRows, evaluateEstimate } = require('../public/js/estimate-formulas');
const { buildEstimateWorkbook } = require('../src/utils/estimateWorkbook');
const { referenceProfitSections } = require('../src/utils/estimateReferenceProfitFormulas');
const { hasEstimateRunRowChanges } = require('../src/utils/estimateRunSheet');

function referenceRun() {
  const titles = ['Фундамент', 'Стены', 'Кровля', 'Окна двери', 'Отделка',
    'Сантехника, электрика, финишные работы.', 'Доставка разгрузка'];
  const referenceProfit = { stageLabels: {}, positions: {} };
  const template = {
    id: 'reference-template', revision: 1, title: 'Исходный шаблон', isTemplate: true,
    stages: referenceProfitSections.map(({ groups }, stageIndex) => ({
      title: titles[stageIndex],
      groups: groups.map(({ type, firstRow, lastRow }) => {
        referenceProfit.stageLabels[firstRow] = titles[stageIndex];
        return {
          type,
          items: Array.from({ length: lastRow - firstRow + 1 }, (_, offset) => {
            const row = firstRow + offset;
            referenceProfit.positions[row] = { name: `Позиция ${row}`, unit: 'м3' };
            return { title: `Позиция ${row}`, unit: 'м³', baseCells: ['price', 'quantity'], formulas: {} };
          }),
        };
      }),
    })),
  };
  return {
    title: 'Расчёт', template,
    entries: Object.fromEntries([...getWorksheetRows(template).keys()].map((row) => [row, { price: '10', quantity: '2' }])),
    referencePaymentSchedule: {
      contractLabel: '№ Тест от', contractDate: 45922,
      payments: Array.from({ length: 9 }, (_, index) => ({ description: `Платёж ${index + 1}`, amountInWords: '' })),
      totalInWords: '',
    },
    referenceConstructionSchedule: { stages: titles.map((name) => ({ name, amountInWords: '', notes: '' })), totalInWords: '' },
    referenceProfit,
  };
}

test('unmarked runs retain the original reference appendix format and semantic unit spelling', () => {
  const run = referenceRun();
  const before = structuredClone(run);
  const workbook = buildEstimateWorkbook(run, { includeAppendices: true });
  assert.equal(workbook.getWorksheet('Приложение№3').pageSetup.printArea, 'A1:F16');
  assert.equal(workbook.getWorksheet('Приложение№4').pageSetup.printArea, 'A1:G13');
  const profit = workbook.getWorksheet('Прибыль');
  assert.equal(profit.pageSetup.printArea, 'A1:G134');
  assert.equal(profit.getCell('D4').value, 'м3');
  assert.deepEqual(run, before);
});

test('custom rows use current units, identities and sums in all generic appendices despite matching reference row counts', () => {
  const run = referenceRun();
  const source = structuredClone(run.template);
  Object.assign(run.template.stages[0].groups[0].items[0], {
    catalogId: 'new-material', unitId: 'trip', title: 'Доставка новой позиции', unit: 'рейс',
  });
  run.entries[4] = { price: '123.45', quantity: '3' };
  run.customRows = hasEstimateRunRowChanges(source, run.template);
  assert.equal(run.customRows, true);
  assert.equal(getWorksheetRows(run.template).size, 104);
  const before = structuredClone(run);
  const workbook = buildEstimateWorkbook(run, { includeAppendices: true });
  const sheet = workbook.getWorksheet('Смета');
  assert.equal(sheet.getCell('B6').value, 'Доставка новой позиции');
  assert.equal(sheet.getCell('C6').value, 'рейс');
  assert.equal(sheet.getCell('F6').value, 370.35);
  const payments = workbook.getWorksheet('Приложение№3');
  const schedule = workbook.getWorksheet('Приложение№4');
  const profit = workbook.getWorksheet('Прибыль');
  assert.equal(payments.getCell('A1').value, 'Приложение №3 · График платежей');
  assert.equal(schedule.getCell('A1').value, 'Приложение №4. График строительства');
  assert.equal(profit.getCell('A1').value, 'Прибыль по смете');
  const profitPosition = profit.getRows(1, profit.rowCount).find((row) => row.getCell('B').value?.result === 'Доставка новой позиции');
  assert.ok(profitPosition);
  assert.equal(profitPosition.getCell('C').value.result, 'рейс');
  assert.equal(profitPosition.getCell('F').value.result, 370.35);
  assert.match(profitPosition.getCell('C').value.formula, /'Смета'!C6/u);
  const { amountCents } = evaluateEstimate(run.template, run.entries);
  const total = Number(Object.values(amountCents).reduce((sum, value) => sum + BigInt(value ?? 0), 0n)) / 100;
  assert.equal(payments.getCell('G3').value.result, total);
  const firstStageTotal = [370.35, 20, 20, 20, 20].reduce((sum, value) => sum + value, 0);
  assert.ok(Math.abs(schedule.getCell('F6').value.result - firstStageTotal) < 1e-9);
  assert.deepEqual(run, before, 'export must retain saved reference metadata and the frozen run');
});
