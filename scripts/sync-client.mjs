import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export class SyncError extends Error {}
export function check(condition, message) {
  if (!condition) throw new SyncError(message);
}

// Never accept a transcript-supplied path outside the chosen directory. Check
// the opened file against its path again before reading from its descriptor.
export async function readText(path, limit, privateFile = false, prefix = false) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || await realpath(path) !== path) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.size > limit || info.ino !== actual.ino ||
        info.dev !== actual.dev || await realpath(path) !== path) return;
    if (privateFile && process.getuid && (actual.uid !== process.getuid() || actual.mode & 0o077)) return;
    const bytes = Buffer.alloc(prefix ? Math.min(actual.size, 65536) : actual.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: prefix });
  } finally {
    await handle.close();
  }
}

export async function* discover(path, directory) {
  if (!directory) {
    yield path;
    return;
  }
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) return;
  for await (const entry of await opendir(path)) {
    if (entry.name.startsWith('.') || ['node_modules', 'subagents'].includes(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) yield* discover(child, true);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield child;
  }
}

export async function privateText(file, limit) {
  const path = resolve(file);
  const absolute = join(await realpath(dirname(path)), basename(path));
  const text = await readText(absolute, limit, true);
  check(text, 'Use a private file owned by your account with read access for you alone.');
  return text;
}

export async function syncClient(file, privateFile = false) {
  const path = resolve(file);
  check((await lstat(path)).isFile(), 'Select a private connection file.');
  const config = JSON.parse(privateFile ? await privateText(file, 32768) : await readText(await realpath(path), 32768));
  const { origin, protocol, hostname } = new URL(config.url);
  check(config.url === origin + '/mcp' && (protocol === 'https:' ||
    protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(hostname)), 'Invalid workspace address.');
  const service = config.credential;
  check(service ? !config.token && /^mzc_[\da-f-]{36}\.[\da-f-]{36}\.[\w-]{43}$/u.test(service)
    && config.tokenEndpoint === origin + '/oauth/token' : /^(?:mem_[\w-]{43}|mz_[\da-f-]{36}\.[\da-f-]{36}\.[\w-]{43})$/u.test(config.token),
  'Select a downloaded Memrize bearer or background service connection file.');
  let bearer = config.token, expires = 0, grant;
  async function request(route, authorization, body, type) {
    const response = await fetch(origin + route, { method: 'POST', redirect: 'error', body,
      headers: { Authorization: authorization, 'Content-Type': type }, signal: AbortSignal.timeout(35000) });
    if (route === '/api/source-sync') {
      if ([401, 403].includes(response.status)) throw new SyncError('Access denied. Check the provider token, edit permission and file access.');
      if (response.status === 404) throw new SyncError('The linked file or provider source is unavailable.');
      if (response.status === 409) throw new SyncError('Review the current revision and quota in Files before retrying.');
      if ([400, 413].includes(response.status)) throw new SyncError('Check the source, provider token and file size.');
    }
    if ([401, 403].includes(response.status)) throw new SyncError('Access denied. Check your connection, write permission and file access.');
    if (!response.ok) throw new Error();
    return response.json();
  }
  async function post(route, payload) {
    if (service && expires < Date.now() + 60000) {
      const split = service.lastIndexOf('.');
      const basic = Buffer.from(service.slice(0, split) + ':' + service.slice(split + 1)).toString('base64');
      const data = await request('/oauth/token', 'Basic ' + basic, 'grant_type=client_credentials', 'application/x-www-form-urlencoded');
      grant = data.connection;
      check(data.token_type === 'Bearer' && data.access_token?.startsWith('mza_') && grant?.id === service.split('.')[1]
        && grant?.profileId && grant.permission === data.scope && Number.isInteger(data.expires_in), 'Invalid service grant.');
      expires = Date.now() + data.expires_in * 1000;
      bearer = data.access_token;
    }
    return request(route, 'Bearer ' + bearer, JSON.stringify(payload), 'application/json');
  }
  return { post, get grant() { return grant; }, target: hash(origin, service || bearer) };
}
