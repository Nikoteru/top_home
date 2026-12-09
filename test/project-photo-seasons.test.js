const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeProjectPhotoSeasons, projectSeasonAt, selectProjectPhotoCover } = require('../src/utils/projectPhotoSeasons');
const { DEFAULT_PROJECT_COVER, projectMedia, portfolioMedia } = require('../src/utils/publicMedia');

const summerOne = '/images/projects/summer-one.webp';
const summerTwo = '/images/projects/summer-two.webp';
const winterOne = '/images/projects/winter-one.webp';
const winterTwo = '/images/projects/winter-two.webp';
const summerDate = new Date('2026-06-15T12:00:00Z');
const winterDate = new Date('2026-12-15T12:00:00Z');

test('project photo season changes at March and September midnight in Moscow', () => {
  assert.equal(projectSeasonAt(new Date('2026-02-28T20:59:59Z')), 'winter');
  assert.equal(projectSeasonAt(new Date('2026-02-28T21:00:00Z')), 'summer');
  assert.equal(projectSeasonAt(new Date('2026-08-31T20:59:59Z')), 'summer');
  assert.equal(projectSeasonAt(new Date('2026-08-31T21:00:00Z')), 'winter');
  for (let month = 1; month <= 12; month++) {
    assert.equal(projectSeasonAt(new Date(Date.UTC(2026, month - 1, 15))), month >= 3 && month <= 8 ? 'summer' : 'winter');
  }
  assert.throws(() => projectSeasonAt(new Date('invalid')), /Invalid project photo season date/);
});

test('season metadata retains only explicit summer/winter values for known image URLs without interpreting false as winter', () => {
  const map = { [summerOne]: 'summer', [winterOne]: 'winter', [summerTwo]: false, [winterTwo]: '', '/removed.webp': 'winter' };
  const original = structuredClone(map);
  assert.deepEqual(normalizeProjectPhotoSeasons(map, [summerOne, winterOne, summerTwo, winterTwo, summerOne]),
    { [summerOne]: 'summer', [winterOne]: 'winter' });
  assert.deepEqual(map, original);
  assert.deepEqual(normalizeProjectPhotoSeasons(map), {});
  for (const invalid of [undefined, null, false, [], 'winter', new Date()]) assert.deepEqual(normalizeProjectPhotoSeasons(invalid, [summerOne]), {});
  for (const unset of [false, null, undefined, '', 'unset', 'Summer', true]) {
    assert.deepEqual(normalizeProjectPhotoSeasons({ [summerOne]: unset }, [summerOne]), {});
  }
  const inherited = Object.create({ [winterOne]: 'winter' });
  inherited[summerOne] = 'summer';
  assert.deepEqual(normalizeProjectPhotoSeasons(inherited, [summerOne, winterOne]), {});
});

test('requested season wins, with a matching manual cover preferred over stable gallery order', () => {
  const photos = [summerOne, winterOne, winterTwo, summerTwo];
  const seasons = { [summerOne]: 'summer', [summerTwo]: 'summer', [winterOne]: 'winter', [winterTwo]: 'winter' };
  assert.equal(selectProjectPhotoCover(photos, seasons, { now: winterDate, preferredCover: summerOne }), winterOne);
  assert.equal(selectProjectPhotoCover(photos, seasons, { now: winterDate, preferredCover: winterTwo }), winterTwo);
  assert.equal(selectProjectPhotoCover(photos, seasons, { now: summerDate, preferredCover: summerTwo }), summerTwo);
  assert.deepEqual(photos, [summerOne, winterOne, winterTwo, summerTwo]);
});

test('opposite-season photos precede unmarked images; all-unmarked projects retain their manual cover', () => {
  assert.equal(selectProjectPhotoCover([winterOne, summerOne], { [summerOne]: 'summer' }, { now: winterDate, preferredCover: winterOne }), summerOne);
  assert.equal(selectProjectPhotoCover([summerOne, winterOne], { [winterOne]: 'winter' }, { now: summerDate, preferredCover: summerOne }), winterOne);
  assert.equal(selectProjectPhotoCover([summerOne, winterOne], {}, { now: winterDate, preferredCover: winterOne }), winterOne);
  assert.equal(selectProjectPhotoCover([summerOne, winterOne], {}, { now: summerDate }), summerOne);
  assert.equal(selectProjectPhotoCover([], {}, { now: winterDate }), undefined);
});

test('projectMedia switches the public cover while retaining every project rendering, including a manual image outside gallery', () => {
  const house = { image: summerOne, gallery: [summerTwo, winterOne, winterTwo],
    photoSeasons: { [summerOne]: 'summer', [summerTwo]: 'summer', [winterOne]: 'winter', [winterTwo]: 'winter' } };
  const before = structuredClone(house);
  const winter = projectMedia(house, { now: winterDate });
  assert.equal(winter.cover, winterOne);
  assert.deepEqual(winter.photos, [winterOne, summerOne, summerTwo, winterTwo]);
  assert.equal(winter.illustrated, false);
  const summer = projectMedia(house, summerDate);
  assert.equal(summer.cover, summerOne);
  assert.deepEqual(summer.photos, [summerOne, summerTwo, winterOne, winterTwo]);
  assert.deepEqual(house, before);
});

test('unmarked legacy projects, duplicate gallery images and explicit false metadata keep compatible covers', () => {
  const house = { image: summerOne, gallery: [winterOne, summerOne, winterOne, winterTwo],
    photoSeasons: { [winterOne]: false, [summerOne]: false } };
  for (const now of [winterDate, summerDate]) {
    const media = projectMedia(house, { now });
    assert.equal(media.cover, summerOne);
    assert.deepEqual(media.photos, [summerOne, winterOne, winterTwo]);
  }
  assert.equal(projectMedia({ image: summerOne, gallery: [] }).cover, summerOne);
});

test('unavailable uploads never satisfy a season, while examples and illustrated placeholder fallback remain intact', () => {
  const sample = '/images/gallery-4-1.svg';
  const missing = '/uploads/project-photo-season-test-missing.webp';
  const media = projectMedia({ image: '/images/placeholder-1.svg', gallery: [sample, missing, summerOne],
    photoSeasons: { [sample]: 'winter', [missing]: 'winter', [summerOne]: 'summer' } }, { now: winterDate });
  assert.equal(media.cover, summerOne);
  assert.deepEqual(media.photos, [summerOne, sample]);
  assert.deepEqual(media.examplePhotos, [sample]);
  assert.equal(media.illustrated, false);
  const illustration = projectMedia({ image: '/images/placeholder-1.svg', gallery: [sample], photoSeasons: { [sample]: 'winter' } }, winterDate);
  assert.equal(illustration.cover, '/images/site/horizon.webp');
  assert.equal(illustration.illustrated, true);
  assert.deepEqual(illustration.photos, ['/images/site/horizon.webp', sample]);
  assert.deepEqual(illustration.examplePhotos, [sample]);
  assert.equal(projectMedia({ image: missing, gallery: [] }, winterDate).cover, DEFAULT_PROJECT_COVER);
});

test('seasonal project metadata does not change portfolio selection', () => {
  const media = portfolioMedia({ photos: [summerOne, winterOne], photoSeasons: { [winterOne]: 'winter' } });
  assert.equal(media.cover, summerOne);
  assert.deepEqual(media.photos, [summerOne, winterOne]);
});
