import { createHash } from 'node:crypto';
import { z } from 'zod';
import { library, FileError } from './files.js';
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

// Fixed origins and encoded path segments. Never replay credentials across
// redirects, log upstream bodies or accept caller-selected HTTP headers.
async function read(fetcher, url, token, accept, maximum = 16 * 1024 * 1024) {
  try {
    const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Accept: accept, 'User-Agent': 'Memrize-source-sync', ...(token && { Authorization: 'Bearer ' + token }) } });
    if (!response.ok) {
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
    return Buffer.concat(chunks);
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

async function github(fetcher, { source, ref, token }) {
  const [owner, repo, ...segments] = githubPath(source);
  const url = new URL('https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + segments.map(encodeURIComponent).join('/'));
  if (ref) url.searchParams.set('ref', ref);
  // Reject directories and submodules before downloading their JSON listing.
  const meta = await metadata(fetcher, url, token, 'application/vnd.github.object+json', 2 * 1024 * 1024);
  if (meta.type !== 'file' || meta.submodule_git_url || !meta.sha) throw new FileError('Select a single GitHub file.');
  const data = await read(fetcher, url, token, 'application/vnd.github.raw+json');
  const blob = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
  if (meta.size !== data.length || meta.sha !== blob) throw new FileError('The file changed during sync. Try again.', 409);
  return { data, name: segments.at(-1) };
}

async function metadata(fetcher, url, token, accept = 'application/json', max = 32 * 1024) {
  const body = await read(fetcher, url, token, accept, max);
  try {
    const result = JSON.parse(body.toString());
    if (result && typeof result === 'object') return result;
  } catch { /* Never include a provider response in a user error. */ }
  throw new FileError('The provider returned invalid file details.', 502);
}

async function drive(fetcher, { source, token }) {
  const base = 'https://www.googleapis.com/drive/v3/files/' + source;
  const meta = await metadata(fetcher, base + '?supportsAllDrives=true&fields=name,mimeType,trashed,capabilities(canDownload)', token);
  if (meta.trashed || !meta.capabilities?.canDownload || typeof meta.name !== 'string') {
    throw new FileError('Choose an available Drive file with download permission.', 403);
  }
  const format = formats.get(meta.mimeType);
  if (!format && meta.mimeType?.startsWith('application/vnd.google-apps.')) {
    throw new FileError('Select an individual file, Google Doc, Sheet or Slides presentation.');
  }
  const [mime, extension] = format ?? [meta.mimeType, ''];
  const name = meta.name.replace(/[/\\\p{Cc}\p{Cf}]/gu, '_').trim().slice(0, 180 - extension.length);
  const url = base + (format ? '/export?mimeType=' + encodeURIComponent(mime) : '?alt=media&supportsAllDrives=true');
  return { name: name.endsWith(extension) ? name : name + extension, mime, data: await read(fetcher, url, token, '*/*') };
}

export async function sources(store, profileId) {
  const { files } = await library(store, profileId).files();
  return { sources: files.filter(file => file.sync).map(({ id, name, version, sync }) =>
    ({ id, name, version, source: sync.source, ref: sync.ref, provider: sync.provider })) };
}

export async function syncSource(store, profileId, body, fetcher = fetch) {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new FileError('Check the source, branch and access token.');
  const { provider, source, token, ref } = parsed.data;
  if (provider === 'drive' && (!/^[a-zA-Z0-9_-]{8,200}$/u.test(source) || ref || !token)) {
    throw new FileError('Enter a Google Drive file ID and access token.');
  }
  const path = provider === 'github' ? githubPath(source).join('/') : source;
  const key = digest(JSON.stringify([provider, path, ref]));
  const api = library(store, profileId, provider === 'github' ? 'GitHub' : 'Google Drive');
  const { files } = await api.files();
  const prior = files.find(file => file.sync?.key === key);
  if (prior && prior.version !== prior.sync.version) {
    throw new FileError('A local revision exists. Save it separately before syncing this source to a new file.', 409);
  }
  const remote = await (provider === 'github' ? github : drive)(fetcher, parsed.data);
  const sha = digest(remote.data);
  if (prior?.sync.digest === sha && prior.name === remote.name) {
    return { id: prior.id, version: prior.version, name: prior.name, changed: false };
  }
  const { file } = await api.saveFile({ ...remote, ...(prior && { id: prior.id, version: prior.version }) },
    { key, source: path, provider, ref, digest: sha, version: (prior?.version ?? 0) + 1 });
  return { id: file.id, version: file.version, name: file.name, changed: true };
}
