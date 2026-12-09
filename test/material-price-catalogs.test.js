const test = require('node:test');
const assert = require('node:assert/strict');
const { createMaterialPriceCatalogs, parseCatalogXml, catalogCards, rankCatalogCandidates } = require('../src/services/materialPriceCatalogs');

const base = 'https://gostles.ru/sitemap-shop.xml';
const board = 'https://gostles.ru/product/doska-obreznaya-50-200-6000/';
const wanted = { title: 'Доска обрезная 50х200х6000 1 сорт' };
const sitemap = values => `<urlset>${values.map(url => `<url><loc>${url}</loc></url>`).join('')}</urlset>`;

test('literal sitemap and YML discovery reads same-shop public links without fetching XML resources', () => {
  const parsed = parseCatalogXml(sitemap([board, 'https://gostles.ru/category/doska-obreznaya-gost/',
    'https://gostles.ru.evil.example/product/wrong/', 'https://127.0.0.1/product/private/',
    'https://evil.gostles.ru/product/subdomain/', 'https://user@gostles.ru/product/credential/',
    'http://gostles.ru/product/insecure/']), base);
  assert.deepEqual(parsed.products, [{ url: board, title: '' }]);
  assert.equal(parsed.categories.length, 1);
  const yml = parseCatalogXml(`<yml_catalog><shop><offers><offer id="1"><url><![CDATA[${board}]]></url><name>Доска &amp; брус</name><price>1</price><available>true</available></offer></offers></shop></yml_catalog>`, base);
  assert.deepEqual(yml.products, [{ url: board, title: 'Доска & брус' }]);
  assert.ok(!('price' in yml.products[0]) && !('available' in yml.products[0]), 'Catalog prices and availability are not evidence');
  const index = parseCatalogXml('<sitemapindex><sitemap><loc>https://gostles.ru/sitemap-shop.xml</loc></sitemap></sitemapindex>', base);
  assert.deepEqual(index.indexes, [{ url: base, title: '' }]);
});

test('XML DTDs/entities, non-XML and over-one-megabyte catalogs are rejected, and link count is bounded', () => {
  for (const xml of [
    '<!DOCTYPE urlset SYSTEM "https://evil.example/xxe"><urlset/>',
    '<!DOCTYPE urlset [<!ENTITY x SYSTEM "file:///private">]><urlset/>',
    '<!ENTITY x "boom"><urlset/>', '<html>not an XML catalog</html>',
  ]) assert.throws(() => parseCatalogXml(xml, base), { code: 'CATALOG_XML' });
  assert.throws(() => parseCatalogXml('<urlset>' + ' '.repeat(1024 * 1024) + '</urlset>', base), { code: 'BODY_LIMIT' });
  assert.equal(parseCatalogXml(sitemap(Array(2100).fill(board)), base).products.length, 2000);
});

test('supplier card extraction ignores navigation, foreign destinations and nameless image links', () => {
  const cards = catalogCards(`<a href="/nav">Navigation</a>
    <a class="cover_box with_hover" href="obreznaya-doska-50-200" title="Обрезная доска 50 х 200 мм 1 сорт"><img></a>
    <a class="cover_box with_hover" href="https://evil.example/board" title="Обрезная доска 50х200">foreign</a>
    <a class="cover_box with_hover" href="https://gostles.ru/product/doska/" title="Обрезная доска 50х200">other shop</a>
    <a class="cover_box with_hover" href="/products?keyword=wood" title="Search">search</a>`, 'https://elka-palka.ru/obreznaya-doska');
  assert.deepEqual(cards, [{ url: 'https://elka-palka.ru/obreznaya-doska-50-200', title: 'Обрезная доска 50 х 200 мм 1 сорт' }]);
  assert.deepEqual(catalogCards(`<a href="${board}"><img></a><a href="${board}">Доска обрезная 50х200х6000</a>`, base), [{ url: board, title: 'Доска обрезная 50х200х6000' }]);
});

test('ranking selects exact product kind, section, length and grade before the candidate cap', () => {
  const products = Array.from({ length: 60 }, (_, index) => ({ url: `https://elka-palka.ru/doska-${index}`, title: `Доска обрезная ${index + 1}х200х6000 2 сорт` }));
  const exact = { url: 'https://elka-palka.ru/exact', title: 'Обрезная доска 50х200 мм 1 сорт ГОСТ' };
  products.push(
    { url: 'https://elka-palka.ru/planed', title: 'Доска строганая 50х200х6000 1 сорт' },
    { url: 'https://elka-palka.ru/beam', title: 'Брус обрезной 50х200х6000 1 сорт' },
    { url: 'https://elka-palka.ru/short', title: 'Доска обрезная 50х200х3000 1 сорт' }, exact);
  assert.deepEqual(rankCatalogCandidates(products, wanted).map(item => item.url), ['https://elka-palka.ru/beam', exact.url]);
  assert.equal(rankCatalogCandidates([{ url: 'https://elka-palka.ru/beam', title: 'Обрезной брус 100х200 мм 1 сорт' }], { title: 'Брус 200х100х6000 1 сорт' }).length, 1);
});

test('OSB aliases and all physical dimensions rank the simple product before use-specific duplicate pages', () => {
  const plain = { url: 'https://elka-palka.ru/osp-9', title: 'ОСП 9 мм 1250х2500' };
  const results = rankCatalogCandidates([
    ...Array.from({ length: 30 }, (_, index) => ({ url: `https://elka-palka.ru/osb-clone-${index}`, title: 'OSB-3 плита 9 мм для гаража 1250х2500' })),
    { url: 'https://elka-palka.ru/wrong', title: 'ОСП 12 мм 1250х2500' }, plain,
  ], { title: 'ОСБ плита 2500х1250х9мм' });
  assert.equal(results[0].url, plain.url);
  assert.ok(!results.some(item => item.url.endsWith('/wrong')));
});

test('one supplier category is loaded once and reused for a batch of different unbound dimensions', async () => {
  const cache = createMaterialPriceCatalogs();
  const calls = [];
  const titles = ['Доска обрезная 50х200х6000 1 сорт', 'Доска обрезная 50х150х6000 1 сорт', 'Доска обрезная 25х100х6000 1 сорт'];
  const fetch = async url => {
    calls.push(url);
    if (url.endsWith('.xml')) return sitemap(['https://gostles.ru/category/doska-obreznaya-gost/']);
    return titles.map((title, index) => `<a href="/product/board-${index}/">${title}</a>`).join('');
  };
  for (let index = 0; index < 56; index++) {
    const result = await cache.findCandidates('gostles.ru', { title: titles[index % titles.length] }, { fetch });
    assert.equal(result.length, 1);
    assert.equal(result[0].title, titles[index % titles.length]);
  }
  assert.deepEqual(calls, ['https://gostles.ru/category/doska-obreznaya-gost/']);
  const separate = createMaterialPriceCatalogs();
  await separate.findCandidates('gostles.ru', wanted, { fetch });
  assert.equal(calls.length, 2, 'Catalog caches belong to the updater/source instance');
});

test('available Gostles categories do not depend on a working sitemap', async () => {
  const cache = createMaterialPriceCatalogs();
  const calls = [];
  const products = await cache.findCandidates('gostles.ru', wanted, { fetch: async url => {
    calls.push(url);
    if (url.endsWith('.xml')) throw Object.assign(new Error('Sitemap unavailable'), { code: 'HTTP_STATUS', httpStatus: 503 });
    return `<a href="${board}">Доска обрезная 50х200х6000 1 сорт</a>`;
  } });
  assert.equal(products.length, 1);
  assert.deepEqual(calls, ['https://gostles.ru/category/doska-obreznaya-gost/']);
});

test('category not-found and own-host redirects can use the sitemap, but forbidden/challenged requests are not retried', async () => {
  for (const rejection of [{ code: 'HTTP_STATUS', httpStatus: 403 }, { code: 'CAPTCHA' }]) {
    const calls = [];
    const cache = createMaterialPriceCatalogs();
    await assert.rejects(cache.findCandidates('gostles.ru', wanted, { fetch: async url => {
      calls.push(url);
      throw Object.assign(new Error('Blocked'), rejection);
    } }), rejection);
    assert.equal(calls.length, 1);
  }
  const missing = createMaterialPriceCatalogs();
  const missingCalls = [];
  const found = await missing.findCandidates('gostles.ru', wanted, { fetch: async url => {
    missingCalls.push(url);
    if (url.endsWith('.xml')) return sitemap([board]);
    throw Object.assign(new Error('Not found'), { code: 'HTTP_STATUS', httpStatus: 404 });
  } });
  assert.equal(found[0]?.url, board);
  assert.equal(missingCalls.length, 2);
  const moved = createMaterialPriceCatalogs();
  const newCategory = 'https://gostles.ru/category/obreznaya-doska-gost/';
  const movedCalls = [];
  const movedProducts = await moved.findCandidates('gostles.ru', wanted, { fetch: async url => {
    movedCalls.push(url);
    if (url.endsWith('.xml')) return sitemap([newCategory]);
    return { url: newCategory, html: `<a href="${board}">Доска обрезная 50х200х6000 1 сорт</a>` };
  } });
  assert.equal(movedProducts[0]?.url, board);
  assert.deepEqual(movedCalls, ['https://gostles.ru/category/doska-obreznaya-gost/', 'https://gostles.ru/sitemap-shop.xml', newCategory]);
});

test('catalog redirects are restricted to the exact supplier and aborted loads are retryable', async () => {
  const cache = createMaterialPriceCatalogs();
  await assert.rejects(cache.findCandidates('elka-palka.ru', wanted, { fetch: async () => ({ url: 'https://127.0.0.1/private', html: '' }) }), { code: 'SOURCE_DOMAIN' });
  const retryable = createMaterialPriceCatalogs();
  await assert.rejects(retryable.findCandidates('elka-palka.ru', wanted, { fetch: () => { throw Object.assign(new Error('Stopped'), { name: 'AbortError' }); } }), { name: 'AbortError' });
  const result = await retryable.findCandidates('elka-palka.ru', wanted, { fetch: async () => '<a class="cover_box with_hover" href="/board" title="Доска обрезная 50х200х6000 1 сорт"></a>' });
  assert.equal(result.length, 1);
});

test('public Woo catalog discovers canonical products with projected fields and never treats API prices as evidence', async () => {
  const { parseWooCatalog } = require('../src/services/materialPriceCatalogs');
  const url = 'https://emwoody.ru/shop/izolyaczionnye-materialy/films/izospan-b-35/';
  const list = JSON.stringify([{ name: 'Изоспан B 35 м2 &#8212; пленка', permalink: url, prices: { price: '1' } },
    { name: 'Изоспан B', permalink: 'https://evil.example/izospan' },
    { name: 'Изоспан B', permalink: 'https://emwoody.ru.evil.example/shop/item/' }]);
  assert.deepEqual(parseWooCatalog(list, 'https://emwoody.ru/wp-json/wc/store/v1/products'), [{ url, title: 'Изоспан B 35 м2 — пленка' }]);
  const catalogs = createMaterialPriceCatalogs(), calls = [];
  const found = await catalogs.findCandidates('emwoody.ru', { title: 'Пароизоляция Изоспан B' }, { fetch: async value => { calls.push(value); return { html: list, url: value }; } });
  assert.equal(found[0].url, url); assert.equal(found[0].price, undefined);
  assert.equal(calls.length, 1); const query = new URL(calls[0]);
  assert.equal(query.searchParams.get('search'), 'Изоспан'); assert.equal(query.searchParams.get('_fields'), 'id,name,permalink');
  assert.equal(catalogs.supports('emwoody.ru', { title: 'Сенеж антисептик' }), true);
  assert.throws(() => parseWooCatalog('{}', url), { code: 'CATALOG_JSON' });
});

test('official RVUL sitemap ranks the same rectangular plate regardless of dimension-axis order', async () => {
  const catalogs = createMaterialPriceCatalogs(), url = 'https://shop.rvul.ru/lajt-batts-skandik-800-600-100/';
  const entry = { title: 'Роквул Лайт Баттс Скандик 100х600х800 мм' };
  assert.equal(catalogs.supports('shop.rvul.ru', entry), true);
  const found = await catalogs.findCandidates('shop.rvul.ru', entry, { fetch: async () => sitemap([url,
    'https://shop.rvul.ru/lajt-batts-skandik-1200-600-100/', 'https://other.example/lajt-batts-skandik-800-600-100/']) });
  assert.deepEqual(found.map(value => value.url), [url]);
  assert.equal(catalogs.supports('shop.rvul.ru', { title: 'Доска 50х200х6000' }), false);
});

test('Elka film and profile catalogs are searched directly even when external search is unavailable', async () => {
  const catalogs = createMaterialPriceCatalogs(), calls = [];
  const result = await catalogs.findCandidates('elka-palka.ru', { title: 'Пароизоляция Изоспан B' }, { fetch: async url => {
    calls.push(url);return '<a class="cover_box with_hover" href="/izospan-b" title="Изоспан В"></a><a class="cover_box with_hover" href="/izospan-am" title="Изоспан AM"></a>';
  } });
  assert.deepEqual(calls, ['https://elka-palka.ru/plenki-krovelnye']);
  assert.equal(result.length, 1); assert.equal(result[0].url, 'https://elka-palka.ru/izospan-b');
  assert.equal(catalogs.supports('elka-palka.ru', { title: 'Имитация бруса АБ' }), true);
});
