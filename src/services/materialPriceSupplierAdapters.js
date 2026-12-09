const { materialMatchTitle, titleMatches, normalizeUnit, decimal, isTimberProduct } = require('../utils/materialPricePolicy');
const { stripPriceHtml, scriptBlocks, hasUnclosedPriceBlocks } = require('../utils/materialPriceHtml');
const { createSupplierPolicyCache, validSupplierPolicy } = require('./materialPriceSupplierPolicies');
const { extractSenezhOffer } = require('./materialPriceSenezh');
const { extractPublicRetailOffer } = require('./materialPricePublicRetail');
const { extractNagelOffer } = require('./materialPriceNagel');
const { extractMeshOffer } = require('./materialPriceMesh');

const normalize = (value) => String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
const key = (value) => normalize(value).toLocaleLowerCase('ru').replaceAll('ё', 'е');
function decodeHtml(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', thinsp: ' ', sup2: '²', sup3: '³', times: '×', ndash: '–', mdash: '—', rub: '₽' };
  return String(value || '').replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/giu, (original, entity) => {
    if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? original;
    const code = /^#x/iu.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
  });
}
function stripHtml(value) {
  return normalize(decodeHtml(stripPriceHtml(value)));
}
function attributes(value) {
  const result = Object.create(null);
  for (const match of value.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
    const name = match[1].toLowerCase();
    if (Object.hasOwn(result, name)) return null;
    result[name] = decodeHtml(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return result;
}

// Only inspect literal markup. Scripts are kept as source ranges, never run.
// Parent/child relationships matter here: an unrelated price elsewhere on the
// page cannot supply a missing cell in the product's variant table.
function markupNodes(html) {
  if (hasUnclosedPriceBlocks(html)) return null;
  const root = { children: [] }, stack = [root], nodes = [];
  const tokens = /<!--[\s\S]*?-->|<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?([a-z][\w:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>/giu;
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  for (const match of html.matchAll(tokens)) {
    if (!match[1] && !match[2]) continue;
    const tag = (match[1] || match[2]).toLowerCase();
    if (match[0].startsWith('</')) {
      const index = stack.findLastIndex((node) => node.tag === tag);
      if (index > 0) {
        stack[index].end = match.index + match[0].length;
        stack.splice(index);
      }
      continue;
    }
    const opening = match[0].match(/^<[\w:-]+((?:"[^"]*"|'[^']*'|[^'">])*)>/u);
    const attrs = attributes(opening?.[1] || '');
    if (nodes.length >= 20000 || stack.length > 100) return null;
    const node = { tag, attrs: attrs || Object.create(null), invalidAttributes: !attrs, parent: stack.at(-1), children: [], start: match.index, end: null };
    node.parent.children.push(node);
    nodes.push(node);
    if (match[1] || voidTags.has(tag) || /\/>$/u.test(match[0])) node.end = match.index + match[0].length;
    else stack.push(node);
  }
  return nodes;
}
const hasClasses = (node, ...names) => names.every((name) => (node.attrs.class || '').split(/\s+/u).includes(name));
const inside = (node, parent) => node.start > parent.start && node.end && node.end < parent.end;
const nodeText = (node, html) => node?.end ? stripHtml(html.slice(node.start, node.end)) : '';
function closest(node, predicate) {
  for (let parent = node.parent; parent?.tag; parent = parent.parent) if (predicate(parent)) return parent;
  return null;
}
function visible(node) {
  for (let parent = node; parent?.tag; parent = parent.parent) {
    if (parent.invalidAttributes || Object.hasOwn(parent.attrs, 'hidden') || Object.hasOwn(parent.attrs, 'disabled') || /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(parent.attrs.style || '')
      || parent.attrs['aria-hidden'] === 'true') return false;
  }
  return true;
}
function money(value) {
  const raw = normalize(value);
  if (!/^(?:\d{1,16}|\d{1,3}(?: \d{3})+)(?:[.,]\d{1,18})?$/u.test(raw)) return null;
  const clean = raw.replaceAll(' ', '').replace(',', '.');
  return decimal(clean) ? clean : null;
}
const sameMoney = (left, right) => money(left) && money(right) && decimal(money(left)) === decimal(money(right));
const schemaValue = (value, wanted) => typeof value === 'string' && new RegExp('^(?:https?://schema\\.org/)?' + wanted + '$', 'u').test(value);

// Elka's embedded literal maps each radio ID to a payment_price. The standard
// column and its VAT label are corroborated against this map. Restrict parsing
// to quoted fields/primitive arrays and reject duplicate or dynamic definitions.
function variantLiterals(html) {
  const scripts = [...scriptBlocks(html)].map(([, body]) => body).join('\n');
  const declarations = [...scripts.matchAll(/\bvar\s+variants\s*=\s*\{([\s\S]*?)\}\s*;/gu)];
  if (declarations.length !== 1) return null;
  const source = declarations[0][1], variants = new Map();
  let position = 0;
  for (const record of source.matchAll(/(['"])(\d+)\1\s*:\s*\{([^{}]*)\}\s*,?/gu)) {
    if (source.slice(position, record.index).trim() || variants.has(record[2])) return null;
    const fields = Object.create(null), body = record[3];
    let fieldPosition = 0;
    for (const field of body.matchAll(/(['"])([a-z_]+)\1\s*:\s*(?:"([^"\\]*)"|'([^'\\]*)'|(\[(?:\s*(?:\d+|"[^"\\]*"|'[^'\\]*')\s*,?)*\]))\s*,?/gu)) {
      if (body.slice(fieldPosition, field.index).trim() || Object.hasOwn(fields, field[2])) return null;
      fields[field[2]] = field[3] ?? field[4] ?? field[5];
      fieldPosition = field.index + field[0].length;
    }
    if (body.slice(fieldPosition).trim() || !fields.name || !money(fields.payment_price) || !money(fields.price)
      || !/^(?:руб|RUB)$/u.test(fields.currency || '')) return null;
    variants.set(record[2], fields);
    position = record.index + record[0].length;
  }
  return source.slice(position).trim() || !variants.size || variants.size > 20 ? null : variants;
}
function singleUnitLabel(label, unit) {
  // The number of pieces in a cubic metre is descriptive; it is never used to
  // calculate a price. Packs, minimum orders and alternative grades are refused.
  if (normalizeUnit(unit) === 'м3') return /^1\s+(?:куб\.\s*м|м³|м3)(?:\s*\(\d+\s+шт\.?\))?$/iu.test(label);
  if (normalizeUnit(unit) === 'шт') return /^1\s+(?:шт\.?|лист)$/iu.test(label);
  if (/^рулон$/iu.test(normalize(unit))) return /^\d+(?:[.,]\d+)?\s*(?:кв\.?\s*м\.?|м[²2])$/iu.test(label);
  return false;
}

function elkaOsbRowIdentity(variant, thicknessCell, facesCell, html, productName, wanted) {
  // This seven-cell layout names one physical OSB sheet rather than a quantity.
  // Its dimensions and class must agree with the literal SKU, the visible row,
  // and the primary Product/H1. No pack or area conversion is performed.
  if (!/^(?:OSB|ОСБ|ОСП)\s*-?\s*[1-4]$/iu.test(normalize(variant.name))
    || thicknessCell.children.length || facesCell.children.length
    || normalize(variant.color) !== nodeText(thicknessCell, html)
    || normalize(variant.height) !== nodeText(facesCell, html)) return null;
  const thickness = normalize(variant.color).match(/^(\d+(?:[.,]\d+)?)\s+мм$/iu);
  const faces = normalize(variant.height).match(/^(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)(?:\s+мм)?$/iu);
  if (!thickness || !faces || !decimal(thickness[1]) || !decimal(faces[1]) || !decimal(faces[2])) return null;
  const rowTitle = `${variant.name} ${thickness[1]}х${faces[1]}х${faces[2]} мм`;
  return titleMatches(wanted, rowTitle) && titleMatches(productName, rowTitle) && titleMatches(rowTitle, productName) ? rowTitle : null;
}

function elkaProductIdentity(product, nodes, wanted, url, preferDimensions = false) {
  const primary = titleMatches(wanted, product.name) ? { title: normalize(product.name) } : null;
  if (primary && !preferDimensions) return primary;
  // Some Elka H1s name only the section. Length is accepted solely from the
  // consistent primary head descriptions of this canonical product URL.
  const headNodes = nodes.filter((node) => closest(node, (parent) => parent.tag === 'head'));
  const descriptions = headNodes.filter((node) => node.tag === 'meta' && key(node.attrs.name) === 'description');
  const openGraph = headNodes.filter((node) => node.tag === 'meta' && key(node.attrs.property) === 'og:description');
  const canonicals = headNodes.filter((node) => node.tag === 'link' && key(node.attrs.rel) === 'canonical');
  const openGraphUrls = headNodes.filter((node) => node.tag === 'meta' && key(node.attrs.property) === 'og:url');
  if (descriptions.length !== 1 || openGraph.length !== 1 || canonicals.length !== 1 || openGraphUrls.length !== 1
    || normalize(descriptions[0].attrs.content) !== normalize(openGraph[0].attrs.content)
    || canonicals[0].attrs.href !== url || openGraphUrls[0].attrs.content !== url
    || (product.url && product.url !== url)) return primary;
  const description = normalize(descriptions[0].attrs.content);
  const triples = [...description.matchAll(/(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)/giu)];
  const section = normalize(product.name).match(/(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)(?!\s*[xх×]\s*\d)/iu);
  if (triples.length !== 1 || !section || /\d\s*[xх×]\s*\d+\s*[xх×]\s*\d/iu.test(product.name)
    || !sameMoney(section[1], triples[0][1]) || !sameMoney(section[2], triples[0][2])
    || !titleMatches(normalize(product.name).slice(0, section.index), description)) return primary;
  const dimensions = triples[0].slice(1).map((value) => value.replace(',', '.')).join('х');
  const title = normalize(product.name).replace(section[0], dimensions);
  if (!titleMatches(wanted, title)) return primary;
  return { title, evidenceAttributes: { description, openGraphDescription: normalize(openGraph[0].attrs.content), canonicalUrl: url } };
}

function millimetresFromMetres(value) {
  const amount = decimal(value);
  if (!amount) return null;
  const scaled = amount * 1000n, scale = 10n ** 18n;
  const fraction = String(scaled % scale).padStart(18, '0').replace(/0+$/u, '');
  return String(scaled / scale) + (fraction ? '.' + fraction : '');
}
function elkaWoodFeatureIdentity(product, nodes, html, label, wanted, url) {
  if (!/(?:брус|доск|рейк)/iu.test(product.name)) return null;
  const lengthLabel = normalize(label).match(/^(\d+(?:[.,]\d+)?)\s*(?:м|метр(?:а|ов)?)(?:\s*\((камерной сушки)\))?$/iu);
  const sections = nodes.filter(node => node.attrs.id === 'tab2' && node.end && visible(node));
  if (sections.length !== 1) return null;
  const tables = nodes.filter(node => hasClasses(node, 'basic-table') && inside(node, sections[0]) && visible(node));
  if (tables.length !== 1) return null;
  const features = new Map();
  for (const row of nodes.filter(node => node.tag === 'tr' && inside(node, tables[0]))) {
    if (row.children.length !== 2 || row.children[0].tag !== 'th' || row.children[1].tag !== 'td'
      || !row.children.every(visible)) return null;
    const name = key(nodeText(row.children[0], html));
    if (features.has(name)) return null;
    features.set(name, nodeText(row.children[1], html));
  }
  const thickness = features.get('толщина, мм'), width = features.get('ширина, мм'), length = features.get('длина, м');
  if (!money(thickness) || !money(width) || !money(length) || lengthLabel && !sameMoney(lengthLabel[1], length)) return null;
  const section = normalize(product.name).match(/(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)(?:\s*[xх×]\s*(\d+(?:[.,]\d+)?))?\s*мм/iu);
  const lengthMm = millimetresFromMetres(length);
  if (!section || !(sameMoney(section[1], thickness) && sameMoney(section[2], width)
    || sameMoney(section[1], width) && sameMoney(section[2], thickness)) || section[3] && !sameMoney(section[3], lengthMm)) return null;
  let title = normalize(product.name).replace(section[0], `${money(thickness)}х${money(width)}х${lengthMm} мм`)
    + (lengthLabel?.[2] ? ` сух. ${lengthLabel[2]}` : '');
  let primaryDescription;
  if (/(?<![\p{L}])обрезная(?=$|[^\p{L}])/iu.test(wanted)
    && /^Доска\s+строган(?:ая|ная)\s/iu.test(normalize(product.name))
    && !/(?<![\p{L}])(?:необрезная|обрезная)(?=$|[^\p{L}])/iu.test(product.name)) {
    const descriptions = nodes.filter(node => node.attrs.id === 'tab1' && node.end && visible(node));
    const canonicals = nodes.filter(node => node.tag === 'link' && key(node.attrs.rel) === 'canonical'
      && closest(node, parent => parent.tag === 'head'));
    const headings = nodes.filter(node => node.tag === 'h1' && visible(node) && key(nodeText(node, html)) === key(product.name));
    if (url && product.url === url && canonicals.length === 1 && canonicals[0].attrs.href === url
      && descriptions.length === 1 && headings.length === 1 && descriptions[0].start > headings[0].end) {
      const description = nodeText(descriptions[0], html);
      const proof = description.length <= 12000 && description.match(/(?:^|[.!?]\s+)(Обрезная заготовка без коры\s+[^.!?]{1,250}\.\s+Затем каждая плоскость детали строгается\s+[^.!?]{1,250}[.!?])/iu);
      if (proof) { title += ' обрезная'; primaryDescription = proof[1]; }
    }
  }
  if (!titleMatches(wanted, title)) return null;
  return { title, evidenceAttributes: { thicknessMm: thickness, widthMm: width, lengthMetres: length, variantLabel: label,
    ...(primaryDescription ? { primaryDescription, canonicalUrl: url } : {}) } };
}

function elkaInsulationIdentity(product, label) {
  if (!/^(?:ROCKWOOL|РОКВУЛ)\s+лайт\s+баттс\s+скандик$/iu.test(normalize(product.name))) return null;
  const facts = label.match(/^(\d+)[xх×](\d+)[xх×](\d+)\s*\*\s*(\d+)\s*шт\.?\s*\((\d+(?:[.,]\d+)?)\s*м[²2]\)\s*\((\d+(?:[.,]\d+)?)\s*м[³3]\)$/iu);
  if (!facts || facts.slice(1).some(value => !decimal(value))) return null;
  const [thickness, width, length, count, area, volume] = facts.slice(1);
  if (BigInt(width) * BigInt(length) * BigInt(count) * 10n ** 18n / 1000000n !== decimal(area)
    || BigInt(thickness) * BigInt(width) * BigInt(length) * BigInt(count) * 10n ** 18n / 1000000000n !== decimal(volume)) return null;
  return { title: `${product.name} ${thickness}х${width}х${length} мм упаковка ${count} шт ${area} м²`,
    evidenceAttributes: { sourceTitle: product.name, variantLabel: label, piecesPerPackage: count, areaPerPackageM2: area, volumePerPackageM3: volume } };
}

function elkaHardwareIdentity(product, variant, widthCell, nodes, html, label) {
  if (!/^Опора бруса раскрытая OBR R$/iu.test(normalize(product.name)) || widthCell.children.length) return null;
  const width = nodeText(widthCell, html).match(/^(\d+)\s*мм$/iu)?.[1];
  const height = label.match(/^(\d+)\s*мм$/iu)?.[1];
  if (!width || !height || !decimal(width) || !decimal(height) || normalize(variant.height) !== nodeText(widthCell, html)) return null;
  const sections = nodes.filter(node => node.attrs.id === 'tab2' && node.end);
  if (sections.length !== 1) return null;
  const features = sourceProperties(nodes.filter(node => inside(node, sections[0])), html, 'basic-table');
  if (!features || key(features.get('материал')) !== 'сталь' || key(features.get('покрытие')) !== 'оцинкованная') return null;
  return { title: `${product.name} ${width}х${height} мм стальная оцинкованная`,
    evidenceAttributes: { sourceTitle: product.name, variantLabel: label, sectionLabel: variant.height, material: 'Сталь', coating: 'Оцинкованная' } };
}

function extractElkaOffer({ html, url, entry, unit, title, products, groundText } = {}) {
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { return null; }
  if (parsedUrl.protocol !== 'https:' || !['elka-palka.ru', 'www.elka-palka.ru'].includes(parsedUrl.hostname)
    || parsedUrl.username || parsedUrl.password || parsedUrl.port || parsedUrl.search
    || !/^\/[a-z\d][a-z\d-]*\/?$/iu.test(parsedUrl.pathname)
    || typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > 1024 * 1024 || !unit?.value
    || !Array.isArray(products) || !products.length || typeof groundText !== 'string') return null;
  const bodyText = stripHtml(html);
  const region = /московск(?:ая|ой|ую)\s+област(?:ь|и)/iu.test(bodyText) ? 'Московская область'
    : /(?:^|[^\p{L}])москв(?:а|е|ы|у|ой)(?:$|[^\p{L}])/iu.test(bodyText) ? 'Москва' : null;
  if (!region) return null;
  const wanted = materialMatchTitle(entry);
  const matchingProducts = products.filter((product) => product && schemaValue(product['@type'], 'Product')
    && key(product.name) === key(title));
  if (matchingProducts.length !== 1) return null;
  const product = matchingProducts[0], aggregate = product.offers;
  if (!aggregate || Array.isArray(aggregate) || !schemaValue(aggregate['@type'], 'AggregateOffer')
    || !schemaValue(aggregate.availability, 'InStock') || !schemaValue(aggregate.itemCondition || product.itemCondition, 'NewCondition')
    || (product.itemCondition && !schemaValue(product.itemCondition, 'NewCondition'))
    || aggregate.priceCurrency !== 'RUB') return null;
  const nodes = markupNodes(html);
  if (!nodes) return null;
  const identity = elkaProductIdentity(product, nodes, wanted, parsedUrl.href, true);
  const headings = nodes.filter((node) => node.tag === 'h1' && key(nodeText(node, html)) === key(product.name));
  const tables = nodes.filter((node) => hasClasses(node, 'table-product') && node.end);
  const containers = nodes.filter((node) => node.attrs.id === 'product-variants' && node.end);
  if (headings.length !== 1 || tables.length !== 1 || containers.length !== 1 || !visible(headings[0]) || !visible(tables[0])) return null;
  const heading = headings[0], table = tables[0], container = containers[0];
  if (container.start < heading.end || table.start < container.end) return null;
  const cueNodes = nodes.filter((node) => inside(node, container) && hasClasses(node, 'product-price-gray', 'payment_price'));
  if (cueNodes.length !== 1 || !visible(cueNodes[0])) return null;
  const cue = nodeText(cueNodes[0], html).match(/^([\d\s.,]+)\s+руб\s+\(Цена с НДС\)$/iu);
  const mainForm = closest(cueNodes[0], (node) => node.tag === 'form' && hasClasses(node, 'variants'));
  if (!cue || !money(cue[1]) || !mainForm || key(mainForm.attrs['data-name']) !== key(product.name)) return null;
  const variants = variantLiterals(html.slice(container.start, container.end));
  if (!variants) return null;
  const selected = nodes.filter((node) => node.tag === 'input' && inside(node, mainForm)
    && node.attrs.type === 'radio' && node.attrs.name === 'variant' && Object.hasOwn(node.attrs, 'checked'));
  if (selected.length !== 1 || !visible(selected[0]) || !variants.has(selected[0].attrs.value)) return null;
  const selectedVariant = variants.get(selected[0].attrs.value);
  if (!sameMoney(selectedVariant.payment_price, cue[1]) || normalize(selected[0].attrs['data-name']) !== normalize(selectedVariant.name)) return null;
  const tableBody = table.children.filter((node) => hasClasses(node, 'table', 'u-full-width'));
  if (tableBody.length !== 1) return null;
  const heads = tableBody[0].children.filter((node) => hasClasses(node, 'thead'));
  const bodies = tableBody[0].children.filter((node) => hasClasses(node, 'tbody'));
  if (heads.length !== 1 || bodies.length !== 1 || heads[0].children.length !== 1) return null;
  const header = heads[0].children[0];
  if (!hasClasses(header, 'tr') || !header.children.every((node) => hasClasses(node, 'td') && visible(node))) return null;
  const headerText = header.children.map((node) => key(nodeText(node, html))).join('|');
  const osbLayout = header.children.length === 7
    && headerText === 'вариант товара|||ед.изм.|цена|цена по акции *|кол-во'
    && /(?:^|[^\p{L}])(?:OSB|ОСБ|ОСП)(?=$|[^\p{L}])/iu.test(product.name)
    && /(?:^|[^\p{L}])(?:OSB|ОСБ|ОСП)(?=$|[^\p{L}])/iu.test(wanted);
  const hardwareLayout = header.children.length === 6 && headerText === 'вариант товара||ед.изм.|цена|цена по акции *|кол-во'
    && /^Опора бруса раскрытая OBR R$/iu.test(normalize(product.name));
  if (!osbLayout && !hardwareLayout && (header.children.length !== 5 || headerText !== 'вариант товара|ед.изм.|цена|цена по акции *|кол-во')) return null;
  if (osbLayout) {
    const mainAmounts = nodes.filter(node => node.tag === 'input' && inside(node, mainForm) && node.attrs.name === 'amount');
    if (mainAmounts.length !== 1 || !visible(mainAmounts[0]) || mainAmounts[0].attrs.value !== '1'
      || mainAmounts[0].attrs.min && mainAmounts[0].attrs.min !== '1' || mainAmounts[0].attrs.step && mainAmounts[0].attrs.step !== '1') return null;
  }
  const rows = bodies[0].children;
  if (!rows.length || rows.length > 20 || rows.length !== variants.size || osbLayout && rows.length !== 1) return null;
  const validRows = [], usedIds = new Set();
  for (const row of rows) {
    if (row.tag !== 'form' || !hasClasses(row, 'tr', 'variants') || !visible(row)
      || key(row.attrs['data-name']) !== key(product.name) || row.children.length !== (osbLayout ? 7 : hardwareLayout ? 6 : 5)
      || !row.children.every((node) => hasClasses(node, 'td') && visible(node))) return null;
    const [labelCell, unitCell, priceCell, cashCell, quantityCell] = row.children.slice(osbLayout ? 2 : hardwareLayout ? 1 : 0);
    const inputs = nodes.filter((node) => node.tag === 'input' && inside(node, labelCell)
      && node.attrs.type === 'radio' && node.attrs.name === 'variant');
    if (inputs.length !== 1 || !visible(inputs[0]) || usedIds.has(inputs[0].attrs.value)) return null;
    const id = inputs[0].attrs.value, variant = variants.get(id), sourceUnit = nodeText(unitCell, html), label = nodeText(labelCell, html);
    usedIds.add(id);
    if (!variant || normalize(variant.name) !== label || normalize(inputs[0].attrs['data-name']) !== label
      || priceCell.children.length !== 1) return null;
    if (osbLayout) {
      if (normalizeUnit(sourceUnit) !== 'шт' || unitCell.children.length
        || !elkaOsbRowIdentity(variant, row.children[0], row.children[1], html, product.name, wanted)) return null;
    } else if (hardwareLayout) {
      if (normalizeUnit(sourceUnit) !== 'шт' || !elkaHardwareIdentity(product, variant, row.children[0], nodes, html, label)) return null;
    } else if (!singleUnitLabel(label, sourceUnit)
      && !(normalizeUnit(sourceUnit) === 'уп' && elkaInsulationIdentity(product, label))
      && !(normalizeUnit(sourceUnit) === 'шт' && /^(\d+(?:[.,]\d+)?)\s*(?:м|метр(?:а|ов)?)(?:\s*\(камерной сушки\))?$/iu.test(label))) return null;
    const lengthNamed = !osbLayout && /^(\d+(?:[.,]\d+)?)\s*(?:м|метр(?:а|ов)?)(?:\s*\(камерной сушки\))?$/iu.test(label);
    const featureIdentity = !osbLayout && elkaWoodFeatureIdentity(product, nodes, html, label, wanted, parsedUrl.href);
    const filmArea = /^рулон$/iu.test(normalize(sourceUnit)) && /^(?:Изоспан)\s+[a-zа-я]{1,3}$/iu.test(product.name)
      ? label.match(/^(\d+(?:[.,]\d+)?)\s*(?:кв\.?\s*м\.?|м[²2])$/iu)?.[1] : null;
    const filmTitle = filmArea && `${product.name} рулон ${filmArea} м²`;
    const insulationIdentity = normalizeUnit(sourceUnit) === 'уп' && elkaInsulationIdentity(product, label);
    const hardwareIdentity = hardwareLayout && elkaHardwareIdentity(product, variant, row.children[0], nodes, html, label);
    const rowIdentity = hardwareIdentity || insulationIdentity || (filmTitle ? { title: filmTitle,
      evidenceAttributes: { sourceTitle: product.name, variantLabel: label, areaPerRollM2: filmArea, physicalItemType: 'roll', physicalItemCount: '1' } }
      : osbLayout ? identity : lengthNamed ? featureIdentity : featureIdentity || identity);
    if (!rowIdentity) return null;
    if (lengthNamed || insulationIdentity || hardwareIdentity || filmTitle) {
      const amounts = nodes.filter(node => node.tag === 'input' && inside(node, mainForm) && node.attrs.name === 'amount');
      if (amounts.length !== 1 || !visible(amounts[0]) || amounts[0].attrs.value !== '1'
        || amounts[0].attrs.min && amounts[0].attrs.min !== '1' || amounts[0].attrs.step && amounts[0].attrs.step !== '1') return null;
    }
    const priceNode = priceCell.children[0], price = money(nodeText(priceNode, html));
    if (priceNode.tag !== 'span' || !hasClasses(priceNode, 'product-price-gray') || !visible(priceNode)
      || priceNode.children.length || nodeText(priceCell, html) !== nodeText(priceNode, html) || !price
      || !sameMoney(price, variant.payment_price) || !sameMoney(nodeText(cashCell, html), variant.price)) return null;
    const amounts = nodes.filter((node) => node.tag === 'input' && inside(node, quantityCell) && node.attrs.name === 'amount');
    if (amounts.length !== 1 || !visible(amounts[0]) || amounts[0].attrs.value !== '1' || (amounts[0].attrs.min && amounts[0].attrs.min !== '1')
      || (amounts[0].attrs.step && amounts[0].attrs.step !== '1')) return null;
    validRows.push({ row, sourceUnit, price, id, identity: rowIdentity, filmArea, insulation: Boolean(insulationIdentity), hardware: Boolean(hardwareIdentity) });
  }
  if (!validRows.some((row) => row.id === selected[0].attrs.value)) return null;
  const eligibleRows = validRows.filter(row => !(row.insulation || row.hardware || row.filmArea) || titleMatches(wanted, row.identity.title));
  const wantedRows = eligibleRows.filter((row) => normalizeUnit(row.sourceUnit) === normalizeUnit(unit.value));
  const pieceRows = eligibleRows.filter(row => normalizeUnit(row.sourceUnit) === 'шт');
  const films = eligibleRows.filter(row => row.filmArea);
  const packages = eligibleRows.filter(row => row.insulation);
  const alternatives = packages.length === 1 ? packages : films.length === 1 ? films : normalizeUnit(unit.value) === 'м2' && films.length === eligibleRows.length
    ? [...films].sort((a, b) => decimal(a.price) * decimal(b.filmArea) < decimal(b.price) * decimal(a.filmArea) ? -1 : 1).slice(0, 1)
    : pieceRows.length === 1 ? pieceRows : eligibleRows.filter(row => row.id === selected[0].attrs.value);
  if (!wantedRows.length && !['шт', 'м2', 'м3', 'мп'].includes(normalizeUnit(unit.value))) return null;
  if (wantedRows.length > 1 || !wantedRows.length && alternatives.length !== 1) return null;
  const chosen = wantedRows[0] || alternatives[0], quote = stripHtml(html.slice(heading.start, chosen.row.end));
  if (osbLayout && chosen.id !== selected[0].attrs.value) return null;
  if (quote.length < 8 || quote.length > 2000 || !normalize(groundText).includes(quote)
    || /нет\s+в\s+наличии|не\s+в\s+наличии|out\s+of\s+stock/iu.test(stripHtml(html.slice(heading.start, table.end)))
    || /без\s+ндс|ндс\s+не\s+(?:включ|уч)|уцен[её]н|б\s*\/\s*у|витринный\s+образец|восстановлен/iu.test(quote)) return null;
  return { ...chosen.identity, url: parsedUrl.href, supplier: parsedUrl.hostname.replace(/^www\./u, ''),
    price: chosen.price, currency: 'RUB', unit: wantedRows.length ? unit.value : chosen.sourceUnit, inStock: true, vatIncluded: true, region,
    condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, verified: true };
}

// Read server-rendered JSON literals while preserving number lexemes and
// rejecting duplicate keys. This accepts data, never JavaScript expressions.
function jsonLiteral(source, start, maximumValues = 5000) {
  let index = start, count = 0;
  const space = () => { while (/\s/u.test(source[index] || '') && index < source.length) index++; };
  function read(depth = 0) {
    space();
    if (++count > maximumValues || depth > 15) throw new Error('literal limit');
    if (source[index] === '"') {
      const literal = source.slice(index).match(/^"(?:[^"\\]|\\.)*"/u)?.[0];
      if (!literal) throw new Error('string');
      index += literal.length;
      return JSON.parse(literal);
    }
    if (source[index] === '{' || source[index] === '[') {
      const object = source[index++] === '{', result = object ? Object.create(null) : [], end = object ? '}' : ']';
      space();
      if (source[index] === end) { index++; return result; }
      for (;;) {
        if (object) {
          space();
          if (source[index] !== '"') throw new Error('key');
          const name = read(depth + 1);
          space();
          if (source[index++] !== ':' || Object.hasOwn(result, name)) throw new Error('duplicate key');
          result[name] = read(depth + 1);
        } else result.push(read(depth + 1));
        space();
        if (source[index] === end) { index++; return result; }
        if (source[index++] !== ',') throw new Error('separator');
      }
    }
    const literal = source.slice(index).match(/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)/iu)?.[0];
    if (!literal) throw new Error('value');
    index += literal.length;
    return ['true', 'false', 'null'].includes(literal) ? JSON.parse(literal) : literal;
  }
  try { const value = read(); space(); return { value, end: index }; } catch { return null; }
}
function declaredJson(html, name) {
  const scripts = [...scriptBlocks(html)].map(([, body]) => body).join('\n');
  const declarations = [...scripts.matchAll(new RegExp('\\bvar\\s+' + name + '\\s*=\\s*', 'gu'))];
  if (declarations.length !== 1) return null;
  const parsed = jsonLiteral(scripts, declarations[0].index + declarations[0][0].length);
  return parsed && scripts[parsed.end] === ';' ? parsed.value : null;
}
function gostlesSkuData(html) {
  const scripts = [...scriptBlocks(html)].map(([, body]) => body).join('\n');
  const initializers = [...scripts.matchAll(/\bnew\s+Product\s*\(\s*['"]#cart-form['"]\s*,\s*\{/gu)];
  if (initializers.length !== 1) return null;
  const start = initializers[0].index + initializers[0][0].length;
  const rest = scripts.slice(start), skuMatches = [...rest.matchAll(/\bskus\s*:\s*/gu)];
  if (skuMatches.length !== 1) return null;
  const skus = jsonLiteral(rest, skuMatches[0].index + skuMatches[0][0].length);
  if (!skus) return null;
  const unitPrefix = rest.slice(skus.end).match(/^,\s*unit\s*:\s*/u);
  if (!unitPrefix) return null;
  const unit = jsonLiteral(rest, skus.end + unitPrefix[0].length);
  if (!unit || typeof unit.value !== 'string' || !/^\}\s*\)/u.test(rest.slice(unit.end))) return null;
  return { skus: skus.value, unit: unit.value };
}
function extractGostlesOffer({ html, url, entry, unit, title, products, groundText } = {}) {
  const parsedUrl = new URL(url);
  if (!/^\/product\/[a-z\d][a-z\d-]*\/$/iu.test(parsedUrl.pathname) || parsedUrl.search) return null;
  const nodes = markupNodes(html);
  if (!nodes) return null;
  const roots = nodes.filter((node) => node.attrs.id === 'js-product-page' && node.end);
  const forms = nodes.filter((node) => node.tag === 'form' && node.attrs.id === 'cart-form' && node.end);
  if (roots.length !== 1 || forms.length !== 1 || !inside(forms[0], roots[0]) || !visible(forms[0])) return null;
  const root = roots[0], form = forms[0], actualTitle = normalize(form.attrs['data-name']);
  const isOsb = /(?:^|[^\p{L}])(?:OSB|ОСБ|ОСП)(?:[-\s]?[234])?(?:$|[^\p{L}])/iu.test(actualTitle);
  const abGrade = value => normalize(value).toUpperCase().replaceAll('А', 'A').replace(/[БВ]/gu, 'B') === 'AB';
  const isAbProfile = /^Имитация\s+бруса(?=\s|$)/iu.test(actualTitle)
    && abGrade(actualTitle.match(/сорт\s+([a-zа-я]+)/iu)?.[1]);
  const headings = nodes.filter((node) => node.tag === 'h1' && inside(node, root));
  if (headings.length !== 1 || !visible(headings[0]) || key(nodeText(headings[0], html)) !== key(actualTitle)
    || key(title) !== key(actualTitle)) return null;
  const scope = closest(form, (node) => hasClasses(node, 'product__grid-action'));
  if (!scope?.end) return null;
  const plugins = nodes.filter((node) => node.attrs.id === 'complex-plugin-table' && inside(node, scope));
  if (plugins.length !== 1 || !visible(plugins[0])) return null;
  const plugin = plugins[0], cues = nodes.filter((node) => hasClasses(node, 'product-price-title') && inside(node, plugin));
  if (cues.length !== 1 || !visible(cues[0])) return null;
  const cue = nodeText(cues[0], html).match(/^Цена с НДС\s+([\d\s.,]+)\s*₽$/iu), price = cue && money(cue[1]);
  if (!price) return null;
  const oneInput = (name) => nodes.filter((node) => node.tag === 'input' && node.attrs.name === name && inside(node, form));
  const skuInputs = oneInput('sku_id'), productInputs = oneInput('product_id'), quantityInputs = oneInput('quantity');
  if (skuInputs.length !== 1 || productInputs.length !== 1 || quantityInputs.length !== 1
    || [...skuInputs, ...productInputs, ...quantityInputs].some((node) => !visible(node))) return null;
  const skuId = skuInputs[0].attrs.value, productId = productInputs[0].attrs.value, quantity = quantityInputs[0].attrs;
  if (!/^\d+$/u.test(skuId || '') || !/^\d+$/u.test(productId || '') || quantity.value !== '1' || quantity.min !== '1' || quantity.step !== '1') return null;
  const literals = gostlesSkuData(html), prices = declaredJson(html.slice(plugin.start, plugin.end), 'complexPrices');
  const currency = declaredJson(html.slice(plugin.start, plugin.end), 'currencyInfo');
  if (!literals || !prices || !currency || currency.code !== 'RUB' || !literals.skus || Object.keys(literals.skus).length !== 1
    || !prices[skuId] || Object.keys(prices).length !== 1 || Object.keys(prices[skuId]).join() !== '1') return null;
  const sku = literals.skus[skuId], vat = prices[skuId]['1'];
  if (!sku || sku.id !== skuId || sku.product_id !== productId || sku.available !== '1' || sku.status !== '1'
    || sku.currency !== 'RUB' || (sku.count !== null && (!money(sku.count) || decimal(money(sku.count)) < decimal('1')))
    || !sameMoney(sku.order_count_min, '1') || !sameMoney(sku.order_count_step, '1')
    || !['шт', 'м2', 'м3', 'мп'].includes(normalizeUnit(unit.value))
    || (isOsb ? !/^лист$/iu.test(normalize(literals.unit))
      : normalizeUnit(literals.unit) !== 'м3' && !(normalizeUnit(literals.unit) === 'шт' && isTimberProduct(actualTitle))
        && !(isAbProfile && normalizeUnit(literals.unit) === 'м2'))
    || !sameMoney(vat.value, price) || !/^([\d\s.,]+)\s+руб\.$/iu.test(vat.value_format || '')
    || !sameMoney(vat.value_format.replace(/\s+руб\.$/iu, ''), price)) return null;
  const priceBlocks = nodes.filter((node) => hasClasses(node, 'product__price') && inside(node, form));
  if (priceBlocks.length !== 1) return null;
  const units = nodes.filter((node) => hasClasses(node, 'unit') && inside(node, priceBlocks[0]) && visible(node)
    && !closest(node, parent => ['s', 'del'].includes(parent.tag) || hasClasses(parent, 'compare-at-price')));
  if (units.length !== 1 || normalizeUnit(nodeText(units[0], html)) !== normalizeUnit(literals.unit)) return null;
  const stocks = nodes.filter((node) => hasClasses(node, 'sku-' + skuId + '-stock') && inside(node, form));
  if (stocks.length !== 1 || !visible(stocks[0]) || !/^В наличии$/iu.test(nodeText(stocks[0], html))) return null;
  const featureSections = nodes.filter((node) => hasClasses(node, 'product__top-features') && inside(node, root));
  if (featureSections.length !== 1) return null;
  const features = new Map();
  for (const row of nodes.filter((node) => node.tag === 'tr' && inside(node, featureSections[0]))) {
    if (row.children.length !== 2 || row.children.some((node) => node.tag !== 'td')) return null;
    const name = key(nodeText(row.children[0], html));
    if (features.has(name)) return null;
    features.set(name, nodeText(row.children[1], html));
  }
  // Grade is published twice for this same SKU. The identity suffix states that
  // proven fact; the evidence quote retains the supplier's original wording.
  if (!isOsb && (isAbProfile ? !abGrade(features.get('сорт')) || !abGrade(sku.features?.f_sort)
    : key(features.get('сорт')) !== 'первый' || key(sku.features?.f_sort) !== 'первый')) return null;
  const dimensions = actualTitle.match(/(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)\s*мм/iu);
  if (!dimensions) return null;
  const titleDimensions = dimensions.slice(1).map(value => value.replace(',', '.'));
  const physicalDimensions = isOsb ? [...titleDimensions].sort((a,b) => Number(a) - Number(b)) : titleDimensions;
  for (const [index, [label, field]] of [['высота', 'vysota'], ['ширина', 'shirina'], ['длина', 'length']].entries()) {
    const dimension = features.get(label)?.match(/^(\d+(?:[.,]\d+)?)\s+мм$/iu)?.[1];
    if (!dimension || key(features.get(label)) !== key(sku.features?.[field]) || !sameMoney(dimension, physicalDimensions[index])) return null;
  }
  const identity = actualTitle + (isOsb || isAbProfile ? '' : ' 1 сорт');
  const statedGrades = [...actualTitle.matchAll(/(\d+(?:[.,]\d+)?)\s*сорт|сорт\s*(\d+(?:[.,]\d+)?)/giu)].map((match) => match[1] || match[2]);
  if (!titleMatches(materialMatchTitle(entry), identity) || statedGrades.some((grade) => grade !== '1')
    || /(?:второй|третий|четв[её]ртый)\s+сорт|сорт\s+(?:второй|третий|четв[её]ртый)|уцен[её]н|б\s*\/\s*у|витринный\s+образец|восстановлен/iu.test(actualTitle)) return null;
  const matchingProducts = products.filter((product) => product && schemaValue(product['@type'], 'Product') && key(product.name) === key(actualTitle));
  if (matchingProducts.some((product) => product.itemCondition && !schemaValue(product.itemCondition, 'NewCondition'))) return null;
  const matchingOffers = matchingProducts.flatMap((product) => [product.offers || []].flat().filter((offer) => offer && schemaValue(offer['@type'], 'Offer')
    && offer.url === parsedUrl.href && offer.priceCurrency === 'RUB'));
  if (!matchingOffers.length || !matchingOffers.some((offer) => schemaValue(offer.availability, 'InStock') && schemaValue(offer.itemCondition, 'NewCondition'))
    || matchingOffers.some((offer) => offer.availability && !schemaValue(offer.availability, 'InStock')
      || offer.itemCondition && !schemaValue(offer.itemCondition, 'NewCondition'))) return null;
  const body = stripHtml(html), region = /московск(?:ая|ой|ую)\s+област(?:ь|и)/iu.test(body) ? 'Московская область'
    : /(?:^|[^\p{L}])москв(?:а|е|ы|у|ой)(?:$|[^\p{L}])/iu.test(body) ? 'Москва' : null;
  const quote = stripHtml(html.slice(headings[0].start, cues[0].end));
  if (!region || quote.length > 2000 || !normalize(groundText).includes(quote)
    || /нет\s+в\s+наличии|не\s+в\s+наличии/iu.test(nodeText(root, html))) return null;
  return { title: identity, url: parsedUrl.href, supplier: parsedUrl.hostname.replace(/^www\./u, ''), price, currency: 'RUB',
    unit: normalizeUnit(literals.unit) === normalizeUnit(unit.value) ? unit.value : literals.unit,
    inStock: true, vatIncluded: true, region, condition: 'new', priceKind: 'exact', evidenceQuote: quote, match: true, verified: true };
}

function primaryPolicyProduct(page, nodes) {
  if (page.supplierPolicy !== undefined && !validSupplierPolicy(page.url, page.supplierPolicy)) return null;
  const headings = nodes.filter(node => node.tag === 'h1' && key(nodeText(node, page.html)) === key(page.title) && visible(node));
  const products = page.products.filter(product => product && schemaValue(product['@type'], 'Product') && key(product.name) === key(page.title));
  if (headings.length !== 1 || products.length !== 1) return null;
  const product = products[0], offer = product.offers;
  const specifications = [product.priceSpecification || [], offer?.priceSpecification || []].flat();
  const vatFlags = [product.valueAddedTaxIncluded, offer?.valueAddedTaxIncluded,
    ...specifications.map(specification => specification?.valueAddedTaxIncluded)];
  if (!offer || Array.isArray(offer) || !schemaValue(offer['@type'], 'Offer') || offer.url !== page.url
    || offer.priceCurrency !== 'RUB' || !money(offer.price) || !schemaValue(offer.availability, 'InStock')
    || vatFlags.includes(false)
    || specifications.some(specification => specification && ['minPrice', 'maxPrice', 'eligibleQuantity', 'minimumOrderQuantity', 'validForMemberTier', 'couponCode'].some(field => specification[field] !== undefined))
    || offer.priceSpecification?.minPrice || offer.eligibleQuantity || offer.minimumOrderQuantity || offer.validForMemberTier || offer.couponCode
    || offer.itemCondition && !schemaValue(offer.itemCondition, 'NewCondition')
    || product.itemCondition && !schemaValue(product.itemCondition, 'NewCondition')) return null;
  return { product, offer, heading: headings[0], vatIncluded: vatFlags.includes(true) || validSupplierPolicy(page.url, page.supplierPolicy) ? true : null };
}
function sourceProperties(nodes, html, className) {
  const tables = nodes.filter(node => node.tag === 'table' && hasClasses(node, className) && node.end);
  if (tables.length !== 1) return null;
  const properties = new Map();
  for (const row of nodes.filter(node => node.tag === 'tr' && inside(node, tables[0]))) {
    if (row.children.length !== 2 || row.children[0].tag !== 'th' || row.children[1].tag !== 'td') return null;
    const name = key(nodeText(row.children[0], html)), value = nodeText(row.children[1], html);
    if (properties.has(name)) return null;
    properties.set(name, value);
  }
  return properties;
}
function extractEmwoodyOffer(page) {
  if (!/^\/shop\/(?:[a-z\d-]+\/){1,6}$/u.test(new URL(page.url).pathname)) return null;
  const nodes = markupNodes(page.html);
  if (!nodes) return null;
  const primary = primaryPolicyProduct(page, nodes);
  if (!primary || !schemaValue(primary.offer.itemCondition || primary.product.itemCondition, 'NewCondition')) return null;
  const { product, offer, heading } = primary;
  const forms = nodes.filter(node => node.tag === 'form' && hasClasses(node, 'cart') && node.attrs.action === page.url && node.end && visible(node));
  if (forms.length !== 1 || forms[0].start < heading.end) return null;
  const form = forms[0], quantities = nodes.filter(node => node.tag === 'input' && node.attrs.name === 'quantity' && inside(node, form));
  const purchase = nodes.filter(node => node.tag === 'button' && hasClasses(node, 'single_add_to_cart_button') && inside(node, form));
  if (quantities.length !== 1 || !visible(quantities[0]) || quantities[0].attrs.value !== '1' || quantities[0].attrs.min !== '1' || quantities[0].attrs.step !== '1') return null;
  if (purchase.length !== 1 || !visible(purchase[0]) || purchase[0].attrs.name !== 'add-to-cart' || !/^\d+$/u.test(purchase[0].attrs.value || '')) return null;
  const stocks = nodes.filter(node => hasClasses(node, 'stock') && node.start >= heading.end && node.end <= form.start);
  const prices = nodes.filter(node => node.tag === 'p' && hasClasses(node, 'price') && node.start >= heading.end && node.end <= form.start);
  if (stocks.length !== 1 || !hasClasses(stocks[0], 'in-stock') || !visible(stocks[0]) || !/^В наличии$/iu.test(nodeText(stocks[0], page.html))
    || prices.length !== 1 || !visible(prices[0])) return null;
  const sale = prices[0].children.filter(node => node.tag === 'ins');
  if (sale.length > 1 || sale.length && (Object.hasOwn(sale[0].attrs, 'hidden') || /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(sale[0].attrs.style || ''))) return null;
  const priceText = nodeText(sale[0] || prices[0], page.html), amount = priceText.match(/^([\d\s.,]+)\s*₽$/u)?.[1];
  if (!sameMoney(amount, offer.price)) return null;
  const properties = sourceProperties(nodes, page.html, 'woocommerce-product-attributes');
  if (!properties) return null;
  const roll = properties.get('площадь рулона, м2'), pack = properties.get('количество в упаковке, шт');
  let title = normalize(product.name), unit, rollFacts;
  if (roll && money(roll) && /изоспан|мембран|пл[её]нк/iu.test(title)) {
    const areas = [...title.matchAll(/(?:^|[^\d.,])(\d+(?:[.,]\d+)?)\s*м[²2](?=$|[^\p{L}\d])/giu)];
    if (areas.length > 1 || areas.some(match => !sameMoney(match[1], roll))) return null;
    title += `${areas.length ? '' : ` ${roll} м²`} рулон`; unit = 'рулон';
    if (/изоспан\s+[aа][mм](?=\s|\d|$)/iu.test(product.name)) {
      const density = properties.get('поверхностная плот, г/м2'), width = properties.get('ширина полотна, мм'), length = properties.get('длина, м');
      if (![density, width, length].every(value => typeof value === 'string' && money(value))
        || decimal(length) * decimal(width) !== decimal(roll) * 1000n * 10n ** 18n) return null;
      const millimetres = decimal(width), wholeMetres = millimetres / (1000n * 10n ** 18n);
      const tail = String(millimetres % (1000n * 10n ** 18n)).padStart(21, '0').replace(/0+$/u, '');
      const widthMetres = String(wholeMetres) + (tail ? '.' + tail : '');
      title += ` ${money(density)} г/м² ${money(length)}х${widthMetres} м`;
      rollFacts = { surfaceDensityGPerM2: money(density), rollWidthMm: money(width), rollWidthMetres: widthMetres,
        rollLengthMetres: money(length), physicalItemType: 'roll', physicalItemCount: '1' };
    }
  } else if (pack && /^[1-9]\d{0,8}$/u.test(pack)) {
    if (/\d+\s*(?:шт|плит)/iu.test(title)) return null;
    title += ` упаковка ${pack} шт`; unit = 'упак';
  } else return null; // A cart quantity of one does not prove a physical unit.
  if (!titleMatches(materialMatchTitle(page.entry), title)) return null;
  const region = /доставка по москве и мо|доставка по москве и московской области|складе в мо/iu.test(stripHtml(page.html));
  const quote = nodeText(prices[0], page.html);
  if (!region || !normalize(page.groundText).includes(quote)) return null;
  return { title, price: money(offer.price), unit, url: page.url, supplier: 'emwoody.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: primary.vatIncluded, taxStatus: primary.vatIncluded === true ? 'included' : 'not-stated', retailPrice: true, condition: 'new', priceKind: 'exact', verified: true, region: 'Московская область', evidenceQuote: quote,
    evidenceAttributes: { sourceTitle: product.name, supplierPolicy: page.supplierPolicy,
      ...(roll ? { areaPerRollM2: roll, physicalItemType: 'roll', physicalItemCount: '1', ...rollFacts } : { piecesPerPackage: pack }) } };
}
function extractRvulOffer(page) {
  if (!/^\/lajt-batts-skandik-[\d-]+\/$/u.test(new URL(page.url).pathname)) return null;
  const nodes = markupNodes(page.html);
  if (!nodes) return null;
  const primary = primaryPolicyProduct(page, nodes);
  if (!primary || key(primary.product.brand?.name) !== 'роквул') return null;
  const { product, offer } = primary;
  const orders = nodes.filter(node => hasClasses(node, 'product-order') && node.end);
  const descriptions = nodes.filter(node => node.attrs.id === 'description' && node.end);
  if (orders.length !== 1 || descriptions.length !== 1) return null;
  const within = predicate => nodes.filter(node => inside(node, orders[0]) && predicate(node));
  const prices = within(node => hasClasses(node, 'product-order__price'));
  const stocks = within(node => hasClasses(node, 'product-order__availability'));
  const buttons = within(node => node.tag === 'button' && hasClasses(node, 'js-add-to-cart'));
  if (prices.length !== 1 || !visible(prices[0]) || !sameMoney(nodeText(prices[0], page.html).replace(/\s*₽$/u, ''), offer.price)
    || stocks.length !== 1 || stocks[0].attrs['data-amount-color'] !== 'green' || !/^(?:много|в наличии)$/iu.test(nodeText(stocks[0], page.html))
    || buttons.length !== 1 || !visible(buttons[0]) || key(buttons[0].attrs['data-product-name']) !== key(product.name)
    || !sameMoney(buttons[0].attrs['data-product-price'], offer.price)) return null;
  const dimensions = normalize(product.name).match(/(\d+)\s*[xх×]\s*(\d+)\s*[xх×]\s*(\d+)/iu);
  const description = nodeText(descriptions[0], page.html);
  const content = description.match(/В упаковке (\d+) плит общей площадью ([\d.,]+) м²/iu);
  const areaNodes = within(node => node.attrs['data-code'] === 'RW_NUMBER_COUNT_S_IN_B');
  if (!dimensions || !content || areaNodes.length !== 1 || !sameMoney(content[2], areaNodes[0].attrs['data-one-piece-val'])) return null;
  const region = JSON.stringify(offer.shippingDetails?.shippingDestination || '').includes('Московская область')
    && /Московская область/iu.test(nodeText(orders[0], page.html));
  let title = normalize(product.name).replace(/\s+Р-ВУЛ$/iu, ' РОКВУЛ');
  title = title.replace(dimensions[0], dimensions[0] + ' мм') + ` упаковка ${content[1]} шт ${content[2]} м²`;
  const quote = nodeText(prices[0], page.html);
  if (!region || !titleMatches(materialMatchTitle(page.entry), title) || !normalize(page.groundText).includes(quote)) return null;
  return { title, price: money(offer.price), unit: 'упак', url: page.url, supplier: 'shop.rvul.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: primary.vatIncluded, taxStatus: primary.vatIncluded === true ? 'included' : 'not-stated', retailPrice: true, condition: 'new', priceKind: 'exact', verified: true, region: 'Московская область', evidenceQuote: quote,
    evidenceAttributes: { sourceTitle: product.name, sourceBrand: product.brand.name, supplierPolicy: page.supplierPolicy,
      packageQuote: content[0], piecesPerPackage: content[1], areaPerPackageM2: content[2], conditionBasis: 'official-manufacturer-primary-catalog' } };
}

function gnatureLiteralProducts(html) {
  const found = [];
  for (const [, body] of scriptBlocks(html)) {
    const prefix = body.match(/^\s*self\.__next_f\.push\(/u);
    if (!prefix) continue;
    const args = jsonLiteral(body, prefix[0].length);
    if (!args || !/^\)\s*;?\s*$/u.test(body.slice(args.end)) || !Array.isArray(args.value) || typeof args.value[1] !== 'string') continue;
    const payload = args.value[1];
    for (const match of payload.matchAll(/"product"\s*:\s*/gu)) {
      // The official catalog includes a large color palette beside its prices.
      // Keep the one-megabyte source/depth limits and a finite larger token cap.
      const start = match.index + match[0].length, parsed = jsonLiteral(payload, start, 20000);
      if (parsed && parsed.value && !Array.isArray(parsed.value) && parsed.value.priced_variants) found.push({ data: parsed.value, raw: payload.slice(start, parsed.end) });
    }
  }
  return found;
}
function extractGnatureOffer(page) {
  const parsedUrl = new URL(page.url);
  if (!/^\/catalog\/[a-z\d-]+-(?:245|280)$/u.test(parsedUrl.pathname)) return null;
  const nodes = markupNodes(page.html);
  if (!nodes) return null;
  const primary = primaryPolicyProduct(page, nodes);
  if (!primary || key(primary.product.brand?.name) !== 'gnature') return null;
  const { product, offer } = primary;
  const columns = nodes.filter(node => hasClasses(node, 'pd-buy-col') && node.end && visible(node));
  if (columns.length !== 1) return null;
  const column = columns[0], body = nodeText(column, page.html);
  const purchase = nodes.filter(node => node.tag === 'button' && inside(node, column) && /В корзину/iu.test(nodeText(node, page.html)));
  const base = body.match(/База\s+([\d\s.,]+)\s*₽\s+за\s+([\d.,]+)\s+л/iu);
  const selector = nodes.filter(node => hasClasses(node, 'pd-vol-pills') && inside(node, column));
  if (!base || !sameMoney(base[1], offer.price) || selector.length !== 1 || purchase.length !== 1 || !visible(purchase[0])
    || /без\s+НДС|НДС\s+не\s+(?:включ|уч)/iu.test(body)) return null;
  const volumes = nodes.filter(node => node.tag === 'button' && inside(node, selector[0]) && visible(node));
  const selected = volumes.filter(node => node.attrs['aria-pressed'] === 'true');
  if (selected.length !== 1 || !sameMoney(nodeText(selected[0], page.html).replace(/\s*л$/iu, ''), base[2])) return null;
  const source = gnatureLiteralProducts(page.html).filter(item => item.data.status === 'active' && key(item.data.name) === key(product.name)
    && parsedUrl.pathname === '/catalog/' + item.data.slug && /^(?:245|280)$/u.test(item.data.sku));
  if (source.length !== 1) return null;
  const { data, raw } = source[0];
  if (!product.name.startsWith(data.sku + ' ') || !Array.isArray(data.prices) || !Array.isArray(data.priced_variants) || data.priced_variants.length > 100) return null;
  const variants = [], seen = new Set();
  for (const match of raw.matchAll(/\{[^{}]{0,1500}"variantSku"[^{}]{0,1500}\}/gu)) {
    const parsed = jsonLiteral(raw, match.index), variant = parsed?.value;
    if (!variant || variant.tintCategory !== null || variant.surcharge !== '0' || variant.priceSource !== 'live') continue;
    if (typeof variant.variantSku !== 'string' || !variant.variantSku.startsWith(data.sku + '-') || seen.has(variant.variantSku)
      || !/^variant_[a-z\d]+$/iu.test(variant.medusaVariantId || '') || !money(variant.price) || !sameMoney(variant.price, variant.base_price)
      || !money(variant.volume) || normalize(variant.label) !== variant.volume + ' л / Без колеровки') return null;
    const sameVolume = data.prices.filter(price => sameMoney(price.volume, variant.volume));
    if (sameVolume.length !== 1 || !sameMoney(sameVolume[0].base_price, variant.price)
      || !volumes.some(node => sameMoney(nodeText(node, page.html).replace(/\s*л$/iu, ''), variant.volume))) return null;
    const quote = JSON.stringify(raw.slice(match.index, parsed.end)).slice(1, -1);
    if (!page.html.includes(quote)) return null;
    seen.add(variant.variantSku); variants.push({ ...variant, quote });
  }
  if (!variants.length || !variants.some(variant => sameMoney(variant.volume, base[2]) && sameMoney(variant.price, offer.price))) return null;
  variants.sort((a, b) => decimal(a.price) * decimal(b.volume) < decimal(b.price) * decimal(a.volume) ? -1 : 1);
  const chosen = variants[0], title = `Gnature ${product.name} ${chosen.volume} л`;
  if (!titleMatches(materialMatchTitle(page.entry), title) || !/Доставка заказов с сайта действует по Москве и МО\./u.test(stripHtml(page.html))) return null;
  return { title, price: money(chosen.price), unit: 'шт', url: page.url, supplier: 'gnature.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: primary.vatIncluded, taxStatus: primary.vatIncluded === true ? 'included' : 'not-stated', retailPrice: true, condition: 'new', priceKind: 'exact', verified: true,
    region: 'Московская область', evidenceQuote: chosen.quote, evidenceAttributes: { sourceTitle: product.name, variantSku: chosen.variantSku,
      volumeLitres: chosen.volume, priceSource: chosen.priceSource, conditionBasis: 'official-manufacturer-primary-catalog' } };
}

function extractKraskiOffer(page) {
  if (!/gnature-(?:245|280)-/u.test(new URL(page.url).pathname)) return null;
  const nodes = markupNodes(page.html);
  if (!nodes) return null;
  const schemas = nodes.filter(node => node.attrs.itemtype === 'https://schema.org/Product' && node.end);
  const headings = nodes.filter(node => node.tag === 'h1' && key(nodeText(node, page.html)) === key(page.title) && visible(node));
  if (schemas.length !== 1 || headings.length !== 1) return null;
  const schema = schemas[0], facts = name => nodes.filter(node => inside(node, schema) && node.attrs.itemprop === name);
  const one = (name, attr = 'content') => { const matches = facts(name); return matches.length === 1 ? matches[0].attrs[attr] ?? nodeText(matches[0], page.html) : null; };
  const names = facts('name').filter(node => node.tag === 'summary');
  const brands = facts('brand');
  const series = page.title.match(/\bGnature\s+(245|280)\b/iu)?.[1];
  if (names.length !== 1 || key(nodeText(names[0], page.html)) !== key(page.title) || brands.length !== 1
    || key(nodeText(brands[0], page.html)) !== 'gnature' || !series || !(one('sku') || '').startsWith(series + '_')) return null;
  const price = one('price'), stock = one('availability'), currency = one('priceCurrency');
  if (facts('valueAddedTaxIncluded').some(node => /^(?:false|0)$/iu.test(node.attrs.content || nodeText(node, page.html)))) return null;
  const urls = facts('url').filter(node => !inside(node, brands[0]));
  if (!money(price) || currency !== 'RUB' || !schemaValue(stock, 'InStock') || urls.length !== 2 || urls.some(node => node.attrs.href !== page.url)) return null;
  const roots = nodes.filter(node => node.attrs.id === 'product' && hasClasses(node, 'sku__desc') && node.end);
  if (roots.length !== 1) return null;
  const within = predicate => nodes.filter(node => inside(node, roots[0]) && predicate(node));
  const prices = within(node => hasClasses(node, 'autocalc-product-price'));
  const stocks = within(node => hasClasses(node, 'sku__availability', 'sku__availability--true'));
  const buys = within(node => node.tag === 'button' && node.attrs.id === 'button-cart');
  if (prices.length !== 1 || !visible(prices[0]) || !sameMoney(prices[0].attrs['data-value'], price)
    || !sameMoney(nodeText(prices[0], page.html).replace(/\s*руб$/iu, ''), price)
    || stocks.length !== 1 || !/^На складе$/iu.test(nodeText(stocks[0], page.html)) || !visible(stocks[0])
    || buys.length !== 1 || !visible(buys[0]) || !/^Купить$/iu.test(nodeText(buys[0], page.html))) return null;
  const volume = page.title.match(/(?:^|[^\d.,])(\d+(?:[.,]\d+)?)\s+л$/iu)?.[1];
  const quantity = within(node => node.tag === 'input' && /^prod_id_quantity\[\d+\]$/u.test(node.attrs.name || ''));
  const title = normalize(page.title);
  if (!volume || quantity.length !== 1 || quantity[0].attrs.value !== '1' || !visible(quantity[0])
    || !titleMatches(materialMatchTitle(page.entry), title) || !/г\.\s*Москва,/u.test(stripHtml(page.html))
    || /без\s+НДС|НДС\s+не\s+(?:включ|уч)/iu.test(nodeText(roots[0], page.html))) return null;
  return { title, price: money(price), unit: 'шт', url: page.url, supplier: 'kraskivtsvet.ru', currency: 'RUB', match: true,
    inStock: true, vatIncluded: null, taxStatus: 'not-stated', retailPrice: true, condition: 'new', priceKind: 'exact', verified: true,
    region: 'Москва', evidenceQuote: nodeText(prices[0], page.html), evidenceAttributes: { sourceTitle: page.title, sourceSku: one('sku'), volumeLitres: volume } };
}

function extractSupplierOffer(page = {}) {
  let url;
  try { url = new URL(page.url); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || typeof page.html !== 'string'
    || Buffer.byteLength(page.html, 'utf8') > 1024 * 1024 || !page.unit?.value || !Array.isArray(page.products)
    || typeof page.groundText !== 'string') return null;
  if (['elka-palka.ru', 'www.elka-palka.ru'].includes(url.hostname)) return extractElkaOffer(page);
  if (['gostles.ru', 'www.gostles.ru'].includes(url.hostname)) return extractGostlesOffer(page);
  if (url.hostname === 'emwoody.ru') return extractEmwoodyOffer(page);
  if (url.hostname === 'shop.rvul.ru') return extractRvulOffer(page);
  if (url.hostname === 'gnature.ru') return extractGnatureOffer(page);
  if (url.hostname === 'kraskivtsvet.ru') return extractKraskiOffer(page);
  if (['www.tovar-stroy.ru', 'tovar-stroy.ru'].includes(url.hostname)) return extractSenezhOffer(page,
    { markupNodes, nodeText, visible, inside, closest, normalize, key, money });
  if (['mosfanera.ru', 'timberia.ru'].includes(url.hostname)) return extractPublicRetailOffer(page,
    { markupNodes, nodeText, visible, inside, closest, normalize, key, money, stripHtml });
  if (['vashsnabstroy.ru', 'www.vashsnabstroy.ru'].includes(url.hostname)) return extractNagelOffer(page,
    { markupNodes, nodeText, visible, inside, closest, normalize, key, money });
  if (url.hostname === 'stalkrepej.ru') return extractMeshOffer(page,
    { markupNodes, nodeText, visible, inside, closest, normalize, key, money, stripHtml, jsonLiteral });
  return null;
}

module.exports = { extractSupplierOffer, createSupplierPolicyCache };
