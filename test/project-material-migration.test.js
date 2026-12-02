const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planMaterialMigration, migrateJson, migratePostgres } = require('../scripts/migrate-project-materials');

function legacyContent() {
  return {
    hero: { title: 'Существующий сайт' },
    contacts: { phone: '+7 (495) 123-45-67', requisites: { inn: '0123456789' } },
    calculator: { area: { min: 60, max: 400 }, blocks: [{ id: 3, title: 'Стены', options: [
      { id: 11, title: 'Клеёный брус', icon: 'timber', hint: 'Наше описание', image: '/uploads/own-cover.webp' },
      { id: 31, title: 'Оцилиндрованный брус', icon: 'timber', hint: 'Брёвна одинакового диаметра' },
    ] }] },
    houses: [{ id: 17, parameters: { 3: ['31'] }, estimateRunId: 'existing-estimate', gallery: ['/uploads/photo.webp'] }],
    portfolio: [{ id: 4, parameters: { 3: ['11'] }, photos: ['/uploads/completed.webp'] }],
    customData: { nested: ['Сохранить', 0, false] },
  };
}

function temporaryContent(t, source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'top-home-material-migration-test-'));
  const filename = path.join(directory, 'content.json');
  fs.writeFileSync(filename, source, 'utf8');
  t.after(() => {
    fs.unlinkSync(filename);
    fs.rmdirSync(directory);
  });
  return { directory, filename };
}

test('the material migration plan changes only semantic metadata and the legacy log name and is idempotent', () => {
  const content = legacyContent();
  const before = structuredClone(content);
  const plan = planMaterialMigration(content.calculator);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.changes.map(({ optionId }) => optionId), [11, 31]);
  assert.equal(plan.changes.find(({ optionId }) => optionId === 31).titleChanged, true);
  assert.deepEqual(plan.calculator.blocks[0].options.map(({ id }) => id), [11, 31]);
  assert.equal(plan.calculator.blocks[0].options[0].image, '/uploads/own-cover.webp');
  assert.equal(plan.calculator.blocks[0].options[1].hint, 'Брёвна одинакового диаметра');
  assert.deepEqual(content, before);
  const nextPlan = planMaterialMigration(plan.calculator);
  assert.equal(nextPlan.changed, false);
  assert.deepEqual(nextPlan.changes, []);
});

test('JSON migration defaults to a byte-preserving dry run and applies once without changing other site data', (t) => {
  const content = legacyContent();
  const source = JSON.stringify(content, null, 2).replace(/\n/g, '\r\n') + '\r\n';
  const { directory, filename } = temporaryContent(t, source);
  const checked = migrateJson(filename);
  assert.equal(checked.mode, 'dry-run');
  assert.equal(checked.changed, true);
  assert.equal(checked.applied, false);
  assert.equal(fs.readFileSync(filename, 'utf8'), source);
  assert.deepEqual(fs.readdirSync(directory), ['content.json']);

  const applied = migrateJson(filename, { apply: true });
  assert.equal(applied.applied, true);
  const updatedSource = fs.readFileSync(filename, 'utf8');
  const updated = JSON.parse(updatedSource);
  assert.deepEqual(updated, { ...content, calculator: planMaterialMigration(content.calculator).calculator });
  assert.doesNotMatch(updatedSource, /[^\r]\n/, 'the source line-ending convention is retained');
  assert.ok(updatedSource.endsWith('\r\n'));
  assert.deepEqual(updated.houses[0].parameters[3], ['31']);
  assert.deepEqual(updated.portfolio[0].parameters[3], ['11']);
  assert.deepEqual(fs.readdirSync(directory), ['content.json'], 'temporary migration files are cleaned up');
  const again = migrateJson(filename, { apply: true });
  assert.equal(again.changed, false);
  assert.equal(again.applied, false);
  assert.equal(fs.readFileSync(filename, 'utf8'), updatedSource);
});

test('JSON migration preserves a concurrent edit and removes its pending temporary file', (t) => {
  const content = legacyContent();
  const source = JSON.stringify(content, null, 2);
  const { directory, filename } = temporaryContent(t, source);
  const concurrentSource = JSON.stringify({ ...content, hero: { title: 'Новое изменение администратора' } }, null, 2);
  const originalRead = fs.readFileSync;
  let sourceReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.resolve(file) === filename && ++sourceReads === 2) {
      fs.writeFileSync(filename, concurrentSource, 'utf8');
      return concurrentSource;
    }
    return originalRead(file, ...args);
  });
  assert.throws(() => migrateJson(filename, { apply: true }), /Контент изменился/);
  assert.equal(fs.readFileSync(filename, 'utf8'), concurrentSource);
  assert.deepEqual(fs.readdirSync(directory), ['content.json']);
});

test('PostgreSQL migration is read-only by default and patches only calculator under revision and row protection', async () => {
  const content = legacyContent();
  const original = structuredClone(content);
  let revision = 7;
  let transactions = 0;
  const statements = [];
  const query = async (sql, values) => {
    statements.push({ sql, values });
    if (/^\s*SELECT/i.test(sql)) {
      assert.match(sql, /FROM site_content WHERE singleton/);
      return { rows: [{ calculator: structuredClone(content.calculator), revision }] };
    }
    assert.match(sql, /^\s*UPDATE site_content/);
    assert.match(sql, /jsonb_set\(data, '\{calculator\}', \$1::jsonb, false\)/);
    assert.match(sql, /WHERE singleton AND revision = \$2/);
    assert.doesNotMatch(sql, /\b(?:projects|houses|DELETE|INSERT|TRUNCATE)\b/i);
    assert.equal(values[1], revision);
    content.calculator = JSON.parse(values[0]);
    return { rows: [{ revision: ++revision }] };
  };
  const database = {
    query,
    transaction: async (work) => { transactions++; return work({ query }); },
  };
  const checked = await migratePostgres(database);
  assert.equal(checked.mode, 'dry-run');
  assert.equal(checked.applied, false);
  assert.equal(checked.revisionAfter, 7);
  assert.equal(transactions, 0);
  assert.equal(statements.length, 1);
  assert.doesNotMatch(statements[0].sql, /FOR UPDATE|\bUPDATE\b/i);
  assert.deepEqual(content, original);

  const applied = await migratePostgres(database, { apply: true });
  assert.equal(transactions, 1);
  assert.match(statements[1].sql, /FOR UPDATE/);
  assert.equal(applied.applied, true);
  assert.equal(applied.revisionBefore, 7);
  assert.equal(applied.revisionAfter, 8);
  assert.deepEqual(content, { ...original, calculator: planMaterialMigration(original.calculator).calculator });
  const updatesAfterApply = statements.filter(({ sql }) => /^\s*UPDATE/i.test(sql)).length;
  const again = await migratePostgres(database, { apply: true });
  assert.equal(again.applied, false);
  assert.equal(again.revisionAfter, 8);
  assert.equal(statements.filter(({ sql }) => /^\s*UPDATE/i.test(sql)).length, updatesAfterApply);

  const conflicted = {
    transaction: (work) => work({ query: async (sql) => /^\s*SELECT/i.test(sql)
      ? { rows: [{ calculator: original.calculator, revision: 3 }] } : { rows: [] } }),
  };
  await assert.rejects(migratePostgres(conflicted, { apply: true }), /Контент изменился/);
});
