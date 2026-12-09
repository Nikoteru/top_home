const test = require('node:test');
const assert = require('node:assert/strict');
const { stripPriceHtml, scriptBlocks, hasUnclosedPriceBlocks } = require('../src/utils/materialPriceHtml');

test('price HTML stripping removes markup and nonvisible blocks while leaving raw entities and text intact', () => {
  const html = '<h1>Цемент &amp; песок</h1><p title="1 > 0">500&nbsp;руб.</p>'
    + '<!-- 1 руб --><script>window.price = "2 руб";</script><STYLE>body { color: red; }</STYLE>'
    + '<noscript>3 руб</noscript><svg><text>4 руб</text></svg><br>Москва';
  assert.equal(stripPriceHtml(html).replace(/\s+/gu, ' ').trim(), 'Цемент &amp; песок 500&nbsp;руб. Москва');
  assert.equal(hasUnclosedPriceBlocks(html), false);
  assert.equal(stripPriceHtml('До<b>цена</b>после'), 'До цена после');
  assert.equal(stripPriceHtml('Цена 500 руб'), 'Цена 500 руб');
  assert.equal(stripPriceHtml(null), '');
});

test('script extraction returns exact attributes and literal bodies without evaluating or decoding them', () => {
  const html = '<!-- <script>comment</script> --><script type="application/ld+json" data-note="a > b">'
    + '{"name":"Брус &amp; доска","price":22040.123456789012345678}</script>'
    + '<style><script>not a real script</script></style>'
    + '<SCRIPT nonce=one>throw new Error("must never run");</ScRiPt   >';
  assert.deepEqual([...scriptBlocks(html)], [
    [' type="application/ld+json" data-note="a > b"', '{"name":"Брус &amp; доска","price":22040.123456789012345678}'],
    [' nonce=one', 'throw new Error("must never run");'],
  ]);
  assert.equal(hasUnclosedPriceBlocks(html), false);
});

test('unclosed raw blocks, comments and tags discard their remaining contents without repeated scans', () => {
  for (const tail of ['<script>', '<STYLE>', '<noscript>', '<svg>', '<!--', '<span title="unterminated']) {
    const html = 'Visible price ' + tail + 'hidden 1 руб';
    assert.equal(stripPriceHtml(html), 'Visible price  ');
    assert.equal(hasUnclosedPriceBlocks(html), true);
    assert.deepEqual([...scriptBlocks(html)], []);
  }
  const repeated = 'Visible price ' + '<script>'.repeat(100000);
  assert.equal(stripPriceHtml(repeated), 'Visible price  ');
  assert.equal(hasUnclosedPriceBlocks(repeated), true);
  assert.deepEqual([...scriptBlocks(repeated)], []);
  const unclosedTags = 'Visible price ' + '<span '.repeat(100000);
  assert.equal(stripPriceHtml(unclosedTags), 'Visible price  ');
  assert.equal(hasUnclosedPriceBlocks(unclosedTags), true);
});

test('raw-block positions survive Unicode case expansion and custom tag names are ordinary markup', () => {
  const html = 'İstanbul <ScRiPt data-x="İ">bad</SCRIPT> Цена <script-widget>500 руб</script-widget>';
  assert.equal(stripPriceHtml(html).replace(/\s+/gu, ' ').trim(), 'İstanbul Цена 500 руб');
  assert.deepEqual([...scriptBlocks(html)], [[' data-x="İ"', 'bad']]);
  assert.equal(hasUnclosedPriceBlocks(html), false);
  assert.equal(hasUnclosedPriceBlocks('<svg/>'), false);
  assert.deepEqual([...scriptBlocks('<script src="one.js"/>')], []);
});

test('nested SVG content stays hidden and its raw text cannot terminate the outer SVG', () => {
  const html = 'Before<svg><svg><text>hidden</text></svg><text>also hidden</text>'
    + '<script>const text = "</svg>";</script><![CDATA[</svg>]]><!-- </svg> --></svg>After';
  assert.equal(stripPriceHtml(html), 'Before After');
  assert.equal(hasUnclosedPriceBlocks(html), false);
  assert.deepEqual([...scriptBlocks(html)], []);
  assert.equal(hasUnclosedPriceBlocks('<svg><svg></svg>'), true);
  assert.equal(stripPriceHtml('Before<svg><svg></svg>hidden'), 'Before ');
});
