// Read only in memory. Never extract paths from an export onto the file system.
const maximum = 128 * 1024 * 1024;
const invalid = () => new Error('Choose a valid, unencrypted ZIP export or its extracted conversation files.');
const decoder = new TextDecoder('utf-8', { fatal: true });

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

async function expand(compressed, size) {
  const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const output = new Uint8Array(size);
  let offset = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.length > size) {
      await reader.cancel();
      throw invalid();
    }
    output.set(value, offset);
    offset += value.length;
  }
  if (offset !== size) throw invalid();
  return output;
}

async function archive(bytes, reserve) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const short = n => view.getUint16(n, true);
  const long = n => view.getUint32(n, true);
  let end = bytes.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (long(end) !== 0x06054b50 || end + 22 + short(end + 20) !== bytes.length)) end--;
  if (end < min || long(end + 4) || short(end + 8) !== short(end + 10) || short(end + 10) > 10000) throw invalid();
  let pos = long(end + 16);
  const directory = pos;
  if (pos + long(end + 12) !== end) throw invalid();
  const entries = [];
  for (let i = 0; i < short(end + 10); i++) {
    if (pos + 46 > end || long(pos) !== 0x02014b50 || short(pos + 8) & 1) throw invalid();
    const method = short(pos + 10), crc = long(pos + 16), packed = long(pos + 20), size = long(pos + 24);
    const length = short(pos + 28), local = long(pos + 42);
    const path = decoder.decode(bytes.subarray(pos + 46, pos + 46 + length));
    pos += 46 + length + short(pos + 30) + short(pos + 32);
    if (pos > end || local + 30 > directory || long(local) !== 0x04034b50 || short(local + 8) !== method) throw invalid();
    const start = local + 30 + short(local + 26) + short(local + 28);
    if (start + packed > directory || ![0, 8].includes(method) || !method && packed !== size) throw invalid();
    if (/^(?:\/|[A-Za-z]:)|\\|(?:^|\/)\.\.?(?:\/|$)|\p{Cc}/u.test(path)) throw invalid();
    if (path.endsWith('/') || path.startsWith('__MACOSX/')) continue;
    const name = path.split('/').pop();
    reserve(size);
    if (size > 3 * 1024 * 1024 && !historyName(name)) continue;
    const part = bytes.subarray(start, start + packed);
    const data = method ? await expand(part, size) : part;
    let sum = 0xffffffff;
    for (const b of data) sum = (sum >>> 8) ^ crcTable[(sum ^ b) & 255];
    if (((sum ^ 0xffffffff) >>> 0) !== crc) throw invalid();
    entries.push({ name, bytes: data, archive: true });
  }
  if (pos !== end) throw invalid();
  return entries;
}

export const historyName = name => /^(?:conversations?(?:[-_]\d+)?\.json|(?:memory|agents|claude)\.md|.*\.(?:jsonl|ndjson))$/iu.test(name);

export async function readEntries(files) {
  if (files.length > 10000 || files.reduce((sum, file) => sum + file.size, 0) > maximum) {
    throw new Error('Select fewer files. Import at most 128 MiB at a time.');
  }
  let total = 0;
  function reserve(n) {
    total += n;
    if (total > maximum) throw new Error('Expanded files exceed 128 MiB. Select a smaller set of extracted files.');
  }
  const entries = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.zip$/iu.test(file.name)) entries.push(...await archive(bytes, reserve));
    else {
      reserve(bytes.length);
      entries.push({ name: file.name, bytes, mime: file.type });
    }
    if (entries.length > 10000) throw invalid();
  }
  return entries;
}
