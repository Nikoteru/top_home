const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const JSZip = require('jszip');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;
const REPO = path.resolve(__dirname, '../..');
const PUBLIC = path.join(REPO, 'public');
const MIME_TYPES = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const STORAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:pdf|doc|docx)$/u;
const OLE_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');

class ContractFileValidationError extends Error {
  constructor(message) { super(message); this.name = 'ContractFileValidationError'; this.code = 'CONTRACT_FILE_INVALID'; this.status = 422; }
}
const invalid = (message) => { throw new ContractFileValidationError(message); };
function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}
function canonicalDestination(directory) {
  let existing = directory;
  const suffix = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) invalid('Не удалось определить приватную папку договоров.');
    suffix.unshift(path.basename(existing)); existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...suffix);
}
function privateDirectory(directory) {
  const canonical = canonicalDestination(directory);
  const publicReal = canonicalDestination(PUBLIC);
  const uploadsReal = canonicalDestination(path.join(PUBLIC, 'uploads'));
  if (inside(PUBLIC, directory) || inside(publicReal, canonical) || inside(uploadsReal, canonical)) invalid('Договоры нельзя хранить в публичной папке сайта.');
  return canonical;
}
function originalFilename(value) {
  if (typeof value !== 'string' || value.length > 2000) invalid('Не указано имя файла договора.');
  if ([...value].every((character) => character.charCodeAt(0) <= 255)) {
    const decoded = Buffer.from(value, 'latin1').toString('utf8');
    if (!decoded.includes('\ufffd')) value = decoded;
  }
  const basename = path.win32.basename(path.posix.basename(value)).normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[<>:"|?*]/gu, '_').trim().replace(/[. ]+$/u, '');
  const extension = path.extname(basename).toLowerCase();
  if (!Object.hasOwn(MIME_TYPES, extension)) invalid('Допустимы только договоры PDF, DOC и DOCX.');
  const stem = basename.slice(0, -extension.length).trim();
  if (!stem || /\.(?:exe|com|bat|cmd|scr|ps1|js|vbs|msi|dll)$/iu.test(stem)) invalid('Недопустимое имя файла договора.');
  return { extension, originalName: [...stem].slice(0, 170 - extension.length).join('') + extension };
}
function validatePdf(buffer) {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)(?:\s|$)/u.test(buffer.subarray(0, 16).toString('latin1'))
    || !buffer.subarray(-2048).includes(Buffer.from('%%EOF'))) invalid('Файл не является корректным PDF-документом.');
  if (/\/(?:JavaScript|JS|Launch|EmbeddedFile|RichMedia)\b/u.test(buffer.toString('latin1'))) invalid('PDF содержит активный код или вложенные файлы.');
}
function validateDoc(buffer) {
  if (buffer.length < 512 || !buffer.subarray(0, 8).equals(OLE_MAGIC)
    || buffer.readUInt16LE(28) !== 0xfffe || ![9, 12].includes(buffer.readUInt16LE(30))
    || buffer.readUInt16LE(32) !== 6) invalid('Файл не является корректным DOC-документом.');
  const sectorSize = 2 ** buffer.readUInt16LE(30);
  if (buffer.length % sectorSize) invalid('Повреждена структура DOC-документа.');
  const sectors = Math.floor(buffer.length / sectorSize) - 1;
  const sector = (id) => {
    if (!Number.isInteger(id) || id < 0 || id >= sectors) invalid('Повреждена структура DOC-документа.');
    return buffer.subarray((id + 1) * sectorSize, (id + 2) * sectorSize);
  };
  const fatCount = buffer.readUInt32LE(44);
  if (!fatCount || fatCount > sectors) invalid('Повреждена структура DOC-документа.');
  const fatIds = [];
  for (let offset = 76; offset < 512; offset += 4) {
    const id = buffer.readUInt32LE(offset); if (id !== 0xffffffff) fatIds.push(id);
  }
  let difat = buffer.readUInt32LE(68);
  const difatCount = buffer.readUInt32LE(72);
  if (difatCount > sectors) invalid('Повреждена структура DOC-документа.');
  const difatSeen = new Set();
  for (let index = 0; index < difatCount; index++) {
    if (difatSeen.has(difat)) invalid('Повреждена структура DOC-документа.');
    difatSeen.add(difat);
    const block = sector(difat);
    for (let offset = 0; offset < sectorSize - 4; offset += 4) {
      const id = block.readUInt32LE(offset); if (id !== 0xffffffff) fatIds.push(id);
    }
    difat = block.readUInt32LE(sectorSize - 4);
  }
  if (fatIds.length !== fatCount || new Set(fatIds).size !== fatCount) invalid('Повреждена структура DOC-документа.');
  const fat = Buffer.concat(fatIds.map(sector));
  const directory = [];
  const seen = new Set();
  let next = buffer.readUInt32LE(48);
  while (next !== 0xfffffffe) {
    if (seen.has(next) || seen.size >= sectors || next * 4 + 4 > fat.length) invalid('Повреждена структура DOC-документа.');
    seen.add(next); directory.push(sector(next)); next = fat.readUInt32LE(next * 4);
  }
  let wordDocument; let rootEntry;
  for (const block of directory) for (let offset = 0; offset < block.length; offset += 128) {
    const type = block[offset + 66]; if (!type) continue;
    const length = block.readUInt16LE(offset + 64);
    if (![1, 2, 5].includes(type) || length < 2 || length > 64 || length % 2 || block.readUInt16LE(offset + length - 2)) invalid('Повреждён каталог DOC-документа.');
    const name = block.subarray(offset, offset + length - 2).toString('utf16le');
    if (/vba|macros?|^project(?:wm)?$|^_vba_project|^objectpool$|^\u0001ole10native$|\.(?:exe|dll|com|scr|bat|cmd|js|vbs|ps1)$/iu.test(name)) invalid('DOC содержит макросы или вложенные исполняемые объекты.');
    const item = { start: block.readUInt32LE(offset + 116), size: block.readBigUInt64LE(offset + 120) };
    if (name === 'WordDocument' && type === 2) { if (wordDocument) invalid('Повторяющийся поток Word в DOC.'); wordDocument = item; }
    if (type === 5) rootEntry = item;
  }
  if (!wordDocument) invalid('OLE-файл не содержит документа Microsoft Word.');
  if (wordDocument.size < 32n || wordDocument.size > BigInt(MAX_FILE_BYTES)) invalid('Повреждён поток Word в DOC.');
  const readChain = (start, maximum) => {
    const chunks = []; const visited = new Set(); let id = start;
    while (id !== 0xfffffffe) {
      if (visited.has(id) || visited.size >= maximum || id * 4 + 4 > fat.length) invalid('Повреждена цепочка DOC-документа.');
      visited.add(id); chunks.push(sector(id)); id = fat.readUInt32LE(id * 4);
    }
    return Buffer.concat(chunks);
  };
  let first;
  if (wordDocument.size >= 4096n) first = sector(wordDocument.start);
  else {
    const miniFatCount = buffer.readUInt32LE(64);
    if (!rootEntry || !miniFatCount || miniFatCount > sectors || rootEntry.size > BigInt(MAX_FILE_BYTES)) invalid('Повреждён малый поток DOC.');
    const miniFat = readChain(buffer.readUInt32LE(60), miniFatCount);
    const rootBytes = readChain(rootEntry.start, sectors);
    const miniOffset = wordDocument.start * 64;
    if (miniOffset + 32 > rootBytes.length || wordDocument.start * 4 + 4 > miniFat.length) invalid('Повреждён малый поток DOC.');
    first = rootBytes.subarray(miniOffset, miniOffset + 64);
  }
  if (first.readUInt16LE(0) !== 0xa5ec || first.readUInt16LE(10) & 0x8100) invalid('DOC не является читаемым документом Word без шифрования.');
}
function safeZipName(value) {
  return typeof value === 'string' && value.length <= 500 && !/[\\\u0000-\u001f\u007f]/u.test(value)
    && !value.startsWith('/') && !/^[a-z]:/iu.test(value) && !value.split('/').some((part) => part === '..' || part === '.');
}
function preflightZip(buffer) {
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 && offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) { end = offset; break; }
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6)) invalid('Неподдерживаемая структура DOCX.');
  const count = buffer.readUInt16LE(end + 10);
  const size = buffer.readUInt32LE(end + 12);
  const start = buffer.readUInt32LE(end + 16);
  if (!count || count > MAX_ZIP_ENTRIES || buffer.readUInt16LE(end + 8) !== count || start + size !== end) invalid('Недопустимый каталог DOCX.');
  let offset = start; let total = 0; let actualCount = 0;
  const names = new Set(); const ranges = [];
  while (offset < end) {
    if (++actualCount > MAX_ZIP_ENTRIES || offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) invalid('Повреждён каталог DOCX.');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const unpacked = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const recordEnd = offset + 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    if (recordEnd > end || flags & 0x41 || ![0, 8].includes(method) || buffer.readUInt16LE(offset + 34)
      || unpacked > MAX_ZIP_ENTRY_BYTES || (unpacked > 1024 * 1024 && unpacked > Math.max(1, compressed) * 200)) invalid('Недопустимое сжатие или размер DOCX.');
    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const name = rawName.toString('utf8');
    if (!safeZipName(name) || names.has(name.toLowerCase())) invalid('DOCX содержит небезопасные или повторяющиеся пути.');
    names.add(name.toLowerCase()); total += unpacked;
    if (total > MAX_ZIP_BYTES || local + 30 > start || buffer.readUInt32LE(local) !== 0x04034b50) invalid('Повреждена структура DOCX.');
    const localNameLength = buffer.readUInt16LE(local + 26);
    const dataStart = local + 30 + localNameLength + buffer.readUInt16LE(local + 28);
    if (dataStart + compressed > start || buffer.readUInt16LE(local + 6) & 0x41 || buffer.readUInt16LE(local + 8) !== method
      || !buffer.subarray(local + 30, local + 30 + localNameLength).equals(rawName)) invalid('Имена или содержимое частей DOCX не совпадают.');
    ranges.push({ start: local, end: dataStart + compressed });
    offset = recordEnd;
  }
  ranges.sort((a, b) => a.start - b.start);
  if (actualCount !== count || ranges.some((range, index) => index > 0 && range.start < ranges[index - 1].end)) invalid('Части DOCX перекрываются или повреждены.');
}
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
async function boundedZipEntry(entry, maximum) {
  const data = entry._data;
  let bytes;
  try {
    bytes = data.compression.magic === '\x00\x00' ? Buffer.from(data.compressedContent)
      : await promisify(zlib.inflateRaw)(data.compressedContent, { maxOutputLength: Math.max(1, maximum) });
  } catch { invalid('Повреждено содержимое или превышен размер части DOCX.'); }
  if (bytes.length > maximum || bytes.length !== data.uncompressedSize || crc32(bytes) !== data.crc32 >>> 0) invalid('Повреждено содержимое или превышен размер части DOCX.');
  return bytes;
}
async function validateDocx(buffer) {
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) invalid('Файл не является корректным DOCX-документом.');
  preflightZip(buffer);
  let zip;
  try { zip = await JSZip.loadAsync(buffer, { createFolders: false }); }
  catch { invalid('Не удалось прочитать DOCX-документ.'); }
  const entries = Object.values(zip.files);
  if (!entries.length || entries.length > MAX_ZIP_ENTRIES) invalid('В DOCX слишком много вложенных файлов.');
  let total = 0;
  for (const entry of entries) {
    const original = entry.unsafeOriginalName || entry.name;
    if (!safeZipName(original) || original !== entry.name || entry.unixPermissions && (entry.unixPermissions & 0xf000) === 0xa000) invalid('DOCX содержит небезопасные пути.');
    if (/(?:^|\/)(?:vbaproject(?:signature)?\.bin|vbadata\.xml|activex|embeddings)(?:\/|$)|\.(?:exe|dll|com|scr|bat|cmd|ps1|vbs|js|jse|wsf|hta|msi|jar|zip|docm|dotm)$/iu.test(original)) invalid('DOCX содержит макросы или исполняемые вложения.');
    if (entry.dir) continue;
    const size = entry._data?.uncompressedSize;
    const compressed = entry._data?.compressedSize;
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(compressed) || compressed < 0
      || size > MAX_ZIP_ENTRY_BYTES || (size > 1024 * 1024 && size > Math.max(1, compressed) * 200)) invalid('Недопустимый размер или коэффициент сжатия DOCX.');
    total += size; if (total > MAX_ZIP_BYTES) invalid('Распакованный DOCX превышает допустимый размер.');
  }
  const contentTypes = zip.file('[Content_Types].xml');
  const document = zip.file('word/document.xml');
  if (!contentTypes || !document) invalid('DOCX не содержит обязательных файлов Word.');
  const types = (await boundedZipEntry(contentTypes, 1024 * 1024)).toString('utf8');
  if (!/application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml/u.test(types)
    || /macroenabled|vbaproject|activex|oleobject/iu.test(types) || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(types)) invalid('Недопустимый тип содержимого DOCX.');
  for (const entry of entries.filter((entry) => !entry.dir)) {
    const bytes = await boundedZipEntry(entry, entry._data.uncompressedSize);
    if (bytes.length !== entry._data.uncompressedSize || bytes.subarray(0, 2).toString('ascii') === 'MZ'
      || bytes.subarray(0, 4).equals(Buffer.from('7f454c46', 'hex'))) invalid('DOCX содержит повреждённое или исполняемое вложение.');
    if (entry.name.endsWith('.rels')) {
      const relationships = bytes.toString('utf8');
      if (/(?:vbaProject|oleObject|activeX|attachedTemplate)|<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(relationships)) invalid('DOCX содержит активные связи.');
      for (const [relationship] of relationships.matchAll(/<Relationship\b[^>]*\/?\s*>/giu)) {
        if (!/\bTargetMode\s*=\s*["']External["']/iu.test(relationship)) continue;
        const type = relationship.match(/\bType\s*=\s*(["'])(.*?)\1/iu)?.[2] || '';
        const target = relationship.match(/\bTarget\s*=\s*(["'])(.*?)\1/iu)?.[2] || '';
        if (!/\/hyperlink$/u.test(type) || !/^(?:https?:|mailto:)/iu.test(target)) invalid('DOCX содержит небезопасные внешние связи.');
      }
    }
  }
  const xml = (await boundedZipEntry(document, MAX_ZIP_ENTRY_BYTES)).toString('utf8');
  if (!/<(?:[a-z][\w.-]*:)?document(?:\s|>)/iu.test(xml) || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml)) invalid('Повреждено содержимое Word в DOCX.');
}
async function validateUpload(upload) {
  if (!upload || !Buffer.isBuffer(upload.buffer) || !upload.buffer.length || upload.buffer.length > MAX_FILE_BYTES
    || (upload.size !== undefined && (!Number.isSafeInteger(upload.size) || upload.size !== upload.buffer.length))) invalid('Размер договора должен быть от 1 байта до 20 МиБ.');
  const filename = originalFilename(upload.originalname);
  const declared = typeof upload.mimetype === 'string' ? upload.mimetype.toLowerCase().split(';')[0].trim() : '';
  if (declared && ![MIME_TYPES[filename.extension], 'application/octet-stream', ...(filename.extension === '.docx' ? ['application/zip'] : [])].includes(declared)) invalid('Тип файла не соответствует расширению договора.');
  if (filename.extension === '.pdf') validatePdf(upload.buffer);
  else if (filename.extension === '.doc') validateDoc(upload.buffer);
  else await validateDocx(upload.buffer);
  return { ...filename, mimeType: MIME_TYPES[filename.extension], size: upload.buffer.length };
}
function createContractFileStore(directory) {
  if (typeof directory !== 'string' || !directory.trim()) invalid('Не указана приватная папка договоров.');
  const root = path.resolve(directory); privateDirectory(root);
  function getContractFilePath(meta) {
    if (!meta || typeof meta.storageKey !== 'string' || !STORAGE_KEY.test(meta.storageKey)) invalid('Некорректный идентификатор файла договора.');
    const canonicalRoot = privateDirectory(root);
    const target = path.resolve(root, meta.storageKey);
    if (!inside(root, target)) invalid('Недопустимый путь договора.');
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || !inside(canonicalRoot, fs.realpathSync(target))) invalid('Недопустимый путь договора.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return target;
  }
  async function saveContractFile(upload) {
    const validated = await validateUpload(upload);
    privateDirectory(root);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    privateDirectory(root);
    await fs.promises.chmod(root, 0o700);
    const storageKey = randomUUID() + validated.extension;
    const target = getContractFilePath({ storageKey });
    let handle;
    try {
      handle = await fs.promises.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      await handle.writeFile(upload.buffer); await handle.sync();
    } catch (error) {
      if (handle) { await handle.close().catch(() => {}); handle = null; await fs.promises.unlink(target).catch(() => {}); }
      throw error;
    } finally { if (handle) await handle.close(); }
    return { storageKey, originalName: validated.originalName, mimeType: validated.mimeType, size: validated.size };
  }
  async function deleteContractFile(meta) {
    const target = getContractFilePath(meta);
    try { await fs.promises.unlink(target); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  return { saveContractFile, getContractFilePath, deleteContractFile };
}

const store = createContractFileStore(process.env.CONTRACT_STORAGE_DIR || path.join(REPO, 'private', 'contracts'));
module.exports = { ...store, createContractFileStore, ContractFileValidationError, MAX_FILE_BYTES };
