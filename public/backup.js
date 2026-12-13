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
          check(++from.degree <= 24 && ++to.degree <= 24);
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

export async function createBackup(api, profile, progress = () => {}) {
  const request = call(api, profile);
  const inventory = await request({ action: 'inventory' });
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
    const batch = await request({ action: 'memories', after });
    check(await sha(JSON.stringify(batch)) === hash, changed);
  }
  const current = await request({ action: 'inventory' });
  check(current.generation === inventory.generation && current.files.length === inventory.files.length &&
    current.skills.length === inventory.skills.length, changed);
  const manifest = { format: 'memrize.profile', version: 1, name, retentionDays, createdAt: Date.now(), counts, pages };
  manifest.sha256 = await sha(JSON.stringify(manifest));
  return new Blob([JSON.stringify(manifest), '\n', ...blobs], { type: 'application/x-ndjson' });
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

async function upload(api, target, { file, sha256 }, data, save) {
  const path = '/profiles/' + target.id + '/file-uploads';
  const { name, size, mime } = file;
  const { uploadId, parts, chunkBytes } = await api(path, 'POST', { name, size, mime, sha256 });
  const chars = chunkBytes / 3 * 4;
  try {
    for (let index = 0; index < parts; index++) {
      await api(path + '/' + uploadId, 'POST', { index, data: data.slice(index * chars, (index + 1) * chars) });
    }
    await save(uploadId);
  } catch (error) {
    await api(path + '/' + uploadId, 'DELETE').catch(() => {});
    throw error;
  }
}

export async function inspectBackup(api, profile, archive, progress = () => {}) {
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
  async function restore(name, report = () => {}) {
    report('Creating a new profile…');
    const { profile: target, token } = await request({ action: 'begin', root: chain[0], name, retentionDays: header.retentionDays });
    const send = call(api, target);
    let index = -1;
    try {
      for await (const row of lines(archive)) {
        if (++index === 0) {
          check(row.sha256 === header.sha256);
          continue;
        }
        const { data, ...page } = row;
        check(await sha(JSON.stringify(page)) === header.pages[index - 1]);
        report('Restoring · ' + index + ' of ' + header.pages.length);
        const save = uploadId => send({ action: 'restore', page, token, next: chain[index], ...(uploadId && { uploadId }) });
        if (page.type === 'file') await upload(api, target, page, data, save);
        else await save();
      }
      await send({ action: 'finish', token });
      return target;
    } catch (error) {
      throw new Error(error.message + ' The new profile “' + target.name + '” may be incomplete. Your original profile is unchanged.');
    }
  }
  return { name: header.name, counts, restore };
}

export function backupDialog({ profile, api, dialog, button, element, field, input, notice, restored }) {
  const status = () => element('p', { class: 'muted', role: 'status' });
  const count = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
  const report = node => text => {
    check(node.isConnected, 'Stopped.');
    node.textContent = text;
  };
  function choose() {
    const picker = element('input', { type: 'file', required: '', accept: '.memrize,.ndjson,application/x-ndjson' });
    const progress = status();
    dialog({ title: 'Check a backup', description: 'Choose a trusted Memrize backup. This checks its contents with your workspace before creating a new profile.',
      controls: [field('Backup file', picker), progress], action: 'Check backup', submit: async () => {
        const plan = await inspectBackup(api, profile, picker.files[0], report(progress));
        if (!progress.isConnected) return;
        const c = plan.counts;
        const prefix = plan.name.slice(0, 31).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
        const destination = input('name', prefix + ' restored', { maxlength: '40' });
        const saving = status();
        dialog({ title: 'Restore backup', description: 'Checksums verified for “' + plan.name + '”. Existing profiles will stay unchanged. Keep this tab open until the restore finishes.',
          controls: [
            element('p', {}, [count(c.memories, 'memory', 'memories'), count(c.versions, 'version'),
              count(c.links, 'relationship')].join(' · ')),
            element('p', {}, [count(c.files, 'file'), count(c.revisions, 'revision'), count(c.conversations, 'conversation'),
              count(c.messages, 'message'), count(c.skills, 'skill version')].join(' · ')),
            field('New profile name', destination), saving,
          ], action: 'Restore to new profile', submit: async ({ name }) => {
            const target = await plan.restore(name, report(saving));
            if (saving.isConnected) restored(target);
            notice('Restored ' + target.name + '.');
          } });
      } });
  }
  const progress = status();
  const open = button('Restore a backup…', choose);
  dialog({ title: 'Backup and restore', description: 'Download “' + profile.name + '” with memory history, relationships, file revisions, conversations and skills.',
    controls: [element('p', { class: 'muted' }, 'Keep this unencrypted file private. Account credentials and access permissions are excluded.'), progress],
    extra: [open], action: 'Download backup', submit: async () => {
      open.disabled = true;
      try {
        const blob = await createBackup(api, profile, report(progress));
        if (!progress.isConnected) return;
        const url = URL.createObjectURL(blob);
        const download = 'memrize-' + profile.name.replace(/[^\p{L}\p{N}_-]/gu, '-') + '-' + new Date().toISOString().slice(0, 10) + '.memrize';
        element('a', { href: url, download }).click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        notice('Backup download started.');
      } finally { open.disabled = false; }
    } });
}
