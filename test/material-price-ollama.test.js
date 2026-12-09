const test = require('node:test');
const assert = require('node:assert/strict');
const { createOllamaPriceExtractor } = require('../src/services/materialPriceOllama');
const input = { entry: { title: 'Цемент М500' }, unit: { value: 'шт' }, url: 'https://shop.ru/cement', title: 'Цемент М500', text: 'Цена 500 руб / шт', structuredProducts: [] };
test('uses a free local JSON-schema model and never sends an API key', async () => {
  let request;
  const extractor = createOllamaPriceExtractor({ fetchImpl: async (url, options) => {
    request = { url, ...options };
    return Response.json({ done: true, message: { content: JSON.stringify({ match: false }) } });
  } });
  assert.equal(await extractor.extract(input), null);
  assert.equal(request.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(request.headers.Authorization, undefined);
  const body = JSON.parse(request.body);
  assert.equal(body.stream, false);
  assert.equal(body.options.num_thread, 1);
  assert.equal(body.options.num_ctx, 2048);
  assert.equal(body.format.type, 'object');
});
test('remote or cloud model endpoints cannot silently create paid requests', () => {
  assert.throws(() => createOllamaPriceExtractor({ endpoint: 'https://api.openai.com' }));
  assert.throws(() => createOllamaPriceExtractor({ model: 'some-model:cloud' }));
});

test('extraction preserves the published piece price and unit when the catalog requests cubic metres', async () => {
  const source={match:true,title:'Доска сухая строганная 20х150х6000 мм',price:'870',unit:'шт',
    inStock:true,region:'Москва',vatIncluded:true,condition:'new',priceKind:'exact',evidenceQuote:'Доска сухая строганная 20х150х6000 мм — 870 руб / шт, с НДС, в наличии, Москва.'};
  let context;
  const extractor=createOllamaPriceExtractor({fetchImpl:async(url,options)=>{
    const body=JSON.parse(options.body);context=JSON.parse(body.messages.find(message=>message.role==='user').content);
    return Response.json({done:true,message:{content:JSON.stringify(source)}});
  }});
  const found=await extractor.extract({...input,entry:{title:source.title},unit:{value:'м³'},text:source.evidenceQuote});
  assert.equal(context.wanted.unit,'м³');
  assert.equal(found.price,'870');
  assert.equal(found.unit,'шт');
  assert.equal(found.evidenceQuote,source.evidenceQuote);
  assert.equal(found.conversion,undefined,'deterministic conversion belongs to the verified offer pipeline');
});
test('missing models and invalid/truncated outputs fail explicitly', async () => {
  const missing = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ models: [] }) });
  await assert.rejects(missing.ensureReady(), /не установлена/);
  const malformed = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ done: true, message: { content: '{}' } }) });
  assert.equal(await malformed.extract(input), null);
  const truncated = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ done: false, message: { content: '{' } }) });
  await assert.rejects(truncated.extract(input), /не завершила/);
});

test('extraction uses the curated product identity and keeps query text out of matching', async () => {
  const wanted = [];
  const extractor = createOllamaPriceExtractor({ fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body);
    wanted.push(JSON.parse(body.messages.find((message) => message.role === 'user').content).wanted);
    return Response.json({ done: true, message: { content: JSON.stringify({ match: false }) } });
  } });
  await extractor.extract({ ...input, entry: { title: 'Цемент М500 (для фундамента)', priceTracking: { matchTitle: 'Цемент М500 50 кг', query: 'купить дешево' } } });
  await extractor.extract({ ...input, entry: { title: input.entry.title, priceTracking: { matchTitle: ' ', query: 'другой товар' } } });
  assert.equal(wanted[0].title, 'Цемент М500 50 кг');
  assert.equal(wanted[1].title, input.entry.title);
  assert.equal(wanted[0].unit, input.unit.value);
});

test('a slow valid model response fits the aligned two-minute budget and parent cancellation still wins', async (t) => {
  const timeouts = [], originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    timeouts.push(milliseconds);
    return originalTimeout(milliseconds === 120000 ? 80 : milliseconds === 60000 ? 15 : milliseconds);
  });
  const value = { match: true, title: input.title, price: '500', unit: 'шт', inStock: true, region: 'Москва',
    vatIncluded: true, condition: 'new', priceKind: 'exact', evidenceQuote: input.text };
  const extractor = createOllamaPriceExtractor({ fetchImpl: async (url, { signal }) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 30);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    return Response.json({ done: true, message: { content: JSON.stringify(value) } });
  } });
  assert.equal((await extractor.extract(input)).price, '500');
  assert.ok(timeouts.includes(120000)); assert.ok(!timeouts.includes(60000));
  const parent = new AbortController();
  const cancelled = extractor.extract(input, { signal: parent.signal });
  parent.abort();
  await assert.rejects(cancelled, { name: 'AbortError', code: 'ABORT_ERR' });
});

test('the model deadline bounds a stalled response body and cancels its reader', async () => {
  let cancelled = false;
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const extractor = createOllamaPriceExtractor({ timeoutMs: 5, fetchImpl: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })) });
    await assert.rejects(extractor.extract(input), { code: 'MODEL_TIMEOUT' });
    assert.equal(cancelled, true);
  } finally { clearTimeout(keepAlive); }
});

test('parent budget expires before the model budget without waiting for an ignored transport signal', async () => {
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const extractor = createOllamaPriceExtractor({ fetchImpl: async () => new Promise(() => {}) });
    await assert.rejects(extractor.extract(input, { signal: AbortSignal.timeout(5) }), { code: 'MODEL_TIMEOUT' });
    const parent = new AbortController(); parent.abort();
    let calls = 0;
    const preCancelled = createOllamaPriceExtractor({ fetchImpl: async () => { calls++; return Response.json({}); } });
    await assert.rejects(preCancelled.extract(input, { signal: parent.signal }), { code: 'ABORT_ERR' });
    assert.equal(calls, 0);
  } finally { clearTimeout(keepAlive); }
});

test('model context keeps one bounded primary SKU, its commercial facts and trailing factual excerpts', async () => {
  const primary = { '@type': 'Product', name: input.title, description: 'x'.repeat(120000), image: 'x'.repeat(120000),
    offers: { '@type': 'Offer', price: '500', priceCurrency: 'RUB', availability: 'https://schema.org/InStock',
      priceSpecification: { valueAddedTaxIncluded: true, unitText: 'шт' } } };
  let context;
  const extractor = createOllamaPriceExtractor({ fetchImpl: async (url, options) => {
    context = JSON.parse(JSON.parse(options.body).messages.find(message => message.role === 'user').content);
    return Response.json({ done: true, message: { content: JSON.stringify({ match: false }) } });
  } });
  const tail = 'Москва. Цена с НДС. В наличии.';
  await extractor.extract({ ...input, text: input.text + 'x'.repeat(6000) + tail,
    structuredProducts: [{ ...primary, name: 'Another product' }, primary] });
  assert.equal(context.source.products.length, 1);
  assert.equal(context.source.products[0].name, input.title);
  assert.equal(context.source.products[0].offers.price, '500');
  assert.equal(context.source.products[0].offers.priceSpecification.valueAddedTaxIncluded, true);
  assert.equal(context.source.products[0].image, undefined);
  assert.ok(context.source.text.includes(tail));
  assert.ok(context.source.text.startsWith(input.text));
  assert.ok(context.source.text.length + JSON.stringify(context.source.products).length <= 2600);
});
