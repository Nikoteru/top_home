const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePriceDiagnostics, priceDiagnosticTotals } = require('../src/utils/materialPriceDiagnostics');
test('long supplier URLs keep a bounded diagnostic with counts, fetched pages and a truncation flag', () => {
  const url = 'https://supplier.example/product?' + 'q'.repeat(2000);
  const diagnostic = normalizePriceDiagnostics({
    searches: Array.from({length: 7}, () => ({engine: 'bing', query: 'x'.repeat(500), domains: ['shop.example'], status:'ok', resultCount:30, acceptedCandidates:5})),
    candidates: Array.from({length: 80}, () => ({url, supplier:'shop.example', status:'rejected', reason:'SOURCE_DOMAIN'})),
    pages: Array.from({length: 10}, () => ({url,supplier:'shop.example',fetch:{status:'ok',resolvedUrl:url},extraction:{status:'rejected',reason:'NO_VERIFIED_OFFER'}})),
    counts:{searchPages:7,productPages:10,acceptedCandidates:65,rejectedCandidates:15,verifiedSuppliers:1},
    limits:{searchPages:7,productPages:10,candidates:65},exhausted:{searchPages:true,productPages:true},
  });
  assert(JSON.stringify(diagnostic).length < 40000);
  assert.equal(diagnostic.truncated,true);
  assert.equal(diagnostic.counts.verifiedSuppliers,1);
  assert.equal(diagnostic.pages.length,10);
  assert.equal(diagnostic.candidates.length,20);
  assert.equal(diagnostic.pages[0].extraction.reason,'NO_VERIFIED_OFFER');
});
test('diagnostic normalization removes arbitrary nested payloads and tolerates malformed optional fields', () => {
  const cycle={};cycle.extra=cycle;
  const result=normalizePriceDiagnostics({extra:cycle,searches:[null,[],{engine:'supplier',domains:['shop.example',cycle],resultCount:NaN}],counts:{verifiedSuppliers:2,productPages:-1},pages:[{url:'https://shop.example/p',extraction:{status:'verified',unknown:cycle}}]});
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.deepEqual(result.counts,{verifiedSuppliers:2});
  assert.deepEqual(result.searches,[{engine:'supplier',domains:['shop.example']}]);
  assert.equal(result.pages[0].extraction.status,'verified');
  assert.equal(result.extra,undefined);
  assert.equal(normalizePriceDiagnostics(null),undefined);
});

test('retry durations and cached refusal metadata stay bounded and preserve fresh request statistics', () => {
  const diagnostic = normalizePriceDiagnostics({ searches: [
    { engine: 'bing', status: 'ok', attempts: 2, retries: 1, elapsedMs: 25001, attemptDetails: [
      { attempt: 1, status: 'error', reason: 'TIMEOUT', elapsedMs: 25000 }, { attempt: 2, status: 'ok', elapsedMs: 1 },
    ] },
    { engine: 'bing', status: 'skipped', reason: 'TIMEOUT' },
    { engine: 'duckduckgo', status: 'skipped', reason: 'ENGINE_UNAVAILABLE_CACHED', cachedReason: 'HTTP_STATUS', cached: true, attempts: 0, elapsedMs: 0 },
    { engine: 'supplier', status: 'ok', resultCount: 0 },
  ], pages: [
    { fetch: { status: 'ok', attempts: 2, retries: 1, httpStatus: 200, attemptDetails: [
      { attempt: 1, status: 'error', reason: 'HTTP_STATUS', httpStatus: 502, elapsedMs: 10 }, { attempt: 2, status: 'ok', httpStatus: 200, elapsedMs: 1 },
    ] }, extraction: { status: 'error', method: 'model', reason: 'MODEL_TIMEOUT' } },
    { fetch: { status: 'ok' }, extraction: { status: 'rejected', reason: 'PRODUCT_MISMATCH' } },
  ] });
  assert.equal(diagnostic.searches[0].elapsedMs, 25001);
  assert.equal(diagnostic.searches[2].cached, true); assert.equal(diagnostic.searches[2].attempts, 0);
  assert.equal(diagnostic.pages[0].fetch.attemptDetails[0].httpStatus, 502);
  assert.deepEqual(priceDiagnosticTotals(diagnostic), { requestFailures: 3, sourceTimeouts: 1, modelTimeouts: 1, cachedSkips: 2, requestRetries: 2 });
  assert.deepEqual(priceDiagnosticTotals({ searches: {}, pages: null }), { requestFailures: 0, sourceTimeouts: 0, modelTimeouts: 0, cachedSkips: 0, requestRetries: 0 });
  const invalid = normalizePriceDiagnostics({ searches: [{ attempts: -1, retries: 1.5, elapsedMs: 1e15, httpStatus: 999,
    attemptDetails: [{ attempt: 1e15, elapsedMs: -1, httpStatus: 999, status: 'error', reason: 'HTTP_STATUS' }] }] });
  assert.deepEqual(invalid.searches[0].attemptDetails, [{ status: 'error', reason: 'HTTP_STATUS' }]);
  assert.equal(invalid.searches[0].elapsedMs, undefined); assert.equal(invalid.searches[0].httpStatus, undefined);
});
