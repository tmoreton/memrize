import { crc32 } from 'node:zlib';
import { buffer } from 'node:stream/consumers';

// The parent caps input size, runtime and heap. Bound extracted characters
// separately so the revision and its embeddings fit into one DynamoDB item.
const maxChunks = 24, maxLength = 3200;
const full = new Error('Index full');
const chunks = [];
let pending;

// The extraction process only accepts in-memory data over its IPC channel.
globalThis.fetch = async () => { throw new Error('Network access disabled'); };

function finish() {
  if (!pending) return;
  const { text, unit, first, last, prefix } = pending;
  const location = prefix + (first === last ? unit + ' ' + first : unit + 's ' + first + '–' + last);
  chunks.push({ text, location });
  pending = null;
}

function add(unit, number, source, prefix = '') {
  let text = source.replace(/\s+/gu, ' ').trim();
  while (text) {
    if (pending && (pending.prefix !== prefix || pending.text.length + 1 + text.length > maxLength)) finish();
    if (chunks.length === maxChunks) throw full;
    if (text.length > maxLength) {
      const space = text.lastIndexOf(' ', maxLength);
      let cut = space > maxLength / 2 ? space : maxLength;
      if (/[\uD800-\uDBFF]/u.test(text[cut - 1])) cut--;
      pending = { text: text.slice(0, cut), unit, first: number, last: number, prefix };
      finish();
      text = text.slice(cut).trimStart();
    } else {
      if (!pending) pending = { text: '', unit, first: number, last: number, prefix };
      if (pending.text) pending.text += '\n';
      pending.text += text;
      pending.last = number;
      return;
    }
  }
}

function decode(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/[\x00-\x08\x0e-\x1f]/u.test(text)) throw new Error('Binary data');
  return text;
}

function plain(bytes, format) {
  const table = format === 'csv' || format === 'tsv';
  const text = decode(bytes);
  let index = 1, row = '', quoted = false;
  for (const [line] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    if (!table) {
      add('Line', index++, line);
      continue;
    }
    // A quoted CSV field can span physical lines. Escaped pairs of quotes
    // toggle twice, so they leave the field open.
    row += line;
    for (const char of line) if (char === '"') quoted = !quoted;
    if (!quoted) {
      add('Row', index++, row);
      row = '';
    }
  }
  if (row) add('Row', index, row);
}

async function pdf(bytes) {
  const { getDocumentProxy } = await import('unpdf');
  const document = await getDocumentProxy(new Uint8Array(bytes), {
    verbosity: 0, isEvalSupported: false, useWorkerFetch: false, useWasm: false,
    disableFontFace: true, enableXfa: false, maxImageSize: 1_000_000,
  });
  for (let n = 1; n <= Math.min(document.numPages, 48); n++) {
    const page = await document.getPage(n);
    let line = '';
    for await (const { items } of page.streamTextContent()) {
      for (const item of items) {
        line += item.str ?? '';
        if (item.hasEOL || line.length >= maxLength) {
          add('Page', n, line);
          line = '';
        }
      }
    }
    add('Page', n, line);
    finish();
    page.cleanup();
  }
  if (document.numPages > 48) throw full;
}

// Only decompress known OOXML parts, never relationships to external files,
// images, macros or embedded objects. yauzl also verifies actual stream sizes.
async function officeParts(bytes, format) {
  const { default: yauzl } = await import('yauzl');
  const zip = await yauzl.fromBufferPromise(bytes);
  const parts = new Map();
  const wanted = format === 'pptx' ? /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/u : format === 'docx' ? /^word\/document\.xml$/u :
    /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/u;
  let remaining = 8 * 1024 * 1024;
  if (zip.entryCount > 512) throw new Error('Too many entries');
  for await (const entry of zip.eachEntry()) {
    if (!wanted.test(entry.fileName)) continue;
    remaining -= entry.uncompressedSize;
    if (remaining < 0 || parts.has(entry.fileName)) throw new Error('Invalid Office archive');
    const data = await buffer(await zip.openReadStreamPromise(entry));
    if (crc32(data) !== entry.crc32) throw new Error('Corrupt archive');
    parts.set(entry.fileName, decode(data));
  }
  return parts;
}

async function office(bytes, format) {
  const { default: sax } = await import('sax');
  const parts = await officeParts(bytes, format);
  let tags = 0;
  function parse(part, open, text, close) {
    const xml = parts.get(part);
    if (!xml) return;
    const parser = sax.parser(true, { strictEntities: true });
    let depth = 0;
    parser.ondoctype = () => { throw new Error('Document type declarations are disabled'); };
    parser.onopentag = ({ name, attributes }) => {
      if (++depth > 80 || ++tags > 200_000) throw new Error('XML limit');
      open(name.split(':').at(-1), attributes);
    };
    parser.ontext = parser.oncdata = text;
    parser.onclosetag = name => {
      depth--;
      close?.(name.split(':').at(-1));
    };
    parser.write(xml).close();
  }

  let value = '', reading = false;
  if (format === 'pptx') {
    // A reordered deck can have slide10.xml in second position. Resolve
    // only local slide parts already present in the bounded archive.
    const targets = new Map(), slides = [];
    parse('ppt/_rels/presentation.xml.rels', (tag, attrs) => {
      if (tag === 'Relationship' && attrs.TargetMode !== 'External' &&
          /^(?:\/ppt\/)?slides\/slide\d+\.xml$/u.test(attrs.Target)) {
        targets.set(attrs.Id, attrs.Target.replace(/^(?:\/ppt\/)?/u, 'ppt/'));
      }
    }, () => {});
    parse('ppt/presentation.xml', (tag, attrs) => {
      if (tag === 'sldId') slides.push(targets.get(attrs['r:id']));
    }, () => {});
    if (!parts.has('ppt/presentation.xml')) {
      slides.push(...[...parts.keys()].filter(name => name.startsWith('ppt/slides/'))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
    }
    for (const [index, slide] of slides.entries()) {
      const n = index + 1;
      parse(slide, tag => {
        if (tag === 't') reading = true;
        if (tag === 'br') value += ' ';
      }, text => { if (reading) value += text; }, tag => {
        if (tag === 't') reading = false;
        if (tag === 'p') { add('Slide', n, value); value = ''; }
      });
      finish();
    }
    return;
  }
  if (format === 'docx') {
    let paragraph = 0;
    parse('word/document.xml', tag => {
      if (tag === 'p') paragraph++;
      if (tag === 't') reading = true;
      if (['tab', 'br', 'cr'].includes(tag)) value += ' ';
    }, text => { if (reading) value += text; }, tag => {
      if (tag === 't') reading = false;
      if (tag === 'p') {
        add('Paragraph', paragraph, value);
        value = '';
      }
    });
    return;
  }

  const strings = [], sheets = new Map(), labels = new Map();
  parse('xl/_rels/workbook.xml.rels', (tag, attrs) => {
    if (tag === 'Relationship' && attrs.TargetMode !== 'External') {
      sheets.set(attrs.Id, attrs.Target?.replace(/^\/?(?:xl\/)?/u, 'xl/'));
    }
  });
  parse('xl/workbook.xml', (tag, attrs) => {
    if (tag === 'sheet') labels.set(sheets.get(attrs['r:id']), attrs.name?.slice(0, 80));
  });
  parse('xl/sharedStrings.xml', tag => {
    if (tag === 't') reading = true;
  }, text => { if (reading) value += text; }, tag => {
    if (tag === 't') reading = false;
    if (tag === 'si') {
      strings.push(value);
      value = '';
    }
  });
  for (const part of parts.keys()) {
    const sheet = part.match(/^xl\/worksheets\/sheet(\d+)\.xml$/u);
    if (!sheet) continue;
    const prefix = (labels.get(part) || 'Sheet ' + sheet[1]) + ' · ';
    let row = 0, cells = '', type;
    parse(part, (tag, attrs) => {
      if (tag === 'row') row = /^\d{1,7}$/u.test(attrs.r) ? Number(attrs.r) : row + 1;
      if (tag === 'c') { type = attrs.t; value = ''; }
      if (tag === 'v' || tag === 't') reading = true;
    }, text => { if (reading) value += text; }, tag => {
      if (tag === 'v' || tag === 't') reading = false;
      if (tag === 'c') {
        const cell = type === 's' && value ? strings[Number(value)] : value;
        if (cell) cells += (cells ? ' | ' : '') + cell;
        if (cells.length >= maxLength) { add('Row', row, cells, prefix); cells = ''; }
      }
      if (tag === 'row') { add('Row', row, cells, prefix); cells = ''; }
    });
  }
}

process.once('message', async ({ format, bytes }) => {
  try {
    if (format === 'pdf') await pdf(bytes);
    else if (format === 'docx' || format === 'xlsx' || format === 'pptx') await office(bytes, format);
    else plain(bytes, format);
    finish();
    process.send({ chunks, truncated: false });
  } catch (error) {
    finish();
    process.send(error === full ? { chunks, truncated: true } : null);
  }
});
