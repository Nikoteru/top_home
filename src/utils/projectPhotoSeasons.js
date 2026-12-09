const PHOTO_SEASONS = Object.freeze(['summer', 'winter']);
const monthInMoscow = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Moscow', month: 'numeric' });

function uniquePhotos(photos) {
  return [...new Set((Array.isArray(photos) ? photos : []).filter(photo => typeof photo === 'string' && photo))];
}

/** Keep only explicit season labels for the project's current image URLs. */
function normalizeProjectPhotoSeasons(value, photos = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return {};
  return Object.fromEntries(uniquePhotos(photos).flatMap(photo => {
    const season = Object.getOwnPropertyDescriptor(value, photo)?.value;
    return PHOTO_SEASONS.includes(season) ? [[photo, season]] : [];
  }));
}

function projectSeasonAt(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid project photo season date');
  const month = Number(monthInMoscow.format(date));
  return month >= 3 && month <= 8 ? 'summer' : 'winter';
}

/** Select a cover without filtering or reordering the stored gallery. */
function selectProjectPhotoCover(photos, photoSeasons, { now, preferredCover } = {}) {
  const ordered = uniquePhotos(photos);
  const seasons = normalizeProjectPhotoSeasons(photoSeasons, ordered);
  const current = projectSeasonAt(now);
  const opposite = current === 'summer' ? 'winter' : 'summer';
  const select = season => {
    const matches = ordered.filter(photo => seasons[photo] === season);
    return matches.includes(preferredCover) ? preferredCover : matches[0];
  };
  return select(current) || select(opposite) || select(undefined);
}

module.exports = { PHOTO_SEASONS, normalizeProjectPhotoSeasons, projectSeasonAt, selectProjectPhotoCover };
