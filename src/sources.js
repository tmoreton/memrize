import { createHash } from 'node:crypto';
import { z } from 'zod';
import { id } from './contracts.js';
import { fileAccess, library, FileError, maxFileBytes } from './files.js';
import { digest } from './file-storage.js';

const input = z.strictObject({
  provider: z.enum(['github', 'drive']),
  source: z.string().trim().min(1).max(500).regex(/^[^\\\p{Cc}\p{Cf}]+$/u),
  ref: z.string().trim().max(200).regex(/^[\p{L}\p{N}._/-]*$/u).default(''),
  token: z.string().trim().max(4096).regex(/^[a-zA-Z0-9._~+/=-]*$/u).default(''),
});
const formats = new Map([
  ['application/vnd.google-apps.document', ['text/plain', '.txt']],
  ['application/vnd.google-apps.spreadsheet', ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx']],
  ['application/vnd.google-apps.presentation', ['application/pdf', '.pdf']],
]);
const tooLarge = () => new FileError('The source exceeds the download limit.', 413);
const changed = () => new FileError('The file changed during sync. Try again.', 409);
const tag = /^(?:W\/)?"[a-zA-Z0-9._:-]{1,128}"$/u;

// Fixed origins and encoded path segments. Never replay credentials across
// redirects, log upstream bodies or accept caller-selected HTTP headers.
async function read(fetcher, url, token, accept, maximum = maxFileBytes, previousTag) {
  try {
    const conditional = tag.test(previousTag);
    const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Accept: accept, 'User-Agent': 'Memrize-source-sync', ...(token && { Authorization: 'Bearer ' + token }),
        ...(conditional && { 'If-None-Match': previousTag }) } });
    if (conditional && response.status === 304) return null;
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) throw new FileError('Source missing or inaccessible. Saved copies are unchanged.', 404);
      if ([401, 403].includes(response.status)) throw new FileError('Check the token, read permissions and provider rate limit.', 403);
      throw new FileError('The provider declined the download. Check the file and try again.', 502);
    }
    if (Number(response.headers.get('content-length')) > maximum) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maximum) throw tooLarge();
      chunks.push(chunk);
    }
    if (!bytes) throw new FileError('The source file is empty.');
    const etag = response.headers.get('etag');
    return { data: Buffer.concat(chunks), ...(tag.test(etag) && (!token || !etag.includes(token)) && { etag }) };
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError('The source could not be downloaded. Check the path and try again.', 502);
  }
}

function githubPath(source) {
  const [owner, repo, ...segments] = source.split('/');
  if (![owner, repo].every(s => s && /^[a-z0-9_.-]{1,100}$/iu.test(s)) || !segments.length ||
      [owner, repo, ...segments].some(s => !s.trim() || /^\.{1,2}$/u.test(s)) || segments.at(-1).length > 180) {
    throw new FileError('Enter a GitHub file as owner/repository/path/to/file.');
  }
  return [owner.toLowerCase(), repo.toLowerCase(), ...segments];
}

async function github(fetcher, { source, ref, token }, prior) {
  const [owner, repo, ...segments] = githubPath(source);
  const url = new URL('https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + segments.map(encodeURIComponent).join('/'));
  if (ref) url.searchParams.set('ref', ref);
  // Reject directories and submodules before downloading their JSON listing.
  const response = await read(fetcher, url, token, 'application/vnd.github.object+json', 2 * 1024 * 1024, prior?.sync.validator?.etag);
  if (!response) return { validator: prior.sync.validator };
  const meta = metadata(response.data);
  if (meta.type !== 'file' || meta.submodule_git_url || !meta.sha) throw new FileError('Select a single GitHub file.');
  if (!Number.isSafeInteger(meta.size) || meta.size < 1 || typeof meta.sha !== 'string' || !/^[a-f0-9]{40}$/u.test(meta.sha)) throw changed();
  if (meta.size > maxFileBytes) throw tooLarge();
  const validator = { blob: meta.sha, ...(response.etag && { etag: response.etag }) };
  if (prior?.sync.validator?.blob === meta.sha && prior.size === meta.size) return { validator };
  // GitHub includes small files in the metadata. Larger files require a
  // separate raw request, whose bytes must still match the selected blob.
  let data;
  if (meta.encoding === 'base64') {
    if (typeof meta.content !== 'string') throw changed();
    const content = meta.content.replace(/[\r\n]/gu, '');
    data = Buffer.from(content, 'base64');
    if (data.toString('base64') !== content) throw changed();
  } else {
    data = (await read(fetcher, url, token, 'application/vnd.github.raw+json')).data;
  }
  const blob = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
  if (meta.size !== data.length || meta.sha !== blob) throw changed();
  return { data, name: segments.at(-1), validator };
}

function metadata(body) {
  try {
    const result = JSON.parse(body.toString());
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch { /* Never include a provider response in a user error. */ }
  throw new FileError('The provider returned invalid file details.', 502);
}

async function drive(fetcher, { source, token }, prior) {
  const base = 'https://www.googleapis.com/drive/v3/files/' + source;
  const fields = 'name,mimeType,trashed,capabilities(canDownload),version,sha256Checksum';
  const meta = metadata((await read(fetcher, base + '?supportsAllDrives=true&fields=' + fields, token, 'application/json', 32768)).data);
  if (meta.trashed || meta.capabilities?.canDownload !== true || typeof meta.name !== 'string' || typeof meta.mimeType !== 'string') {
    throw new FileError('Choose an available Drive file with download permission.', 403);
  }
  const format = formats.get(meta.mimeType);
  if (!format && meta.mimeType.startsWith('application/vnd.google-apps.')) {
    throw new FileError('Select an individual file, Google Doc, Sheet or Slides presentation.');
  }
  const [mime, extension] = format ?? [meta.mimeType, ''];
  const stem = meta.name.replace(/[/\\\p{Cc}\p{Cf}]/gu, '_').trim().slice(0, 180 - extension.length);
  const name = stem.endsWith(extension) ? stem : stem + extension;
  // Drive exposes a string int64 version even for native documents. A blob
  // checksum can also confirm a metadata-only edit or a pre-upgrade copy.
  const version = typeof meta.version === 'string' && /^\d{1,19}$/u.test(meta.version) ? meta.version : null;
  const validator = version ? { version } : {};
  const sha = meta.sha256Checksum;
  if (sha != null && (typeof sha !== 'string' || !/^[a-f0-9]{64}$/u.test(sha))) throw changed();
  if (prior && name === prior.name && mime === prior.mime &&
      (sha ? sha === prior.sync.digest : version && version === prior.sync.validator?.version)) return { validator };
  const url = base + (format ? '/export?mimeType=' + encodeURIComponent(mime) : '?alt=media&supportsAllDrives=true');
  const { data } = await read(fetcher, url, token, '*/*');
  if (sha && digest(data) !== sha) throw changed();
  return { name, mime, data, validator };
}

export async function sources(store, profileId) {
  const { files } = await library(store, profileId).files();
  return { sources: files.filter(file => file.sync).map(({ id, name, version, sync }) =>
    ({ id, name, version, source: sync.source, ref: sync.ref, provider: sync.provider })) };
}

function checkedSource(body) {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new FileError('Check the source, branch and access token.');
  const { provider, source, token, ref } = parsed.data;
  if (provider === 'drive' && (!/^[a-zA-Z0-9_-]{8,200}$/u.test(source) || ref || !token)) {
    throw new FileError('Enter a Google Drive file ID and access token.');
  }
  const path = provider === 'github' ? githubPath(source).join('/') : source;
  const key = digest(JSON.stringify([provider, path, ref]));
  return { ...parsed.data, source: path, key };
}

const label = provider => provider === 'github' ? 'GitHub' : 'Google Drive';

export async function syncSource(store, profileId, body, fetcher = fetch) {
  const source = checkedSource(body);
  const api = library(store, profileId, label(source.provider));
  const { files } = await api.files();
  const prior = files.find(file => file.sync?.key === source.key);
  return updateSource(api, source, prior, fetcher);
}

// A background connection may refresh a file the owner already linked. Both
// the destination and provider come from that binding, never from the caller.
const linked = z.strictObject({ id, token: input.shape.token });
export async function syncLinkedSource(store, grant, body, current, fetcher = fetch) {
  const parsed = linked.safeParse(body);
  if (!parsed.success) throw new FileError('Check the file ID and provider token.');
  async function checkAccess() {
    const active = await current();
    if (active?.id !== grant.id || active.profileId !== grant.profileId || active.createdAt !== grant.createdAt ||
        active.permission !== 'edit' || grant.permission !== 'edit' || !await fileAccess(store, active)) {
      throw new FileError('Use an active edit connection with file access.', 403);
    }
  }
  await checkAccess();
  const prior = await library(store, grant.profileId).current(parsed.data.id);
  if (!prior.sync) throw new FileError('Choose a linked source.', 404);
  const { provider, source, ref } = prior.sync;
  const binding = checkedSource({ provider, source, ref, token: parsed.data.token });
  if (binding.key !== prior.sync.key) throw changed();
  const api = library(store, grant.profileId, label(provider), grant);
  const result = await updateSource(api, binding, prior, fetcher, checkAccess);
  await checkAccess();
  return { id: result.id, version: result.version, changed: result.changed };
}

async function updateSource(api, binding, prior, fetcher, checkAccess) {
  const { provider, source, ref, key } = binding;
  if (prior && prior.version !== prior.sync.version) {
    throw new FileError('A local revision exists. Save it separately before syncing this source to a new file.', 409);
  }
  const { validator, ...remote } = await (provider === 'github' ? github : drive)(fetcher, binding, prior);
  await checkAccess?.();
  if (!remote.data) return api.refreshSource(prior, validator);
  const sha = digest(remote.data);
  if (prior && prior.sync.digest === sha && prior.name === remote.name && (!remote.mime || remote.mime === prior.mime)) {
    return api.refreshSource(prior, validator);
  }
  const { file } = await api.saveFile({ ...remote, ...(prior && { id: prior.id, version: prior.version }) },
    { key, source, provider, ref, digest: sha, validator, version: (prior?.version ?? 0) + 1 });
  return { id: file.id, version: file.version, name: file.name, changed: true };
}
