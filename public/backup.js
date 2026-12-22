const encoder = new TextEncoder();
const changed = 'The profile changed. Start a fresh backup.';
const invalid = 'This backup is incomplete or has been changed. Choose a verified copy.';
function check(value, reason = invalid) {
  if (!value) throw new Error(reason);
}
async function sha(value) {
  check(crypto.subtle, 'Open Memrize over HTTPS or localhost to verify checksums.');
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}
// The encrypted envelope contains the original, independently verifiable
// archive. Each frame authenticates its position and whether it is the last.
// A fresh random salt gives every archive its own key and IV sequence.
const magic = 'memrize.aes-gcm1';
const frameSize = 1024 * 1024;
const wrongKey = 'Check the backup passphrase. The encrypted data may also have been changed.';
async function deriveKey(passphrase, salt) {
  check(crypto.subtle, 'Open Memrize over HTTPS or localhost to encrypt backups.');
  check(passphrase.length >= 12 && passphrase.length <= 1024, 'Use a backup passphrase of 12 to 1,024 characters.');
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function decrypt(key, parameters, bytes) {
  try { return await crypto.subtle.decrypt(parameters, key, bytes); }
  catch { throw new Error(wrongKey); }
}
async function envelope(blob, passphrase, reading, progress) {
  const start = reading ? magic.length + 16 : 0;
  const size = reading ? frameSize + 16 : frameSize;
  const salt = reading ? new Uint8Array(await blob.slice(magic.length, start).arrayBuffer()) : crypto.getRandomValues(new Uint8Array(16));
  check(blob.size > start && salt.length === 16);
  const key = await deriveKey(passphrase, salt);
  const result = reading ? [] : [magic, salt];
  for (let offset = start, index = 0; offset < blob.size; offset += size, index++) {
    progress((reading ? 'Unlocking' : 'Encrypting') + ' backup · ' + Math.floor(100 * (offset - start) / (blob.size - start)) + '%');
    const bytes = await blob.slice(offset, offset + size).arrayBuffer();
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(index));
    const parameters = { name: 'AES-GCM', iv, additionalData: encoder.encode(magic + (offset + size >= blob.size ? ':last' : ':more')) };
    const block = reading ? await decrypt(key, parameters, bytes) : await crypto.subtle.encrypt(parameters, key, bytes);
    result.push(new Blob([block]));
  }
  return new Blob(result, { type: reading ? 'application/x-ndjson' : 'application/octet-stream' });
}

// With explicit consent, persist only encrypted responses. Cache keys are
// local identifiers, never fetched from the network. The passphrase and
// derived keys stay in memory and the cache cannot authorize an export.
const cacheName = profile => 'memrize-backup-v1-' + profile.id;
export async function backupCheckpoint(profile, passphrase, storage = globalThis.caches) {
  check(storage, 'Browser storage is unavailable. Turn off saved progress and retry.');
  const name = cacheName(profile);
  const cache = await storage.open(name);
  const saved = await cache.match('/backup/salt');
  const salt = saved ? new Uint8Array(await saved.arrayBuffer()) : crypto.getRandomValues(new Uint8Array(16));
  check(salt.length === 16);
  const key = await deriveKey(passphrase, salt);
  if (!saved) await cache.put('/backup/salt', new Response(salt));
  const params = (id, iv) => ({ name: 'AES-GCM', iv, additionalData: encoder.encode(name + '/' + id) });
  return {
    async get(id) {
      const response = await cache.match('/backup/' + id);
      if (!response) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const data = await decrypt(key, params(id, bytes.subarray(0, 12)), bytes.subarray(12));
      return JSON.parse(new TextDecoder().decode(data));
    },
    async set(id, value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(params(id, iv), key, encoder.encode(JSON.stringify(value)));
      await cache.put('/backup/' + id, new Response(new Blob([iv, data])));
    },
    clear: () => storage.delete(name),
  };
}

const edgeKey = edge => [edge.from, edge.to, edge.type].join('/');
const call = (api, profile) => body => api('/profiles/' + profile.id + '/backup', 'POST', body);

async function verifyData(page, data) {
  if (page.type !== 'file') return check(data === undefined);
  check(typeof data === 'string' && data.length === 4 * Math.ceil(page.file.size / 3));
  let bytes;
  try {
    if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(data, { lastChunkHandling: 'strict' });
    else {
      const decoded = atob(data);
      check(btoa(decoded) === data);
      bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    }
  } catch { throw new Error(invalid); }
  check(bytes.length === page.file.size && await sha(bytes) === page.sha256, 'A file checksum did not match.');
}

// Only IDs and totals survive between pages. References to removed files and
// memories remain unavailable, as they do in the original conversation.
function ledger() {
  const memories = new Map(), files = new Map(), threads = new Set(), skills = new Set(), edges = new Set();
  const counts = { memories: 0, versions: 0, links: 0, files: 0, revisions: 0, bytes: 0, conversations: 0, messages: 0, skills: 0 };
  let threadBytes = 0;
  function add(page) {
    switch (page.type) {
      case 'memories':
        for (const memory of page.items) {
          check(!memories.has(memory.id));
          memories.set(memory.id, { degree: 0 });
          counts.memories++;
          counts.versions += memory.versions.length;
        }
        break;
      case 'links':
        for (const edge of page.items) {
          const from = memories.get(edge.from), to = memories.get(edge.to);
          check(from && to && from !== to && !edges.has(edgeKey(edge)));
          if (edge.type !== 'part_of') check(++from.degree <= 24 && ++to.degree <= 24);
          edges.add(edgeKey(edge));
          counts.links++;
        }
        break;
      case 'file': {
        const { id, version, size, expiresAt } = page.file;
        const previous = files.get(id);
        check(version === (previous?.version ?? 0) + 1 && (!previous || previous.expiresAt === expiresAt));
        files.set(id, { version, expiresAt });
        counts.files = files.size;
        counts.revisions++;
        counts.bytes += size;
        check(counts.files <= 100 && counts.bytes <= 100 * 1024 * 1024, 'File quota exceeded.');
        break;
      }
      case 'conversation': {
        const { id, messages } = page.conversation;
        check(!threads.has(id));
        for (const message of messages) for (const ref of message.files) {
          check(!files.has(ref.id) || ref.version <= files.get(ref.id).version);
        }
        threads.add(id);
        threadBytes += encoder.encode(JSON.stringify(page.conversation)).length;
        counts.conversations++;
        counts.messages += messages.length;
        check(threadBytes <= 2 * 1024 * 1024 && counts.conversations <= 100, 'Conversation quota exceeded.');
        break;
      }
      case 'skill':
        check(!skills.has(page.version));
        skills.add(page.version);
        counts.skills++;
        break;
      default: throw new Error(invalid);
    }
  }
  return { add, counts };
}

export async function createBackup(api, profile, progress = () => {}, { passphrase = '', checkpoint } = {}) {
  const fetchPage = call(api, profile);
  // Recheck ownership and file generation even when every page was cached.
  const inventory = await fetchPage({ action: 'inventory' });
  if (checkpoint) {
    const stamp = await sha(JSON.stringify(inventory));
    const prior = await checkpoint.get('inventory');
    check(!prior || prior === stamp, changed);
    if (!prior) await checkpoint.set('inventory', stamp);
  }
  async function request(body) {
    if (!checkpoint) return fetchPage(body);
    const id = await sha(JSON.stringify(body));
    const stored = await checkpoint.get(id);
    if (stored) return stored;
    const value = await fetchPage(body);
    await checkpoint.set(id, value);
    return value;
  }
  const { name, retentionDays } = inventory;
  const { counts, add } = ledger();
  const pages = [], blobs = [], links = new Map(), memoryPages = [];
  async function append(page, data) {
    await verifyData(page, data);
    add(page);
    const json = JSON.stringify(page);
    pages.push(await sha(json));
    blobs.push(new Blob([data ? JSON.stringify({ ...page, data }) : json, '\n']));
  }
  let after = null;
  do {
    progress('Reading memories · ' + counts.memories);
    const batch = await request({ action: 'memories', after });
    memoryPages.push({ after, hash: await sha(JSON.stringify(batch)) });
    if (batch.items.length) await append({ type: 'memories', items: batch.items });
    for (const edge of batch.links) {
      const key = edgeKey(edge);
      const row = links.get(key) ?? { edge, copies: 0 };
      row.copies++;
      links.set(key, row);
    }
    after = batch.next;
  } while (after);
  const items = Array.from(links.values(), ({ edge, copies }) => {
    check(copies === 2, changed);
    return edge;
  });
  for (let i = 0; i < items.length; i += 12) await append({ type: 'links', items: items.slice(i, i + 12) });
  for (const file of inventory.files) for (let version = 1; version <= file.version; version++) {
    const read = part => request({ action: 'file', id: file.id, version, part });
    progress('Reading file revisions · ' + (counts.revisions + 1));
    const first = await read(0);
    const data = [first.data];
    for (let i = 1; i < first.parts; i++) data.push((await read(i)).data);
    await append(first.page, data.join(''));
  }
  for (const id of inventory.conversations) {
    progress('Reading conversations · ' + (counts.conversations + 1));
    await append(await request({ action: 'conversation', id }));
  }
  for (const pin of inventory.skills) {
    progress('Reading skill versions · ' + (counts.skills + 1));
    await append(await request({ action: 'skill', ...pin }));
  }
  // Memory edits and graph changes do not rotate the file library generation.
  // Include the cursor and even the empty page to catch additions and deletions.
  for (const [index, { after, hash }] of memoryPages.entries()) {
    progress('Verifying memory pages · ' + (index + 1) + ' of ' + memoryPages.length);
    const batch = await fetchPage({ action: 'memories', after });
    check(await sha(JSON.stringify(batch)) === hash, changed);
  }
  const current = await fetchPage({ action: 'inventory' });
  check(JSON.stringify(current) === JSON.stringify(inventory), changed);
  const manifest = { format: 'memrize.profile', version: 1, name, retentionDays, createdAt: Date.now(), counts, pages };
  manifest.sha256 = await sha(JSON.stringify(manifest));
  const blob = new Blob([JSON.stringify(manifest), '\n', ...blobs], { type: 'application/x-ndjson' });
  const output = passphrase ? await envelope(blob, passphrase, false, progress) : blob;
  await checkpoint?.clear();
  return output;
}

// A line holds at most one 16 MiB file in base64, or a bounded metadata page.
async function* lines(blob) {
  const reader = blob.stream().pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let split;
      while ((split = pending.indexOf('\n')) >= 0) {
        check(split <= 24 * 1024 * 1024);
        yield JSON.parse(pending.slice(0, split));
        pending = pending.slice(split + 1);
      }
      check(pending.length <= 24 * 1024 * 1024);
    }
    check(!pending);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw new Error(invalid);
    throw error;
  } finally {
    await reader.cancel();
  }
}

async function upload(api, target, send, payload, data) {
  const path = '/profiles/' + target.id + '/file-uploads';
  const { uploadId, parts, chunkBytes, received } = await send({ action: 'stage', ...payload });
  const chars = chunkBytes / 3 * 4;
  for (let index = 0; index < parts; index++) {
    if (!received?.[index]) {
      await api(path + '/' + uploadId, 'POST', { index, data: data.slice(index * chars, (index + 1) * chars) });
    }
  }
  await send({ action: 'restore', ...payload, uploadId });
}

export async function inspectBackup(api, profile, archive, progress = () => {}, { passphrase = '' } = {}) {
  if (await archive.slice(0, magic.length).text() === magic) {
    check(passphrase, 'Enter the passphrase for this encrypted backup.');
    archive = await envelope(archive, passphrase, true, progress);
  } else check(!passphrase, 'This file is not an encrypted backup. Leave the passphrase empty for an unencrypted file.');
  const request = call(api, profile);
  const { add, counts } = ledger();
  let header, index = 0;
  for await (const row of lines(archive)) {
    check(row && typeof row === 'object' && !Array.isArray(row));
    if (!header) {
      const { sha256, ...manifest } = row;
      check(manifest.format === 'memrize.profile' && manifest.version === 1 && Array.isArray(manifest.pages) &&
        typeof manifest.name === 'string' && manifest.name.length > 0 && manifest.name.length <= 40 &&
        Number.isSafeInteger(manifest.createdAt) && [0, 30, 90, 365].includes(manifest.retentionDays) &&
        sha256 === await sha(JSON.stringify(manifest)));
      header = row;
      continue;
    }
    const { data, ...page } = row;
    check(await sha(JSON.stringify(page)) === header.pages[index++]);
    progress('Checking backup · ' + index + ' of ' + header.pages.length);
    await request({ action: 'validate', page });
    await verifyData(page, data);
    add(page);
  }
  check(header && index === header.pages.length && JSON.stringify(counts) === JSON.stringify(header.counts));

  // The next digest is a proof of the remaining pages. A one-time session
  // cannot be used to apply another archive, skip a page or replay a write.
  const chain = [await sha('end')];
  for (let i = header.pages.length - 1; i >= 0; i--) chain.push(await sha(header.pages[i] + chain.at(-1)));
  chain.reverse();
  async function restore(name, report = () => {}, resume = false) {
    const proof = { root: chain[0], archive: header.sha256 };
    let session;
    if (resume) {
      report('Finding the interrupted restore…');
      const { profiles } = await api('/profiles', 'GET');
      const match = profiles.find(row => row.name === name.normalize('NFC').trim());
      check(match, 'Enter the profile name you chose when you started restoring.');
      session = await call(api, match)({ action: 'resume', ...proof });
      if (session.complete) return session.profile;
    } else {
      report('Creating a new profile…');
      session = await request({ action: 'begin', ...proof, name, retentionDays: header.retentionDays });
    }
    const { profile: target, token, expected } = session;
    const skip = resume ? chain.indexOf(expected) : 0;
    check(skip >= 0);
    const send = call(api, target);
    let index = -1;
    try {
      for await (const row of lines(archive)) {
        if (++index === 0) {
          check(row.sha256 === header.sha256);
          continue;
        }
        if (index <= skip) continue;
        const { data, ...page } = row;
        check(await sha(JSON.stringify(page)) === header.pages[index - 1]);
        report('Restoring · ' + index + ' of ' + header.pages.length);
        const payload = { page, token, next: chain[index] };
        if (page.type === 'file') await upload(api, target, send, payload, data);
        else await send({ action: 'restore', ...payload });
      }
      await send({ action: 'finish', token });
      return target;
    } catch (error) {
      throw new Error(error.message + ' Resume with this backup and the destination “' + target.name + '” within 24 hours of starting.');
    }
  }
  return { name: header.name, counts, restore, resume: (name, report) => restore(name, report, true) };
}

export function backupDialog({ profile, api, dialog, button, element, field, input, select, notice, restored }) {
  const password = () => element('input', { type: 'password', autocomplete: 'off', minlength: '12', maxlength: '1024' });
  const status = () => element('p', { class: 'muted', role: 'status' });
  const count = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
  const report = node => text => {
    check(node.isConnected, 'Stopped.');
    node.textContent = text;
  };
  function choose() {
    const picker = element('input', { type: 'file', required: '', accept: '.memrize,.ndjson,application/x-ndjson' });
    const secret = password();
    const progress = status();
    dialog({ title: 'Check a backup', description: 'Unlock the file in your browser. Your workspace checks the records before restoring. File bytes stay on this device during the check.',
      controls: [field('Backup file', picker), field('Passphrase for encrypted backups only', secret), progress],
      action: 'Check backup', submit: async () => {
        const plan = await inspectBackup(api, profile, picker.files[0], report(progress), { passphrase: secret.value });
        secret.value = '';
        if (!progress.isConnected) return;
        const c = plan.counts;
        const prefix = plan.name.slice(0, 31).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
        const destination = input('name', prefix + ' restored', { maxlength: '40' });
        const saving = status();
        const method = select('method', [['new', 'Create a new profile'], ['resume', 'Resume interrupted restore']]);
        dialog({ title: 'Restore backup', description: 'Checksums verified for “' + plan.name + '”. You can resume a restore within 24 hours using the same destination name.',
          controls: [
            element('p', {}, [count(c.memories, 'memory', 'memories'), count(c.versions, 'version'),
              count(c.links, 'relationship')].join(' · ')),
            element('p', {}, [count(c.files, 'file'), count(c.revisions, 'revision'), count(c.conversations, 'conversation'),
              count(c.messages, 'message'), count(c.skills, 'skill version')].join(' · ')),
            field('Restore method', method), field('Destination profile name', destination), saving,
          ], action: 'Restore backup', submit: async ({ name, method }) => {
            const run = method === 'resume' ? plan.resume : plan.restore;
            const target = await run(name, report(saving));
            if (saving.isConnected) restored(target);
            notice('Restored ' + target.name + '.');
          } });
      } });
  }
  const progress = status();
  const open = button('Restore a backup…', choose);
  const mode = select('protection', [['plain', 'Unencrypted'], ['encrypt', 'Encrypt with a passphrase'],
    ['save', 'Encrypt and save progress']]);
  const secret = password(), confirm = password();
  const secretField = field('Backup passphrase · at least 12 characters', secret);
  const confirmField = field('Repeat passphrase', confirm);
  const hint = element('p', { class: 'muted' });
  const pending = new Map();
  const discard = button('Discard saved download progress', async () => {
    try {
      await caches.delete(cacheName(profile));
      discard.hidden = true;
      progress.textContent = 'Saved download progress removed from this browser.';
    } catch { progress.textContent = 'Could not remove saved progress. Check browser storage settings.'; }
  }, 'text-button');
  discard.hidden = true;
  async function showSaved() {
    try { discard.hidden = !await caches.has(cacheName(profile)); } catch { discard.hidden = true; }
  }
  function update() {
    const plain = mode.value === 'plain';
    secretField.hidden = confirmField.hidden = plain;
    secret.required = confirm.required = !plain;
    secret.disabled = confirm.disabled = plain;
    hint.textContent = plain ? 'Keep this unencrypted file private. If interrupted, retry in this dialog.'
      : 'Your browser encrypts the file. Keep your passphrase safe. Memrize cannot recover it.' +
        (mode.value === 'save' ? ' This browser keeps encrypted progress until completion or removal. Use the same option and passphrase to resume.' : '');
  }
  mode.addEventListener('change', update);
  update();
  void showSaved();
  dialog({ title: 'Backup and restore', description: 'Save “' + profile.name + '” with history, links, files, conversations and skills. Pause edits and sync until the download starts.',
    controls: [field('Backup protection', mode), hint, secretField, confirmField, discard, progress],
    extra: [open], action: 'Download backup', submit: async () => {
      const passphrase = mode.value === 'plain' ? '' : secret.value;
      if (mode.value !== 'plain') check(passphrase && passphrase === confirm.value, 'Enter the same passphrase in both fields.');
      for (const node of [open, mode, secret, confirm, discard]) node.disabled = true;
      try {
        const checkpoint = mode.value === 'save' ? await backupCheckpoint(profile, passphrase) : pending;
        const blob = await createBackup(api, profile, report(progress), { passphrase, checkpoint });
        if (!progress.isConnected) return;
        secret.value = confirm.value = '';
        const url = URL.createObjectURL(blob);
        const name = passphrase ? 'encrypted' : profile.name.replace(/[^\p{L}\p{N}_-]/gu, '-');
        const download = 'memrize-' + name + '-' + new Date().toISOString().slice(0, 10) + '.memrize';
        element('a', { href: url, download }).click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        notice('Backup download started.');
      } catch (error) {
        if (error.message === changed) {
          pending.clear();
          if (mode.value === 'save') throw new Error('The profile changed. Discard saved download progress and try again.');
        }
        throw error;
      } finally {
        for (const node of [open, mode, discard]) node.disabled = false;
        update();
        void showSaved();
      }
    } });
}
