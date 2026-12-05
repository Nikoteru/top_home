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
  assert.equal(body.format.type, 'object');
});
test('remote or cloud model endpoints cannot silently create paid requests', () => {
  assert.throws(() => createOllamaPriceExtractor({ endpoint: 'https://api.openai.com' }));
  assert.throws(() => createOllamaPriceExtractor({ model: 'some-model:cloud' }));
});
test('missing models and invalid/truncated outputs fail explicitly', async () => {
  const missing = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ models: [] }) });
  await assert.rejects(missing.ensureReady(), /не установлена/);
  const malformed = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ done: true, message: { content: '{}' } }) });
  assert.equal(await malformed.extract(input), null);
  const truncated = createOllamaPriceExtractor({ fetchImpl: async () => Response.json({ done: false, message: { content: '{' } }) });
  await assert.rejects(truncated.extract(input), /не завершила/);
});
