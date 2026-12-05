const test = require('node:test');
const assert = require('node:assert/strict');
const { selectMaterialPrice, titleMatches, normalizeUnit } = require('../src/utils/materialPricePolicy');
const entry = { id: 'm1', revision: 1, type: 'material', title: 'Цемент М500 50 кг', price: '500' };
const unit = { value: 'шт.' };
const offer = (price, domain = 'shop.ru', overrides = {}) => ({ price, url: `https://${domain}/cement`, title: entry.title, unit: 'шт', match: true, verified: true, inStock: true, region: 'Московская область', vatIncluded: true, condition: 'new', priceKind: 'exact', evidenceQuote: `Цемент М500 50 кг: ${price} руб.`, ...overrides });
const select = (offers, overrides = {}) => selectMaterialPrice({ entry, unit, offers, ...overrides });
test('chooses the cheapest independently confirmed price with decimal precision', () => {
  const result = select([offer('490.123456789'), offer('500', 'other.ru')]);
  assert.equal(result.price, '490.123456789');
  assert.equal(result.status, 'candidate');
  assert.equal(normalizeUnit('м²'), normalizeUnit('кв. м.'));
});
test('supplier subdomains do not count as independent confirmations', () => {
  assert.equal(select([offer('490', 'shop.ru'), offer('500', 'msk.shop.ru')]).status, 'skipped');
});
test('rejects package, quality, availability, region and evidence mismatches', () => {
  for (const overrides of [{ unit: 'кг' }, { title: 'Цемент М400 25 кг' }, { verified: false }, { inStock: false }, { region: 'Санкт-Петербург' }, { vatIncluded: false }, { priceKind: 'from' }, { match: false }]) {
    assert.equal(select([offer('490'), offer('500', 'other.ru', overrides)]).status, 'skipped', JSON.stringify(overrides));
  }
  assert.equal(titleMatches('Брус 200х150х6000', 'Брус 200×150×6000'), true);
});
test('drops implausible cheap outliers and protects against large price changes', () => {
  assert.equal(select([offer('1'), offer('490', 'second.ru'), offer('500', 'third.ru')]).price, '490');
  assert.equal(select([offer('1'), offer('500', 'second.ru')]).status, 'skipped');
  assert.equal(select([offer('100'), offer('110', 'second.ru')]).status, 'skipped');
  assert.equal(select([offer('754'), offer('760', 'second.ru')], { settings: { maxChangePercent: 50.6 } }).status, 'skipped');
});
test('works, archived materials and disabled entries cannot change', () => {
  for (const override of [{ type: 'work' }, { archived: true }, { priceTracking: { enabled: false } }]) {
    assert.equal(select([offer('490'), offer('500', 'second.ru')], { entry: { ...entry, ...override } }).status, 'skipped');
  }
});
