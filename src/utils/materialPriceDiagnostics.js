function normalizePriceDiagnostics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = {};
  let truncated = false;
  const string = (source, maximum = 100) => {
    if (typeof source !== 'string') return undefined;
    if (source.length > maximum) truncated = true;
    return source.slice(0, maximum);
  };
  function record(source, fields) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
    const saved = {};
    for (const [field, maximum] of Object.entries(fields)) {
      const savedValue = string(source[field], maximum);
      if (savedValue !== undefined) saved[field] = savedValue;
    }
    return saved;
  }
  function numbers(source, fields) {
    const saved = {};
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const field of fields) if (Number.isSafeInteger(source[field]) && source[field] >= 0) saved[field] = source[field];
    }
    return saved;
  }
  function execution(source, details = true) {
    const saved = {};
    if (!source || typeof source !== 'object') return saved;
    for (const [field, maximum] of Object.entries({ attempts: 1000, retries: 1000, elapsedMs: 86400000, httpStatus: 599, attempt: 1000 })) {
      const value = source[field];
      if (Number.isSafeInteger(value) && value >= (field === 'httpStatus' ? 100 : 0) && value <= maximum) saved[field] = value;
    }
    if (typeof source.cached === 'boolean') saved.cached = source.cached;
    if (typeof source.cachedReason === 'string') saved.cachedReason = string(source.cachedReason, 100);
    if (details && Array.isArray(source.attemptDetails)) {
      if (source.attemptDetails.length > 16) truncated = true;
      saved.attemptDetails = source.attemptDetails.slice(0, 16).filter(item => item && typeof item === 'object' && !Array.isArray(item))
        .map(item => ({ ...record(item, { status: 40, reason: 100 }), ...execution(item, false) }));
    }
    return saved;
  }
  function rows(field, maximum, map) {
    if (!Array.isArray(value[field])) return;
    if (value[field].length > maximum) truncated = true;
    result[field] = value[field].slice(0, maximum).filter(item => item && typeof item === 'object' && !Array.isArray(item)).map(map);
  }
  rows('searches', 7, source => {
    const saved = { ...record(source, { engine: 40, query: 350, status: 40, reason: 100, error: 100 }),
      ...numbers(source, ['resultCount', 'acceptedCandidates']), ...execution(source) };
    if (Array.isArray(source.domains)) {
      if (source.domains.length > 5) truncated = true;
      saved.domains = source.domains.slice(0, 5).filter(item => typeof item === 'string').map(item => string(item, 100));
    }
    return saved;
  });
  rows('candidates', 20, source => record(source, { url: 500, supplier: 100, origin: 40, status: 40, reason: 100 }));
  rows('pages', 10, source => {
    const saved = record(source, { url: 500, supplier: 100 });
    if (source.fetch && typeof source.fetch === 'object') saved.fetch = { ...record(source.fetch, { status: 40, resolvedUrl: 500, reason: 100 }), ...execution(source.fetch) };
    if (source.policyFetch && typeof source.policyFetch === 'object') saved.policyFetch = { ...record(source.policyFetch, { status: 40, url: 500, resolvedUrl: 500, reason: 100 }), ...execution(source.policyFetch) };
    if (source.extraction && typeof source.extraction === 'object') saved.extraction = { ...record(source.extraction, { method: 40, status: 40, reason: 100 }), ...execution(source.extraction) };
    return saved;
  });
  for (const [field, keys] of Object.entries({ counts: ['searchPages', 'productPages', 'acceptedCandidates', 'rejectedCandidates', 'verifiedSuppliers'], limits: ['searchPages', 'productPages', 'candidates'] })) {
    if (value[field] && typeof value[field] === 'object') result[field] = numbers(value[field], keys);
  }
  if (value.exhausted && typeof value.exhausted === 'object') {
    result.exhausted = {};
    for (const field of ['searchPages', 'productPages']) if (typeof value.exhausted[field] === 'boolean') result.exhausted[field] = value.exhausted[field];
  }
  if (truncated || value.truncated === true) result.truncated = true;
  return result;
}
function priceDiagnosticTotals(diagnostic) {
  const counts = { requestFailures: 0, sourceTimeouts: 0, modelTimeouts: 0, cachedSkips: 0, requestRetries: 0 };
  const inspect = (record, model = false) => {
    if (!record || typeof record !== 'object') return;
    const reason = record.reason || record.error;
    if (record.status === 'skipped' && (record.cached || record.cachedReason || ['ENGINE_UNAVAILABLE_CACHED', 'TIMEOUT', 'HTTP_STATUS', 'CAPTCHA'].includes(reason))) {
      counts.cachedSkips++; return;
    }
    const attempts = Array.isArray(record.attemptDetails) && record.attemptDetails.length ? record.attemptDetails : [record];
    counts.requestRetries += Number.isSafeInteger(record.retries) && record.retries >= 0 ? record.retries : attempts.filter(item => item?.attempt > 1).length;
    for (const attempt of attempts) {
      if (!attempt || typeof attempt !== 'object') continue;
      const cause = attempt.reason || attempt.error;
      const timeout = cause === 'TIMEOUT' || cause === 'MODEL_TIMEOUT';
      const failed = attempt.status === 'error' || timeout && (attempt.status === 'aborted' || attempt.status === undefined);
      if (failed) counts.requestFailures++;
      if (failed && timeout) counts[model || cause === 'MODEL_TIMEOUT' ? 'modelTimeouts' : 'sourceTimeouts']++;
    }
  };
  for (const search of Array.isArray(diagnostic?.searches) ? diagnostic.searches : []) inspect(search);
  for (const page of Array.isArray(diagnostic?.pages) ? diagnostic.pages : []) { inspect(page?.fetch); inspect(page?.policyFetch); inspect(page?.extraction, true); }
  return counts;
}
module.exports = { normalizePriceDiagnostics, priceDiagnosticTotals };
