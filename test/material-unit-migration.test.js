const test = require('node:test');
const assert = require('node:assert/strict');
const { planMaterialUnitMigration: plan } = require('../src/utils/materialUnitMigration');
const b = 'f10727d2-59ce-4eb5-8de1-0fb8abab016c';
const rock = 'c5310eff-db7b-44bd-bac0-879f01b895dc';
const sila = '61b06cf3-2333-491b-a79d-931064ff918a';
const units = [{ id: '1', value: 'шт.' }, { id: '5', value: 'м²' }, { id: '10', value: 'упак.' }, { id: '11', value: 'рул.' }];
const entry = (id, title, price = '2500') => ({ id, type: 'material', revision: 3, unitId: '1', title, price, source: { row: 41 }, archived: false });
const row = (title, quantity) => ({ title, unit: 'шт.', formulas: { quantity, amount: '=D41*E41' }, baseCells: ['price'], coordinates: { price: 'D41', quantity: 'E41' } });
const template = items => ({ id: 'template', revision: 7, isTemplate: true, title: 'Минимальный шаблон', stages: [{ title: 'Кровля', groups: [{ type: 'material', items }] }] });

test('proven historical membrane basis changes rate, unit and template quantities without mutating input', () => {
  const membrane = entry(b, 'Пароизоляция Изоспан B');
  const input = { catalog: [membrane], units, templates: [template([row(membrane.title, '=(E114+E108)/50')])] };
  const original = structuredClone(input), result = plan(input);
  assert.deepEqual(input, original);
  assert.deepEqual(result.changes, { entries: 1, templates: 1, items: 1 });
  assert.equal(result.entries[0].suggested.price, '50');
  assert.equal(result.entries[0].suggested.unitId, '5');
  assert.equal(result.entries[0].expectedRevision, 3);
  const changed = result.templates[0].suggested.stages[0].groups[0].items[0];
  assert.equal(changed.formulas.quantity, '=((E114+E108)/50)*50');
  assert.equal(changed.formulas.amount, '=D41*E41');
  assert.deepEqual(changed.coordinates, original.templates[0].stages[0].groups[0].items[0].coordinates);
  assert.equal(changed.catalogId, b);
  assert.equal(changed.unitId, '5');
  assert.equal(changed.unit, 'м²');
  assert.deepEqual(result.unitCreations, []);
  assert.equal(plan({ catalog: [result.entries[0].suggested], units, templates: [result.templates[0].suggested] }).entries.length, 0);
});

test('unproven roll basis and conflicting legacy occurrences produce warnings without partial changes', () => {
  const membrane = entry(b, 'Пароизоляция Изоспан B');
  for (const formula of ['=E54/35', '=E54+E108/50', '=E54/50+1']) {
    const result = plan({ catalog: [membrane], units, templates: [template([row(membrane.title, formula)])] });
    assert.equal(result.entries.length, 0, formula);
    assert.equal(result.templates.length, 0);
    assert.equal(result.warnings[0].code, 'LEGACY_BASIS_UNPROVEN');
  }
  const mixed = plan({ catalog: [membrane], units, templates: [template([row(membrane.title, '=E54/50'), row(membrane.title, '=E54/35')])] });
  assert.equal(mixed.entries.length, 0);
  assert.equal(mixed.warnings[0].code, 'TEMPLATE_QUANTITY_UNPROVEN');
});

test('Rockwool historical packs become plates and expose kopeck rounding explicitly', () => {
  const material = entry(rock, 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м', '980');
  const result = plan({ catalog: [material], units, templates: [template([row(material.title, '=E54/2.88')])] });
  const suggested = result.entries[0].suggested;
  assert.equal(suggested.price, '163.33');
  assert.equal(suggested.unitId, '1');
  assert.deepEqual(suggested.priceTracking, { enabled: true, query: '', sourceUrls: [], packageQuantity: '6' });
  assert.equal(result.templates[0].suggested.stages[0].groups[0].items[0].formulas.quantity, '=(E54/2.88)*6');
  assert.equal(result.warnings[0].code, 'RATE_ROUNDING');
  assert.equal(plan({ catalog: [suggested], units, templates: result.templates.map(value => value.suggested) }).entries.length, 0);
});

test('literal quantity and literal price cells use exact decimal arithmetic', () => {
  const material = entry(b, 'Пароизоляция Изоспан B');
  const literal = { title: material.title, unit: 'шт.', quantity: '0.123456789012345678', price: '2500', formulas: { price: '=2500', amount: '=D42*E42' } };
  const result = plan({ catalog: [material], units, templates: [template([row(material.title, '=E54/50'), literal])] });
  const changed = result.templates[0].suggested.stages[0].groups[0].items[1];
  assert.equal(changed.quantity, '6.1728394506172839');
  assert.equal(changed.price, '50');
  assert.equal(changed.formulas.price, '=50');
  assert.equal(changed.formulas.amount, '=D42*E42');
});

test('confirmed Sila piece rate stays unchanged while only matching identity and future pack size change', () => {
  const material = entry(sila, 'Узел пружинный Узел Сила 10x280 мм, 50 шт.', '120');
  const result = plan({ catalog: [material], units, templates: [template([row(material.title, '=E16*2')])] });
  const suggested = result.entries[0].suggested;
  assert.equal(suggested.price, '120');
  assert.equal(suggested.title, material.title);
  assert.equal(suggested.priceTracking.matchTitle, 'Узел пружинный Узел Сила 10x280 мм');
  assert.equal(suggested.priceTracking.packageQuantity, '50');
  assert.equal(result.templates[0].suggested.stages[0].groups[0].items[0].formulas.quantity, '=E16*2');
  assert.equal(plan({ catalog: [suggested], units, templates: [] }).entries.length, 0);
});

test('one known lathing board converts its proven legacy cubic-metre rate and volume quantity to one-board quantities', () => {
  const id = 'c0f37206-1c1a-404c-8ce3-48232f24807b';
  const material = entry(id, 'Доска 150х25х6000мм (Обрешетка)', '18000');
  const item = row(material.title, '=E54*0.025/2*1.2');
  item.formulas.amount = '=D42*E42';
  const input = { catalog: [material], units, templates: [template([item])] }, original = structuredClone(input);
  const result = plan(input), suggested = result.entries[0].suggested;
  assert.deepEqual(input, original);
  assert.equal(suggested.price, '405');
  assert.equal(suggested.unitId, '1');
  const changed = result.templates[0].suggested.stages[0].groups[0].items[0];
  assert.equal(changed.formulas.quantity, '=(E54*0.025/2*1.2)/0.0225');
  assert.equal(changed.formulas.amount, '=D42*E42');
  assert.equal(changed.catalogId, id);
  assert.deepEqual(result.entries[0].basis.dimensionsMm, ['25', '150', '6000']);
  assert.equal(plan({ catalog: [suggested], units, templates: [result.templates[0].suggested] }).entries.length, 0);
  const unproven = plan({ catalog: [material], units, templates: [template([row(material.title, '=E54*0.025/2*1.3')])] });
  assert.equal(unproven.entries.length, 0);
  assert.equal(unproven.warnings[0].code, 'BOARD_VOLUME_BASIS_UNPROVEN');
  assert.equal(plan({ catalog: [{ ...material, title: 'Доска 150х30х6000мм' }], units,
    templates: [template([row('Доска 150х30х6000мм', '=E54*0.025/2*1.2')])] }).entries.length, 0);
});

test('a dependent quantity or rate reference outside its own amount blocks a unit rewrite', () => {
  const membrane = entry(b, 'Пароизоляция Изоспан B');
  for (const formula of ['=E41', '=D41*2', '=SUM(E35:E45)', '=SUM(C35:F45)']) {
    const source = template([row(membrane.title, '=E54/50')]);
    source.stages[0].groups.push({ type: 'work', items: [{ title: 'Работа', formulas: { quantity: formula } }] });
    const result = plan({ catalog: [membrane], units, templates: [source] });
    assert.equal(result.entries.length, 0, formula);
    assert.equal(result.templates.length, 0, formula);
    assert.equal(result.warnings[0].code, 'TEMPLATE_QUANTITY_UNPROVEN');
  }
});

test('unknown rate formulas are never left in the old basis, and board literal rates are converted with quantity', () => {
  const membrane = entry(b, 'Пароизоляция Изоспан B');
  for (const field of ['priceFormula', 'formulas']) {
    const item = row(membrane.title, '=E54/50');
    if (field === 'formulas') item.formulas.price = '=D15';
    else item.priceFormula = '=D15';
    const result = plan({ catalog: [membrane], units, templates: [template([item])] });
    assert.equal(result.entries.length, 0);
    assert.equal(result.warnings[0].code, 'TEMPLATE_QUANTITY_UNPROVEN');
  }
  const board = entry('c0f37206-1c1a-404c-8ce3-48232f24807b', 'Доска 150х25х6000мм (Обрешетка)', '18000');
  const item = { unit: 'шт.', title: board.title, price: '18000', formulas: { quantity: '=E54*0.025/2*1.2', price: '=18000', amount: '=D42*E42' } };
  const result = plan({ catalog: [board], units, templates: [template([item])] });
  const changed = result.templates[0].suggested.stages[0].groups[0].items[0];
  assert.equal(changed.price, '405');
  assert.equal(changed.formulas.price, '=405');
  assert.equal(changed.formulas.quantity, '=(E54*0.025/2*1.2)/0.0225');
  assert.equal(changed.formulas.amount, '=D42*E42');
});

test('migration drops an observation in the old basis and never modifies saved estimate snapshots', () => {
  const membrane = { ...entry(b, 'Пароизоляция Изоспан B'), priceObservation: { sourcePrice: '2500', unit: 'шт.' } };
  const saved = { ...template([row(membrane.title, '=E54/50')]), id: 'saved-estimate', isTemplate: false };
  const input = { catalog: [membrane], units, templates: [template([row(membrane.title, '=E54/50')]), saved] };
  const original = structuredClone(input), result = plan(input);
  assert.equal(result.templates.length, 1);
  assert.equal(result.entries[0].suggested.priceObservation, undefined);
  assert.deepEqual(input, original);
});

const { migratePostgres, review, parseArguments, MIGRATION_ID } = require('../scripts/migrate-material-units');
function migrationDatabase({ busy = false, conflict = false } = {}) {
  const membranes = entry(b, 'Пароизоляция Изоспан B');
  const rockwool = entry(rock, 'Утеплитель Роквул Лайт Баттс Скандик 100х600х800 мм 2,88 кв.м', '980');
  const silaEntry = entry(sila, 'Узел пружинный Узел Сила 10x280 мм, 50 шт.', '120');
  const board = entry('c0f37206-1c1a-404c-8ce3-48232f24807b', 'Доска 150х25х6000мм (Обрешетка)', '18000');
  const items = [row(membranes.title, '=E54/50'), row(rockwool.title, '=E54/2.88'), row(silaEntry.title, '=E16*2'), row(board.title, '=E54*0.025/2*1.2')];
  for (const [index, cell] of ['41', '39', '19', '42'].entries()) {
    items[index].formulas.amount = `=D${cell}*E${cell}`;
    items[index].coordinates = { price: `D${cell}`, quantity: `E${cell}` };
  }
  let state = { catalog: [membranes, rockwool, silaEntry, board], units: structuredClone(units), templates: [template(items)],
    savedRuns: [{ id: 'saved-run', revision: 6, worksheet: { E41: '3', D41: '2500' }, template: template(items) }], history: [] };
  const sql = [];
  return {
    sql, get state() { return state; },
    async transaction(work) {
      const before = structuredClone(state);
      try {
        return await work({ query: async (query, values = []) => {
          sql.push(query);
          if (/^SET |^LOCK TABLE /u.test(query)) return { rows: [] };
          if (query.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: !busy }] };
          if (/^SELECT data, revision FROM estimate_catalog /u.test(query)) return { rows: state.catalog.map(data => ({ data: structuredClone(data), revision: String(data.revision) })) };
          if (/^SELECT data FROM estimate_units /u.test(query)) return { rows: state.units.map(data => ({ data: structuredClone(data) })) };
          if (/^SELECT data, revision FROM estimate_templates /u.test(query)) return { rows: state.templates.map(data => ({ data: structuredClone(data), revision: String(data.revision) })) };
          if (query.includes('to_regclass')) return { rows: [{ ready: true }] };
          if (query.startsWith('INSERT INTO material_price_history')) {
            if (state.history.some(event => event.originKey === values[3])) return { rowCount: 0 };
            state.history.push(structuredClone(values[4])); return { rowCount: 1 };
          }
          if (query.startsWith('UPDATE estimate_catalog') || query.startsWith('UPDATE estimate_templates')) {
            if (conflict && query.startsWith('UPDATE estimate_templates')) return { rowCount: 0 };
            const collection = query.startsWith('UPDATE estimate_catalog') ? state.catalog : state.templates;
            const index = collection.findIndex(row => row.id === values[0] && row.revision === values[3]);
            if (index < 0) return { rowCount: 0 };
            assert.deepEqual(collection[index], values[4]);
            collection[index] = structuredClone(values[1]); return { rowCount: 1 };
          }
          throw new Error('Unexpected migration query: ' + query);
        } });
      } catch (error) { state = before; throw error; }
    },
  };
}

test('PostgreSQL dry-run is read-only and apply checks the reviewed plan, then changes rates/templates/history atomically', async () => {
  const database = migrationDatabase(), original = structuredClone(database.state);
  const checked = await migratePostgres(database);
  assert.deepEqual(database.state, original);
  assert.ok(database.sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'));
  assert.equal(database.sql.some(sql => /^LOCK |^UPDATE |^INSERT /u.test(sql)), false);
  await assert.rejects(migratePostgres(database, { apply: true, expectPlan: 'a'.repeat(64) }), { code: 'UNIT_PLAN_CHANGED' });
  assert.deepEqual(database.state, original);
  const applied = await migratePostgres(database, { apply: true, expectPlan: checked.planSha256, changedAt: '2026-12-07T20:00:00Z' });
  assert.equal(applied.applied, true);
  assert.equal(applied.historyEvents, 3);
  assert.deepEqual(applied.changes, { entries: 4, templates: 1, items: 4 });
  assert.equal(database.state.templates[0].revision, original.templates[0].revision + 1);
  assert.deepEqual(database.state.savedRuns, original.savedRuns);
  assert.equal(database.sql.some(sql => /UPDATE estimate_runs|INSERT INTO estimate_runs|DELETE FROM estimate_runs/u.test(sql)), false);
  assert.ok(database.state.history.every(event => event.actor.type === 'unknown' && event.actor.id === MIGRATION_ID && !event.sourceUrl));
  assert.ok(database.state.history.every(event => event.reason.includes('не новая рыночная котировка')));
  const after = structuredClone(database.state);
  const repeated = await migratePostgres(database, { apply: true, expectPlan: checked.planSha256 });
  assert.equal(repeated.applied, false);
  assert.deepEqual(repeated.changes, { entries: 0, templates: 0, items: 0 });
  assert.deepEqual(database.state, after);
});

test('an active price refresh and a template conflict prevent any partial catalog or history migration', async () => {
  const busy = migrationDatabase({ busy: true }), beforeBusy = structuredClone(busy.state);
  await assert.rejects(migratePostgres(busy, { apply: true, expectPlan: 'a'.repeat(64) }), { code: 'PRICE_REFRESH_BUSY' });
  assert.deepEqual(busy.state, beforeBusy);
  const conflicted = migrationDatabase({ conflict: true }), beforeConflict = structuredClone(conflicted.state);
  const checked = await migratePostgres(conflicted);
  await assert.rejects(migratePostgres(conflicted, { apply: true, expectPlan: checked.planSha256 }), { code: 'UNIT_TEMPLATE_CONFLICT' });
  assert.deepEqual(conflicted.state, beforeConflict);
});

test('migration CLI defaults to dry-run and cannot apply a snapshot file or an unreviewed plan', () => {
  assert.deepEqual(parseArguments([]), { apply: false });
  assert.equal(parseArguments(['--postgres', '--dry-run']).apply, false);
  assert.equal(parseArguments(['--apply', '--expect-plan', 'a'.repeat(64)]).apply, true);
  assert.throws(() => parseArguments(['--apply']));
  assert.throws(() => parseArguments(['--input', 'snapshot.json', '--apply', '--expect-plan', 'a'.repeat(64)]));
  assert.throws(() => parseArguments(['--apply', '--dry-run']));
  assert.throws(() => parseArguments(['--expect-plan']));
  assert.equal(review({ catalog: [], units, templates: [] }).plan.changes.entries, 0);
});
