const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const JSZip = require('jszip');
const { createContractFileStore, ContractFileValidationError, MAX_FILE_BYTES } = require('../src/services/contractFiles');

const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
const upload = (buffer = pdf, originalname = 'contract.pdf', mimetype = 'application/pdf') => ({ buffer, originalname, mimetype, size: buffer.length });
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ladoga-contract-files-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'ladoga-contract-files-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { directory, privateDirectory: path.join(directory, 'private', 'contracts'), store: createContractFileStore(path.join(directory, 'private', 'contracts')) };
}
async function docx(extra = {}, options = {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Test contract</w:t></w:r></w:p></w:body></w:document>');
  for (const [name, content] of Object.entries(extra)) zip.file(name, content, options);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
function oleDoc({ macro = false, word = true, encrypted = false } = {}) {
  const result = Buffer.alloc(512 * 11);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(result);
  result.writeUInt16LE(0x3e, 24); result.writeUInt16LE(3, 26); result.writeUInt16LE(0xfffe, 28);
  result.writeUInt16LE(9, 30); result.writeUInt16LE(6, 32);
  result.writeUInt32LE(1, 44); result.writeUInt32LE(1, 48); result.writeUInt32LE(4096, 56);
  result.writeUInt32LE(0xfffffffe, 60); result.writeUInt32LE(0xfffffffe, 68);
  result.fill(0xff, 76, 512); result.writeUInt32LE(0, 76);
  result.fill(0xff, 512, 1024); result.writeUInt32LE(0xfffffffd, 512); result.writeUInt32LE(0xfffffffe, 516);
  for (let id = 2; id < 10; id++) result.writeUInt32LE(id === 9 ? 0xfffffffe : id + 1, 512 + id * 4);
  const entry = (index, name, type, start, size) => {
    const offset = 1024 + index * 128;
    Buffer.from(name + '\0', 'utf16le').copy(result, offset);
    result.writeUInt16LE((name.length + 1) * 2, offset + 64); result[offset + 66] = type;
    result.writeUInt32LE(start, offset + 116); result.writeBigUInt64LE(BigInt(size), offset + 120);
  };
  entry(0, 'Root Entry', 5, 0xfffffffe, 0);
  entry(1, word ? 'WordDocument' : 'Workbook', 2, 2, 4096);
  if (macro) entry(2, 'VBA', 1, 0xfffffffe, 0);
  result.writeUInt16LE(0xa5ec, 1536); result.writeUInt16LE(encrypted ? 0x0100 : 0, 1546);
  return result;
}

test('save stores exact private bytes under an opaque key and returns safe canonical metadata', async (t) => {
  const { directory, privateDirectory, store } = fixture(t);
  assert.equal(fs.existsSync(privateDirectory), false);
  const meta = await store.saveContractFile(upload(pdf, '..\\..\\Договор\u0000 <строительство>.PDF'));
  assert.match(meta.storageKey, /^[0-9a-f-]{36}\.pdf$/u);
  assert.equal(meta.originalName, 'Договор _строительство_.pdf');
  assert.equal(meta.mimeType, 'application/pdf'); assert.equal(meta.size, pdf.length);
  assert.equal(path.dirname(store.getContractFilePath(meta)), privateDirectory);
  assert.deepEqual(fs.readFileSync(store.getContractFilePath(meta)), pdf);
  assert.deepEqual(fs.readdirSync(directory), ['private']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(privateDirectory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.getContractFilePath(meta)).mode & 0o777, 0o600);
  }
});

test('filename metadata decodes Multer UTF-8/latin1 names and preserves bounded Unicode basenames', async (t) => {
  const { store } = fixture(t);
  const encoded = Buffer.from('Договор подряда.pdf', 'utf8').toString('latin1');
  assert.equal((await store.saveContractFile(upload(pdf, encoded))).originalName, 'Договор подряда.pdf');
  const meta = await store.saveContractFile(upload(pdf, 'я'.repeat(250) + '.pdf'));
  assert.ok([...meta.originalName].length <= 170); assert.ok(meta.originalName.endsWith('.pdf'));
});

test('GET path lookup and cleanup for absent files do not create the private directory', async (t) => {
  const { store, privateDirectory } = fixture(t);
  const meta = { storageKey: 'b6f92562-55d4-45ee-a180-2497841e0157.pdf' };
  assert.equal(store.getContractFilePath(meta), path.join(privateDirectory, meta.storageKey));
  assert.equal(await store.deleteContractFile(meta), false);
  assert.equal(fs.existsSync(privateDirectory), false);
});

test('invalid file sizes, extensions, MIME types and disguised executables are rejected before creating storage', async (t) => {
  const { store, privateDirectory } = fixture(t);
  for (const candidate of [undefined, upload(Buffer.alloc(0)), upload(Buffer.alloc(MAX_FILE_BYTES + 1)),
    { ...upload(), size: pdf.length - 1 }, upload(pdf, 'program.exe'), upload(pdf, 'program.exe.pdf'),
    upload(pdf, 'contract.pdf', 'text/html'), upload(Buffer.from('MZ executable'), 'contract.pdf'),
    upload(Buffer.from('%PDF-1.7 no EOF')), upload(Buffer.from('%PDF-1.7\n/JavaScript (active)\n%%EOF'))]) {
    await assert.rejects(store.saveContractFile(candidate), ContractFileValidationError);
  }
  assert.equal(fs.existsSync(privateDirectory), false);
});

test('maximum twenty MiB PDF is accepted and unrelated existing files survive saving and exact cleanup', async (t) => {
  const { store, privateDirectory } = fixture(t);
  fs.mkdirSync(privateDirectory, { recursive: true }); fs.writeFileSync(path.join(privateDirectory, 'keep.txt'), 'existing');
  const maximum = Buffer.alloc(MAX_FILE_BYTES, 32); pdf.copy(maximum); Buffer.from('\n%%EOF').copy(maximum, maximum.length - 6);
  const meta = await store.saveContractFile(upload(maximum));
  assert.equal(meta.size, MAX_FILE_BYTES); assert.equal(await store.deleteContractFile(meta), true);
  assert.equal(await store.deleteContractFile(meta), false); assert.equal(fs.readFileSync(path.join(privateDirectory, 'keep.txt'), 'utf8'), 'existing');
});

test('forged metadata cannot read or delete absolute, relative, alternate-stream or non-UUID paths', async (t) => {
  const { directory, store } = fixture(t);
  const outside = path.join(directory, 'outside.pdf'); fs.writeFileSync(outside, 'untouched');
  for (const storageKey of ['../outside.pdf', outside, '..\\outside.pdf', 'file:///outside.pdf',
    'b6f92562-55d4-45ee-a180-2497841e0157.pdf:stream', 'b6f92562-55d4-45ee-a180-2497841e0157.exe', 'anything.pdf', null]) {
    assert.throws(() => store.getContractFilePath({ storageKey }), ContractFileValidationError);
    await assert.rejects(store.deleteContractFile({ storageKey }), ContractFileValidationError);
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
});

test('public storage and the canonical target of public/uploads are forbidden without filesystem mutations', (t) => {
  const { directory } = fixture(t);
  const publicDirectory = path.resolve(__dirname, '../public');
  assert.throws(() => createContractFileStore(path.join(publicDirectory, 'contracts')), ContractFileValidationError);
  const originalRealpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (target, ...args) => path.resolve(target) === path.join(publicDirectory, 'uploads') ? directory : originalRealpath(target, ...args));
  assert.throws(() => createContractFileStore(path.join(directory, 'contracts')), ContractFileValidationError);
});

test('symlink file metadata cannot expose or remove a file outside the private directory', async (t) => {
  const { directory, privateDirectory, store } = fixture(t);
  fs.mkdirSync(privateDirectory, { recursive: true });
  const outside = path.join(directory, 'outside.pdf'); fs.writeFileSync(outside, 'untouched');
  const key = 'b6f92562-55d4-45ee-a180-2497841e0157.pdf';
  try { fs.symlinkSync(outside, path.join(privateDirectory, key)); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Windows symlink permission is unavailable'); return; } throw error; }
  assert.throws(() => store.getContractFilePath({ storageKey: key }), ContractFileValidationError);
  await assert.rejects(store.deleteContractFile({ storageKey: key }), ContractFileValidationError);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
});

test('legacy Word OLE files require a real Word stream and reject macros or encryption', async (t) => {
  const { store } = fixture(t);
  const valid = await store.saveContractFile(upload(oleDoc(), 'contract.doc', 'application/msword'));
  assert.equal(valid.mimeType, 'application/msword'); assert.ok(valid.storageKey.endsWith('.doc'));
  for (const bytes of [oleDoc({ word: false }), oleDoc({ macro: true }), oleDoc({ encrypted: true }), Buffer.from('d0cf11e0a1b11ae1', 'hex')]) {
    await assert.rejects(store.saveContractFile(upload(bytes, 'contract.doc', 'application/msword')), ContractFileValidationError);
  }
});

test('ordinary DOCX including website/email hyperlinks is accepted without following any relationship', async (t) => {
  const { store } = fixture(t);
  const bytes = await docx({ 'word/_rels/document.xml.rels': '<Relationships><Relationship Id="web" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/contract" TargetMode="External"/><Relationship Id="email" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="mailto:test@example.test" TargetMode="External"/></Relationships>' });
  const meta = await store.saveContractFile(upload(bytes, 'contract.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
  assert.equal(meta.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.deepEqual(fs.readFileSync(store.getContractFilePath(meta)), bytes);
});

test('DOCX rejects traversal, macros, active objects and executable payloads with harmless names', async (t) => {
  const { store } = fixture(t);
  const cases = [
    { '../outside.xml': '<test/>' }, { 'word/../outside.xml': '<test/>' }, { 'word\\payload.xml': '<test/>' },
    { 'word/vbaProject.bin': 'macro' }, { 'word/activeX/activeX1.bin': 'active' },
    { 'word/embeddings/object.bin': 'embedded' }, { 'word/media/image.png': Buffer.from('MZ disguised executable') },
    { 'word/_rels/document.xml.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://example.test/template.dotm" TargetMode="External"/></Relationships>' },
    { 'word/_rels/document.xml.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="file:///private/secret" TargetMode="External"/></Relationships>' },
  ];
  for (const parts of cases) await assert.rejects(store.saveContractFile(upload(await docx(parts), 'contract.docx', 'application/zip')), ContractFileValidationError);
});

test('DOCX requires Word content types and rejects DTDs or archives containing only arbitrary files', async (t) => {
  const { store } = fixture(t);
  const other = new JSZip(); other.file('arbitrary.txt', 'data');
  const cases = [await other.generateAsync({ type: 'nodebuffer' }),
    await docx({ '[Content_Types].xml': '<Types>application/vnd.ms-word.document.macroEnabled.main+xml</Types>' }),
    await docx({ 'word/document.xml': '<!DOCTYPE document [<!ENTITY x SYSTEM "file:///private">]><w:document>&x;</w:document>' })];
  for (const bytes of cases) await assert.rejects(store.saveContractFile(upload(bytes, 'contract.docx', 'application/zip')), ContractFileValidationError);
});

test('DOCX expansion limits and forged uncompressed sizes fail before writing files', async (t) => {
  const { store, privateDirectory } = fixture(t);
  const bomb = await docx({ 'word/padding.xml': Buffer.alloc(2 * 1024 * 1024, 65) });
  await assert.rejects(store.saveContractFile(upload(bomb, 'contract.docx', 'application/zip')), ContractFileValidationError);
  const forged = await docx();
  const name = Buffer.from('word/document.xml');
  for (let offset = 0; offset < forged.length - 46; offset++) if (forged.readUInt32LE(offset) === 0x02014b50
    && forged.subarray(offset + 46, offset + 46 + name.length).equals(name)) { forged.writeUInt32LE(20, offset + 24); break; }
  await assert.rejects(store.saveContractFile(upload(forged, 'contract.docx', 'application/zip')), ContractFileValidationError);
  assert.equal(fs.existsSync(privateDirectory), false);
});

test('DOCX entry counts and duplicate local/central paths cannot hide content from validation', async (t) => {
  const { store } = fixture(t);
  const many = {}; for (let index = 0; index < 1000; index++) many['part' + index + '.xml'] = '<p/>';
  await assert.rejects(store.saveContractFile(upload(await docx(many), 'contract.docx', 'application/zip')), ContractFileValidationError);
  const duplicate = await docx({ 'a.txt': 'first', 'b.txt': 'second' });
  for (let offset = 0; offset < duplicate.length - 5; offset++) if (duplicate.subarray(offset, offset + 5).equals(Buffer.from('b.txt'))) duplicate.write('a.txt', offset, 'ascii');
  await assert.rejects(store.saveContractFile(upload(duplicate, 'contract.docx', 'application/zip')), ContractFileValidationError);
});
