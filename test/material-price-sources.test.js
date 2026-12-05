const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const dns = require('node:dns').promises;
const https = require('node:https');
const zlib = require('node:zlib');
const test = require('node:test');
const { createMaterialPriceSources, fetchPublicPage } = require('../src/services/materialPriceSources');

const title = 'ОСБ плита 2500х1250х9мм';
const sourceUrl = 'https://shop.example/product';
const entry = { type: 'material', title, priceTracking: { sourceUrls: [sourceUrl] } };
const unit = { value: 'шт.' };
const settings = { sourceDomains: [] };
const quote = `${title}. Цена 1 234,5678 ₽ за шт.`;
const facts = 'Регион: Московская область. В наличии. Цена с НДС.';
function html(body = quote + ' ' + facts, heading = title, structured = '') {
  return `<html><head><title>${heading}</title>${structured}</head><body><main><h1>${heading}</h1><p>${body}</p></main></body></html>`;
}
function offer(changes = {}) {
  return { title, url: 'https://invented.example/never-fetch', supplier: 'Вымышленный поставщик', price: '1234.5678', unit: 'шт.',
    inStock: true, region: 'Придуманное место', vatIncluded: true, condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, ...changes };
}
function mockedHttp(t, responses, answers = () => [{ address: '93.184.216.34', family: 4 }]) {
  const calls = [];
  const lookups = [];
  t.mock.method(dns, 'lookup', async (hostname, options) => { lookups.push(hostname); assert.equal(options.all, true); return answers(hostname); });
  t.mock.method(https, 'request', (url, options, callback) => {
    const request = new EventEmitter();
    const index = calls.length;
    const configured = responses[index] || {};
    const record = { url: String(url), options, destroyed: false };
    calls.push(record);
    request.destroy = () => { record.destroyed = true; };
    request.end = () => queueMicrotask(() => {
      const response = configured.neverEnd ? new Readable({ read() {} }) : Readable.from(configured.chunks || [configured.body || '<p>public page</p>']);
      response.statusCode = configured.status || 200;
      response.headers = { 'content-type': 'text/html; charset=utf-8', ...(configured.headers || {}) };
      callback(response);
    });
    return request;
  });
  return { calls, lookups };
}

test('verified offers retain decimal precision and use the actual fetched URL, supplier and grounded region', async () => {
  const fetched = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { signal }) => { assert.equal(signal.aborted, false); fetched.push(url); return { url, html: html() }; },
    extract: async (page, { signal }) => {
      assert.equal(page.title, title); assert.ok(page.text.includes(quote)); assert.equal(signal.aborted, false);
      return offer();
    },
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].price, '1234.5678');
  assert.equal(result.offers[0].url, sourceUrl);
  assert.equal(result.offers[0].supplier, 'shop.example');
  assert.equal(result.offers[0].region, 'Московская область');
  assert.equal(result.offers[0].verified, true);
  assert.equal(result.offers[0].currency, 'RUB');
  assert.deepEqual(fetched, [sourceUrl], 'A model-supplied URL must never be fetched');
});

test('source grounding rejects hallucinated quotes, prices, titles, units and commercial facts', async () => {
  const invalid = [
    { changes: { evidenceQuote: 'Несуществующая цена 1 234,5678 ₽ за шт.' } },
    { changes: { price: '9999' } },
    { changes: { price: '9' } }, // A dimension in the title is not a monetary price.
    { changes: { unit: 'м²' } },
    { changes: { title: title + ' другой бренд' } },
    { body: quote + ' ' + facts.replace('В наличии', 'Нет в наличии') },
    { body: quote + ' ' + facts.replace('с НДС', 'без НДС') },
    { body: quote + ' ' + facts.replace('Московская область', 'Тверская область') },
    { changes: { match: false } },
    { changes: { priceKind: 'from' } },
    { body: `${title}. Цена от 1 234,5678 ₽ за шт. ${facts}`, changes: { evidenceQuote: `${title}. Цена от 1 234,5678 ₽ за шт.` } },
    { heading: 'Каталог строительных материалов', body: 'Навигация: ' + quote + ' ' + facts },
    { body: `${title}. Рекомендуем: другой товар. Цена 1 234,5678 ₽ за шт. ${facts}`,
      changes: { evidenceQuote: 'Рекомендуем: другой товар. Цена 1 234,5678 ₽ за шт.' } },
  ];
  for (const candidate of invalid) {
    const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(candidate.body, candidate.heading) }), extract: async () => offer(candidate.changes) });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, [], JSON.stringify(candidate));
  }
});

test('adversarial small-model outputs cannot invent the wanted grade or override explicit out-of-stock evidence', async () => {
  const wanted = { ...entry, title: 'Цемент М500 50 кг' };
  const actual = 'Цемент М400 25 кг';
  const actualQuote = `${actual}. Цена 1 234,5678 ₽ за шт.`;
  for (const evidenceQuote of [`${wanted.title}. Цена 1 234,5678 ₽ за шт.`, actualQuote]) {
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(actualQuote + ' ' + facts, actual) }),
      extract: async () => offer({ title: wanted.title, evidenceQuote }),
    });
    assert.deepEqual((await sources.findOffers(wanted, unit, settings)).offers, []);
  }
  const unavailable = `${quote} НЕТ В НАЛИЧИИ. Московская область. Цена с НДС.`;
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(unavailable) }),
    extract: async () => offer({ inStock: true, evidenceQuote: unavailable }),
  });
  assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
});

test('JSON-LD direct extraction preserves numeric lexemes and avoids the model when all facts are explicit', async () => {
  const exact = '1234.123456789012345678';
  const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: exact, priceCurrency: 'RUB', availability: 'https://schema.org/InStock', priceSpecification: { valueAddedTaxIncluded: true },
  } };
  const json = JSON.stringify(product).replace(`"price":"${exact}"`, `"price":${exact}`);
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html('Регион: Московская область.', title, `<script type="application/ld+json">${json}</script>`) }),
    extract: async () => { assert.fail('A fully evidenced JSON-LD offer should not consume a model request'); },
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].price, exact);
  assert.ok(result.offers[0].evidenceQuote.includes(`"price":"${exact}"`));
});

test('JSON-LD quantity, membership, coupon and conditional price restrictions cannot become exact offers', async () => {
  const restrictions = [
    { eligibleQuantity: { '@type': 'QuantitativeValue', minValue: '2', unitText: 'шт.' } },
    { eligibleQuantity: { value: '10' } },
    { minimumOrderQuantity: '2' },
    { validForMemberTier: { '@type': 'MemberProgramTier', name: 'Клуб' } },
    { couponCode: 'TEST-ONLY-COUPON' },
    { priceSpecification: { valueAddedTaxIncluded: true, validForMemberTier: 'https://shop.example/club' } },
    { priceSpecification: { valueAddedTaxIncluded: true, priceType: 'https://schema.org/MemberPrice' } },
    { priceSpecification: { valueAddedTaxIncluded: true, name: 'Цена по карте' } },
    { priceSpecification: { valueAddedTaxIncluded: true, referenceQuantity: { value: '100', unitText: 'шт.' } } },
    { priceSpecification: { '@type': 'CompoundPriceSpecification', valueAddedTaxIncluded: true, priceComponent: [{ price: '1' }] } },
  ];
  for (const restriction of restrictions) {
    const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
      '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
      priceSpecification: { valueAddedTaxIncluded: true }, ...restriction,
    } };
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
      // Even if the model overlooks the source restriction, grounding must reject it.
      extract: async () => offer(),
    });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, [], JSON.stringify(restriction));
  }
});

test('JSON-LD unconditional single-unit prices remain eligible while an unknown-price member offer cannot use the model fallback', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.', itemCondition: 'https://schema.org/NewCondition', offers: {
    '@type': 'Offer', price: '1234.5678', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
    eligibleQuantity: { minValue: '1' }, minimumOrderQuantity: '1',
    priceSpecification: { valueAddedTaxIncluded: true, referenceQuantity: { value: '1', unitText: 'шт.' } },
  } };
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => assert.fail('An unrestricted explicit one-unit price should use JSON-LD directly'),
  });
  assert.equal((await sources.findOffers(entry, unit, settings)).offers.length, 1);
  delete product.offers.price;
  product.offers.validForMemberTier = { name: 'Members' };
  const fallback = createMaterialPriceSources({
    fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }),
    extract: async () => offer(),
  });
  assert.deepEqual((await fallback.findOffers(entry, unit, settings)).offers, []);
});

test('structured current price prevents selecting a visible old or unrelated price', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.', offers: { '@type': 'Offer', price: '2000.1234', priceCurrency: 'RUB' } };
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`) }), extract: async () => offer() });
  assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
});

test('JSON-LD collection and category pages are skipped before model extraction', async () => {
  for (const type of ['ItemList', 'CollectionPage', 'SearchResultsPage']) {
    const metadata = { '@type': type, itemListElement: [{ '@type': 'Product', name: title }] };
    const sources = createMaterialPriceSources({
      fetchPage: async () => ({ html: html(undefined, title, `<script type="application/ld+json">${JSON.stringify(metadata)}</script>`) }),
      extract: async () => assert.fail('A category page must not be sent to the model'),
    });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []);
  }
});

test('an extraction deadline aborts the underlying model request rather than leaving it running', async (t) => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    deadlines.push(milliseconds);
    return originalTimeout(milliseconds === 60000 ? 15 : milliseconds);
  });
  let stopped = false;
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: html() }),
    extract: async (page, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { stopped = true; resolve(null); }, { once: true });
    }),
  });
  const result = await sources.findOffers(entry, unit, settings);
  assert.deepEqual(result.offers, []);
  assert.match(result.reason, /время/iu);
  assert.equal(stopped, true);
  assert.ok(deadlines.includes(60000));
});

test('main product text precedes large navigation and the extractor receives actual structured products', async () => {
  const product = { '@type': 'Product', name: title, unitText: 'шт.' };
  const sources = createMaterialPriceSources({
    fetchPage: async () => ({ html: `<nav>${'Каталог раздел '.repeat(2000)}</nav>${html(undefined, title, `<script type="application/ld+json">${JSON.stringify(product)}</script>`)}` }),
    extract: async (page) => { assert.ok(page.text.startsWith(title)); assert.ok(page.text.length <= 6200); assert.equal(page.structuredProducts[0].name, title); return offer(); },
  });
  assert.equal((await sources.findOffers(entry, unit, settings)).offers.length, 1);
});

test('free DuckDuckGo discovery unwraps outbound URLs, filters official domains and uses at most six total pages', async () => {
  const urls = Array.from({ length: 10 }, (_, index) => `https://${['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru'][index % 3]}/product-${index}`);
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      if (new URL(url).hostname === 'html.duckduckgo.com') return { html: urls.map(target => `<a href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=public">result</a>`).join('') };
      return { url, html: html() };
    }, extract: async () => offer(),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: { query: 'точный запрос' } }, unit, {});
  assert.equal(calls.length, 6);
  assert.equal(new URL(calls[0]).searchParams.get('q'), 'точный запрос');
  assert.deepEqual(calls.slice(1), urls.slice(0, 5));
  assert.equal(result.offers.length, 5);
  calls.length = 0;
  await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  const defaultQuery = new URL(calls[0]).searchParams.get('q');
  for (const domain of ['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru', 'strmir.ru', 'elka-palka.ru']) assert.ok(defaultQuery.includes('site:' + domain));
  assert.match(defaultQuery, / OR /u);
});

test('default discovery falls back from failed or empty DuckDuckGo to public Bing RSS within the same six-page budget', async () => {
  for (const failed of [true, false]) {
    const calls = [];
    const urls = Array.from({ length: 8 }, (_, index) => `https://${['petrovich.ru', 'lemanapro.ru', 'vseinstrumenti.ru'][index % 3]}/product-${index}?delivery=moscow&unit=piece`);
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><link>https://www.bing.com/</link>${urls.map((url, index) =>
      `<item><title>Товар в Московской области</title><link>${index % 2 ? url.replaceAll('&', '&amp;') : `<![CDATA[${url}]]>`}</link></item>`).join('')}
      <item><link>https://petrovich.ru.evil.example/wrong</link></item><item><link>https://127.0.0.1/private</link></item></channel></rss>`;
    const sources = createMaterialPriceSources({
      fetchPage: async (url, options) => {
        calls.push(url);
        const host = new URL(url).hostname;
        if (host === 'html.duckduckgo.com') {
          assert.equal(options.allowRss, false);
          if (failed) throw Object.assign(new Error('HTTP 400'), { code: 'HTTP_STATUS' });
          return { html: '<html><body>No results</body></html>' };
        }
        if (host === 'www.bing.com') {
          assert.equal(options.allowRss, true);
          assert.equal(new URL(url).searchParams.get('format'), 'rss');
          assert.equal(new URL(url).searchParams.get('cc'), 'RU');
          assert.equal(new URL(url).searchParams.get('setlang'), 'ru');
          assert.match(new URL(url).searchParams.get('q'), /Московская область/u);
          assert.equal(options.allowDomain('www.bing.com'), true);
          assert.equal(options.allowDomain('internal.example'), false);
          return { html: rss };
        }
        assert.equal(options.allowRss, undefined);
        return { url, html: html() };
      },
      extract: async () => offer(),
    });
    const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
    assert.equal(calls.length, 6);
    assert.deepEqual(calls.slice(2), urls.slice(0, 4));
    assert.equal(result.offers.length, 4);
    assert.ok(result.offers.every((item) => item.region === 'Московская область'));
  }
});

test('RSS discovery rejects DTDs/entities and filters non-supplier URLs without resolving external content', async () => {
  const calls = [];
  const sources = createMaterialPriceSources({
    fetchPage: async (url) => {
      calls.push(url);
      return { html: new URL(url).hostname === 'html.duckduckgo.com' ? '<html>No results</html>'
        : '<!DOCTYPE rss [<!ENTITY leaked SYSTEM "file:///private">]><rss><channel><item><link>&leaked;</link></item></channel></rss>' };
    },
    extract: async () => assert.fail('An entity reference must not produce a product page'),
  });
  const result = await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  assert.deepEqual(result.offers, []);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((url) => /^https:\/\/(?:html.duckduckgo.com|www.bing.com)\//u.test(url)));
});

test('an injected search remains one bounded operation and does not invoke a default search fallback', async () => {
  let searches = 0;
  const sources = createMaterialPriceSources({ search: async () => { searches++; return []; }, fetchPage: async () => assert.fail('Default search must not run') });
  assert.deepEqual((await sources.findOffers({ ...entry, priceTracking: {} }, unit, {})).offers, []);
  assert.equal(searches, 1);
});

test('RSS search cancellation reaches its active HTTPS fetch', async () => {
  const controller = new AbortController();
  let searchAborted = false;
  const sources = createMaterialPriceSources({
    fetchPage: async (url, { signal, allowRss }) => {
      if (!allowRss) throw new Error('DDG unavailable');
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => { searchAborted = true; resolve({ html: '<rss><channel/></rss>' }); }, { once: true });
        queueMicrotask(() => controller.abort());
      });
    },
  });
  await assert.rejects(sources.findOffers({ ...entry, priceTracking: {} }, unit, {}, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(searchAborted, true);
});

test('XML response content is accepted only with the explicit RSS permission', async (t) => {
  const rss = '<rss><channel><item><link>https://petrovich.ru/product</link></item></channel></rss>';
  const transport = mockedHttp(t, [
    { body: rss, headers: { 'content-type': 'text/xml; charset=utf-8' } },
    { body: rss, headers: { 'content-type': 'text/xml; charset=utf-8' } },
  ]);
  await assert.rejects(fetchPublicPage('https://www.bing.com/search?format=rss&q=test'), { code: 'CONTENT_TYPE' });
  const page = await fetchPublicPage('https://www.bing.com/search?format=rss&q=test', { allowRss: true });
  assert.equal(page.html, rss);
  assert.match(transport.calls[1].options.headers.Accept, /rss\+xml/u);
});

test('configured discovery domains are enforced while explicit public source URLs are limited to five', async () => {
  const fetched = [];
  const sources = createMaterialPriceSources({
    search: async () => ['https://lemanapro.ru.evil.example/p', 'https://vseinstrumenti.ru/p', 'http://petrovich.ru/p', 'https://127.0.0.1/p', 'https://petrovich.ru:8443/p', 'https://petrovich.ru@evil.example/p'],
    fetchPage: async url => { fetched.push(url); return { url, html: html() }; }, extract: async () => offer(),
  });
  await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  assert.deepEqual(fetched, ['https://vseinstrumenti.ru/p']);
  fetched.length = 0;
  await sources.findOffers({ ...entry, priceTracking: { sourceUrls: Array.from({ length: 9 }, (_, i) => `https://custom.example/product-${i}`) } }, unit, settings);
  assert.equal(fetched.length, 5);
});

test('CAPTCHA pages are skipped without model extraction or challenge bypass, including discovery challenges', async () => {
  let extracts = 0;
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html('Подтвердите, что вы не робот') }), extract: async () => { extracts++; return offer(); } });
  const result = await sources.findOffers(entry, unit, settings);
  assert.deepEqual(result.offers, []); assert.match(result.reason, /CAPTCHA/u); assert.equal(extracts, 0);
  const discovered = await sources.findOffers({ ...entry, priceTracking: {} }, unit, {});
  assert.deepEqual(discovered.offers, []); assert.match(discovered.reason, /CAPTCHA/u);
});

test('injected overlarge pages, unsafe final redirects and search result pages are not extracted', async () => {
  for (const raw of [{ html: 'a'.repeat(1024 * 1024 + 1) }, { url: 'https://169.254.169.254/metadata', html: html() }, { url: 'https://shop.example/search?q=material', html: html() }]) {
    let extracts = 0;
    const sources = createMaterialPriceSources({ fetchPage: async () => raw, extract: async () => { extracts++; return offer(); } });
    assert.deepEqual((await sources.findOffers(entry, unit, settings)).offers, []); assert.equal(extracts, 0);
  }
});

test('public HTTPS fetch rejects private, link-local, reserved, credentialed and non-HTTPS destinations before connecting', async (t) => {
  const transport = mockedHttp(t, []);
  for (const url of ['http://example.com/', 'file:///etc/passwd', 'https://localhost/', 'https://10.0.0.1/', 'https://127.0.0.1/', 'https://2130706433/',
    'https://0x7f000001/', 'https://169.254.169.254/', 'https://172.16.0.1/', 'https://192.168.1.1/', 'https://100.100.100.200/',
    'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[fc00::1]/', 'https://[fe80::1]/', 'https://example.com:8443/', 'https://user:pass@example.com/']) {
    await assert.rejects(fetchPublicPage(url), { code: 'UNSAFE_URL' }, url);
  }
  assert.deepEqual(transport.calls, []); assert.deepEqual(transport.lookups, []);
});

test('DNS answers are checked at every redirect and a mixed public/private DNS answer is rejected', async (t) => {
  const transport = mockedHttp(t, [{ status: 302, headers: { location: 'https://private.example/product' } }], hostname => [{ address: hostname === 'private.example' ? '10.1.2.3' : '93.184.216.34', family: 4 }]);
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'PRIVATE_ADDRESS' });
  assert.equal(transport.calls.length, 1); assert.deepEqual(transport.lookups, ['shop.example', 'private.example']);
});

test('HTTPS connects using the pinned public DNS answer, with TLS verification and no shared connection pool', async (t) => {
  const transport = mockedHttp(t, [{ body: html() }], () => [{ address: '93.184.216.34', family: 4 }]);
  const page = await fetchPublicPage(sourceUrl);
  assert.equal(page.url, sourceUrl); assert.equal(transport.lookups.length, 1);
  const { options } = transport.calls[0]; assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
  assert.deepEqual(await new Promise((resolve, reject) => options.lookup('shop.example', { all: true }, (err, values) => err ? reject(err) : resolve(values))), [{ address: '93.184.216.34', family: 4 }]);
});

test('a hostname resolving to any private or reserved IPv4/IPv6 address is never requested', async (t) => {
  let answers = [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.10', family: 4 }];
  const transport = mockedHttp(t, [], () => answers);
  for (const blocked of [answers, [{ address: '::ffff:127.0.0.1', family: 6 }], [{ address: '2001:db8::1', family: 6 }]]) {
    answers = blocked; await assert.rejects(fetchPublicPage(sourceUrl), { code: 'PRIVATE_ADDRESS' });
  }
  assert.equal(transport.calls.length, 0);
});

test('streamed, advertised and decompressed bodies are bounded to one megabyte', async (t) => {
  mockedHttp(t, [
    { body: Buffer.alloc(1024 * 1024 + 1) },
    { headers: { 'content-length': String(1024 * 1024 + 1) } },
    { body: zlib.gzipSync(Buffer.alloc(1024 * 1024 + 1)), headers: { 'content-encoding': 'gzip' } },
  ]);
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'BODY_LIMIT' });
  await assert.rejects(fetchPublicPage(sourceUrl), { code: 'BODY_LIMIT' });
  await assert.rejects(fetchPublicPage(sourceUrl), error => ['BODY_LIMIT', 'ERR_BUFFER_TOO_LARGE'].includes(error.code));
});

test('request and extraction abort signals reach the underlying work, and pre-aborted checks do no work', async (t) => {
  let fetched = 0;
  const already = new AbortController(); already.abort();
  const unused = createMaterialPriceSources({ fetchPage: async () => { fetched++; return html(); } });
  await assert.rejects(unused.findOffers(entry, unit, settings, { signal: already.signal }), { name: 'AbortError' }); assert.equal(fetched, 0);
  const transport = mockedHttp(t, [{ neverEnd: true }]);
  const controller = new AbortController();
  const checking = fetchPublicPage(sourceUrl, { signal: controller.signal });
  while (!transport.calls.length) await Promise.resolve();
  controller.abort(); await assert.rejects(checking, { name: 'AbortError' }); assert.equal(transport.calls[0].destroyed, true);
  let modelAborted = false;
  const sources = createMaterialPriceSources({ fetchPage: async () => ({ html: html() }), extract: async (page, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { modelAborted = true; reject(Object.assign(new Error('Stopped'), { name: 'AbortError' })); }, { once: true });
  }) });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30);
  try { await assert.rejects(sources.findOffers(entry, unit, settings, { signal: stop.signal }), { name: 'AbortError' }); }
  finally { clearTimeout(timer); }
  assert.equal(modelAborted, true);
});

test('DNS lookup timeouts are bounded without opening an HTTPS connection', async (t) => {
  const transport = mockedHttp(t, []);
  t.mock.method(dns, 'lookup', () => new Promise(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = fetchPublicPage(sourceUrl);
  t.mock.timers.tick(12001);
  await assert.rejects(pending, { code: 'TIMEOUT' });
  assert.equal(transport.calls.length, 0);
});
