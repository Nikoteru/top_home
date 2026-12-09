const rawTags = new Set(['script', 'style', 'noscript', 'svg']);

function tagEnd(source, start) {
  let quote = '';
  for (let index = start; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '>') return index;
  }
  return -1;
}

function rawClose(source, tag, start) {
  if (tag === 'svg') {
    let position = start, depth = 1;
    while (position < source.length) {
      const opening = source.indexOf('<', position);
      if (opening < 0) return null;
      if (source.startsWith('<!--', opening) || source.startsWith('<![CDATA[', opening)) {
        const comment = source.startsWith('<!--', opening), marker = comment ? '-->' : ']]>';
        const end = source.indexOf(marker, opening + (comment ? 4 : 9));
        if (end < 0) return null;
        position = end + marker.length;
        continue;
      }
      const end = tagEnd(source, opening + 1);
      if (end < 0) return null;
      const literal = source.slice(opening, end + 1);
      const token = literal.match(/^<(\/)?([a-z][\w:-]*)\b/iu);
      const name = token?.[2].toLowerCase();
      if (name === 'svg') {
        if (token[1]) {
          if (--depth === 0) return { index: opening, 0: literal };
        } else if (!/\/\s*>$/u.test(literal)) depth++;
      } else if (!token?.[1] && rawTags.has(name) && !/\/\s*>$/u.test(literal)) {
        const closing = rawClose(source, name, end + 1);
        if (!closing) return null;
        position = closing.index + closing[0].length;
        continue;
      }
      position = end + 1;
    }
    return null;
  }
  const closing = new RegExp('</' + tag + '\\s*>', 'giu');
  closing.lastIndex = start;
  return closing.exec(source);
}

// Every scan advances past the entire tag, comment or raw block it inspected.
// A missing terminator consumes the rest once instead of retrying at each '<'.
function* segments(value) {
  const source = String(value ?? '');
  let position = 0;
  while (position < source.length) {
    const start = source.indexOf('<', position);
    if (start < 0) { yield { text: source.slice(position) }; return; }
    if (start > position) yield { text: source.slice(position, start) };
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4);
      if (end < 0) { yield { unclosed: true }; return; }
      position = end + 3;
      yield {};
      continue;
    }
    const end = tagEnd(source, start + 1);
    if (end < 0) { yield { unclosed: true }; return; }
    const opening = source.slice(start, end + 1).match(/^<([a-z][\w:-]*)\b/iu);
    const tag = opening?.[1].toLowerCase();
    if (rawTags.has(tag) && !/\/\s*>$/u.test(source.slice(start, end + 1))) {
      const closing = rawClose(source, tag, end + 1);
      if (!closing) { yield { unclosed: true }; return; }
      yield { tag, attributes: source.slice(start + opening[0].length, end), body: source.slice(end + 1, closing.index) };
      position = closing.index + closing[0].length;
    } else {
      position = end + 1;
      yield {};
    }
  }
}

function stripPriceHtml(html) {
  const text = [];
  for (const segment of segments(html)) text.push(segment.text ?? ' ');
  return text.join('');
}

function* scriptBlocks(html) {
  for (const segment of segments(html)) if (segment.tag === 'script') yield [segment.attributes, segment.body];
}

function hasUnclosedPriceBlocks(html) {
  for (const segment of segments(html)) if (segment.unclosed) return true;
  return false;
}

module.exports = { stripPriceHtml, scriptBlocks, hasUnclosedPriceBlocks };
