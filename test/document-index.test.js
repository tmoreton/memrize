import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { indexDocument, plainTextDocument, searchDocuments } from '../src/document-index.js';

function file(name, content) {
  return { name, bytes: Buffer.from(content) };
}

// Fixtures use real deflate streams and a central directory. Override the
// advertised length to test an archive that lies about its expanded size.
function zip(parts, advertised) {
  const entries = [], directory = [];
  let offset = 0;
  for (const [path, source] of Object.entries(parts)) {
    const name = Buffer.from(path), data = Buffer.from(source), compressed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(advertised ?? data.length, 22);
    header.writeUInt16LE(name.length, 26);
    entries.push(header, name, compressed);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50);
    header.copy(index, 6, 4);
    index.writeUInt32LE(offset, 42);
    directory.push(index, name);
    offset += header.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

function pdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...['First chapter', 'Budget approval'].map(text => {
      const stream = 'BT /F1 12 Tf 30 220 Td (' + text + ') Tj ET';
      return '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream';
    }),
  ];
  let value = '%PDF-1.4\n', xref = 'xref\n0 8\n0000000000 65535 f \n';
  objects.forEach((object, i) => {
    xref += String(value.length).padStart(10, '0') + ' 00000 n \n';
    value += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  return value + xref + 'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + value.length + '\n%%EOF';
}

test('PDF text is searchable with a citation to the matching page', async () => {
  const document = await indexDocument(file('budget.pdf', pdf()));
  assert.deepEqual(document.chunks, [
    { text: 'First chapter', location: 'Page 1' },
    { text: 'Budget approval', location: 'Page 2' },
  ]);
  const [match] = await searchDocuments([{ id: 'pdf', version: 3, name: 'plan.pdf', ...document }], 'approval');
  assert.equal(match.location, 'Page 2');
  assert.equal(match.version, 3);
});

test('Word joins text runs without executing fields and keeps paragraph numbers', async () => {
  const word = '<w:document><w:body><w:p/><w:p><w:r><w:t>Build &amp; </w:t></w:r>' +
    '<w:r><w:t>test</w:t><w:instrText>ignore</w:instrText></w:r></w:p></w:body></w:document>';
  const document = await indexDocument(file('guide.docx', zip({ 'word/document.xml': word })));
  assert.equal(document.summary, 'Build & test');
  assert.deepEqual(document.chunks, [{ text: 'Build & test', location: 'Paragraph 2' }]);
});

test('Excel reads shared strings, inline text, and cached values with the sheet and row citation', async () => {
  const document = await indexDocument(file('costs.xlsx', zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Expenses" r:id="r2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r2" Target="worksheets/sheet3.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>Hotel</t></r><r><t> fee</t></r></si></sst>',
    'xl/worksheets/sheet3.xml': '<worksheet><sheetData><row r="7"><c t="s"><v>0</v></c>' +
      '<c t="inlineStr"><is><t>Paid</t></is></c><c><f>A1+A2</f><v>429</v></c></row></sheetData></worksheet>',
  })));
  assert.deepEqual(document.chunks, [{ text: 'Hotel fee | Paid | 429', location: 'Expenses · Row 7' }]);
});

test('malformed, binary, oversized, and unsafe files remain retrievable by name without embeddings', async () => {
  let calls = 0;
  const bomb = { 'word/document.xml': '<document>' + 'A'.repeat(9 * 1024 * 1024) + '</document>' };
  for (const input of [
    file('report.png', 'binary'), file('report.txt', '\0\u0011'), file('report.md', Buffer.alloc(3 * 1024 ** 2 + 1)),
    file('report.pdf', 'invalid'), file('report.docx', 'corrupt'), file('report.docx', zip(bomb)),
    file('report.docx', zip(bomb, 12)),
    file('report.docx', zip({ 'word/document.xml': '<!DOCTYPE t><p><t>unsafe</t></p>' })),
  ]) {
    const document = await indexDocument(input, async () => { calls++; });
    assert.deepEqual(document.chunks, []);
    const [match] = await searchDocuments([{ id: 'f', version: 1, name: input.name, ...document }], 'report');
    assert.equal(match.location, 'File name');
  }
  assert.equal(calls, 0);
});

test('extracted summaries, bounded chunks and citations survive embedding failures', async () => {
  const document = await indexDocument(file('app.ts', 'const project = "Acorn";\n' + '🌱'.repeat(50_000)),
    async () => { throw new Error('unavailable'); });
  assert.ok(document.truncated);
  assert.equal(document.chunks.length, 24);
  assert.ok(document.chunks.every(chunk => chunk.text.isWellFormed() && !chunk.vector));
  assert.match(document.summary, /Acorn/u);
  assert.ok(document.summary.length <= 320);
  const [match] = await searchDocuments([{ id: 'x', version: 1, name: 'app.ts', ...document }], 'Acorn');
  assert.match(match.excerpt, /Acorn/u);
  assert.equal(match.location, 'Line 1');
  const csv = await indexDocument(file('list.csv', 'product,price\r\n"melon,\r\n""ripe""",3'));
  assert.equal(csv.chunks[0].location, 'Rows 1–2');
  assert.match(csv.chunks[0].text, /ripe/u);
});

test('plain text downloads preserve original UTF-8 bytes including whitespace beyond the index', () => {
  const source = '\ufeff  title\r\n' + '\t  line 🌱\r\n'.repeat(6000);
  assert.equal(plainTextDocument(file('report.txt', source)), source);
  assert.equal(plainTextDocument(file('report.docx', 'fake')), null);
  assert.equal(plainTextDocument(file('report.txt', Buffer.from([0xff, 0xff]))), null);
  assert.equal(plainTextDocument(file('report.txt', 'binary\0')), null);
});

test('memory question aliases do not turn single words into file matches', async () => {
  const documents = [{ id: 'file', version: 1, name: 'readme.txt', chunks: [
    { text: 'Get a copy of the volunteer roster. The terminal is in maintenance mode.', location: 'Line 1' },
  ] }];
  assert.deepEqual(await searchDocuments(documents, 'volunteer onboarding'), []);
  assert.deepEqual(await searchDocuments(documents, 'terminal theme'), []);
  assert.equal((await searchDocuments(documents, 'volunteer roster')).length, 1);
});

test('file search keeps phrase aliases together and requires the requested action', async () => {
  const search = (query, text) => searchDocuments([{ id: 'd', version: 1, name: 'd.txt',
    chunks: [{ text, location: 'Line 1' }] }], query);
  assert.deepEqual(await search('terminal light mode', 'Set the terminal to dark mode.'), []);
  assert.deepEqual(await search('Atlas terminal light mode', 'The Atlas terminal uses dark mode.'), []);
  assert.deepEqual(await search('Who signs off on production deployments?', 'The production deployment office is upstairs.'), []);
  assert.deepEqual(await search('Who approves production deployments?', 'The production deployment office is upstairs.'), []);
  assert.deepEqual(await search('light mode', 'Enable flight mode.'), []);
  assert.deepEqual(await search('approval', 'Visit the office for a new sign.'), []);
  assert.equal((await search('terminal light mode', 'The terminal uses a light theme.')).length, 1);
  assert.equal((await search('Who signs off on invoices?', 'Finance approves invoices.')).length, 1);
  assert.equal((await search('Who approves production deployments?', 'Sign-off on a production deployment is by QA.')).length, 1);
});

test('semantic recall embeds a query once, picks one citation per revision, and falls back to text', async () => {
  const input = file('policy.md', 'Reimbursements need written authorization.\n'.repeat(1200));
  const document = await indexDocument(input, async () => Array(256).fill(1 / 16));
  assert.ok(Buffer.byteLength(JSON.stringify(document)) < 260_000);
  const revisions = [1, 2].map(version => ({ id: 'p', version, name: input.name, ...document }));
  assert.deepEqual(await searchDocuments(revisions, 'refund process'), []);
  let calls = 0;
  const hits = await searchDocuments(revisions, 'refund process', async () => { calls++; return Array(256).fill(1 / 16); });
  assert.equal(calls, 1);
  assert.deepEqual(hits.map(hit => hit.version), [2, 1]);
  assert.deepEqual(Object.keys(hits[0]).sort(), ['excerpt', 'id', 'location', 'score', 'version']);
  assert.equal((await searchDocuments(revisions, 'written', async () => { throw new Error('unavailable'); })).length, 2);
});

test('PowerPoint indexes slide text in presentation order without reading other archive parts', async () => {
  const slide = text => '<p:sld><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:sld>';
  const doc = await indexDocument(file('demo.pptx', zip({
    'ppt/presentation.xml': '<p:presentation><p:sldId r:id="b"/><p:sldId r:id="a"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="a" Target="slides/slide2.xml"/>' +
      '<Relationship Id="b" Target="/ppt/slides/slide10.xml"/></Relationships>',
    'ppt/slides/slide10.xml': slide('Quick intro'),
    'ppt/slides/slide2.xml': slide('Final slide'),
    'ppt/notesSlides/notesSlide2.xml': slide('Hidden'),
  })));
  assert.deepEqual(doc.chunks, [
    { text: 'Quick intro', location: 'Slide 1' }, { text: 'Final slide', location: 'Slide 2' },
  ]);
});

test('larger documents include later citations under a bounded embedding budget', async () => {
  const calls = [];
  const lines = Array.from({ length: 6000 }, (_, i) => 'line ' + i + '\n').join('');
  const doc = await indexDocument(file('demo.md', lines + 'Tail citation'), async text => {
    calls.push(text);
    return Array(512).fill(0.12345);
  });
  assert.equal(calls.length, 8);
  assert.equal(doc.chunks.filter(chunk => chunk.vector).length, 8);
  assert.match(calls.at(-1), /Tail citation/u);
  const [match] = await searchDocuments([{ id: 'f', version: 1, name: 'demo.md', ...doc }], 'citation');
  assert.match(match.location, /6001/u);
  assert.equal(doc.truncated, false);
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) < 320_000);
});

test('repeated embedding inputs share one call per document and preserve individual citations', async () => {
  const prefix = 'a'.repeat(3200);
  const ocrPages = [prefix + '1', prefix + '2', 'B', 'C', 'D', 'B', 'E', 'F'];
  const input = { ...file('scan.pdf', 'scan'), ocrPages };
  const calls = [];
  let active = 0, peak = 0;
  const document = await indexDocument(input, async text => {
    const value = calls.push(text) / 10;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return [value];
  });
  assert.deepEqual(calls, [prefix, 'B', 'C', 'D', 'E', 'F']);
  assert.equal(peak, 3);
  assert.deepEqual(document.chunks, ocrPages.map((text, i) => ({
    text, location: 'OCR · Page ' + (i + 1), vector: [(calls.indexOf(text.slice(0, 3200)) + 1) / 10],
  })));

  let attempts = 0;
  const fallback = await indexDocument({ ...input, ocrPages: Array(8).fill('B') }, async () => {
    attempts++;
    throw new Error('unavailable');
  });
  assert.equal(attempts, 1);
  assert.equal(fallback.chunks.length, 8);
  assert.ok(fallback.chunks.every(chunk => chunk.text === 'B' && !chunk.vector));
});

test('deduplicated batches share one document deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [], ocrPages = ['A', 'B', 'C', 'D', 'A'];
  const document = await indexDocument({ ...file('scan.pdf', 'scan'), ocrPages }, async text => {
    calls.push(text);
    if (text === 'C') now += 3500;
    return [1];
  });
  assert.deepEqual(calls, ['A', 'B', 'C']);
  assert.deepEqual(document.chunks.map(chunk => chunk.vector), [[1], [1], [1], undefined, [1]]);
});

test('exact phrases cross passage boundaries and preserve both citations', async () => {
  const chunks = [{ text: 'Slides about a purple', location: 'Page 7' },
    { text: 'penguin\nsanctuary', location: 'Page 8' }];
  const [hit] = await searchDocuments([{ id: 'p', version: 3, name: 'deck.pdf', chunks }], 'purple penguin');
  assert.equal(hit.location, 'Page 7 → Page 8');
  assert.match(hit.excerpt, /purple penguin/u);
});
