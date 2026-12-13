// Run from the Memrize source tree. No dependencies or chat directory discovery.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { parseHistory, sensitive } from '../public/history-read.js';
import { planHistory, applyHistory, reviewFile } from '../public/history-plan.js';
import { suggestLocal } from './history-model.mjs';

const help = `Usage: node scripts/history-sync.mjs --connection FILE --project DIR --source PATH
  [--mode memories|conversations|files] [--files SUBFOLDER] [--include-existing]
  [--apply] [--watch] [--interval SECONDS] [--reprocess]
  node scripts/history-sync.mjs --project DIR --source PATH --review NEW.json
  [--model LOCAL_OLLAMA_MODEL] [--limit PASSAGES]

Repeat --project and --source to approve multiple folders. Sources are session
directories (.jsonl only) or explicit .jsonl, export .json, AGENTS.md, CLAUDE.md
or MEMORY.md files. Use --files only with files mode. The default is an offline
preview. --apply saves a checkpoint. The first run leaves existing messages
alone unless you specify --include-existing. Stop watching with Ctrl+C.
--review uses all eligible history without a connection or checkpoint changes.
--reprocess checks previous notes again, in memories mode only.`;
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const mime = new Map([['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.csv', 'text/csv']]);
const privateName = /secret|credential|passwd|password|token|private|auth|keychain|id_rsa|(?:agents|claude|memory)\.md$/iu;
const inside = (root, file) => {
  const part = relative(root, file);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
};
const safeFolder = part => !isAbsolute(part) && part.split(/[\\/]/u).every(p => p && !p.startsWith('.') && !/[\p{C}:]/u.test(p));
class SyncError extends Error {}
function check(condition, message) {
  if (!condition) throw new SyncError(message);
}

async function options() {
  const field = { type: 'string' }, list = { ...field, multiple: true }, flag = { type: 'boolean' };
  let args;
  try {
    args = parseArgs({ options: { connection: field, project: list, source: list, mode: field, files: field,
      'include-existing': flag, watch: flag, apply: flag, interval: field, help: flag,
      review: field, model: field, limit: field, reprocess: flag } }).values;
  } catch { throw new SyncError(help); }
  if (args.help) return;
  args.mode ??= 'memories';
  args.interval = Number(args.interval ?? 30);
  check((args.connection || args.review) && args.project?.length && args.source?.length && ['memories', 'conversations', 'files'].includes(args.mode), help);
  if (args.review) {
    check(!args.apply && !args.watch && !args.connection && !args.reprocess && args.mode === 'memories' &&
      /\.json$/iu.test(args.review), 'Choose a new private review JSON path without a connection, watch or apply.');
  } else check(args.model === undefined && args.limit === undefined, 'Local models require --review.');
  if (args.limit !== undefined) {
    if (args.limit !== 'all') args.limit = Number(args.limit);
    check(args.model && (args.limit === 'all' || Number.isInteger(args.limit) && args.limit > 0 && args.limit <= 2048),
      'Use --model and a limit of 1–2048 passages or all.');
  }
  if (args.reprocess) {
    check(!args.watch && args.mode === 'memories', 'Reprocessing requires a single memories-only run.');
    args['include-existing'] = true;
  }
  check(!args.watch || args.apply, 'Use --watch with --apply after reviewing a preview.');
  check(Number.isInteger(args.interval) && args.interval >= 2 && args.interval <= 86400, 'Use an interval from 2 to 86400 seconds.');
  check(args.mode === 'files' ? args.files && safeFolder(args.files) : args.files === undefined,
    'Files mode requires --files and a relative, non-hidden project subfolder.');
  args.projects = await Promise.all(args.project.map(async value => {
    const path = resolve(value), root = await realpath(path);
    check(dirname(root) !== root && (await lstat(path)).isDirectory(), 'Choose an existing project directory without symlinks.');
    if (args.files) {
      const folder = join(root, args.files);
      check(await realpath(folder) === folder && (await lstat(folder)).isDirectory(),
        'Choose an existing files subfolder without symlinks.');
    }
    return { path, root };
  }));
  args.sources = await Promise.all(args.source.map(async value => {
    const path = resolve(value), stat = await lstat(path);
    check(stat.isDirectory() || stat.isFile() && /(?:\.jsonl?|^(AGENTS|CLAUDE|MEMORY)\.md)$/iu.test(basename(path)),
      'Choose a session directory or a supported source file without symlinks.');
    return { path: await realpath(path), directory: stat.isDirectory() };
  }));
  return args;
}

// Never accept a transcript-supplied path outside the chosen directory. Check
// the opened file against its path again before reading from its descriptor.
async function readText(path, limit) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || await realpath(path) !== path) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.size > limit || info.ino !== actual.ino ||
        info.dev !== actual.dev || await realpath(path) !== path) return;
    const bytes = Buffer.alloc(actual.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}

async function connection(args) {
  const path = resolve(args.connection);
  check((await lstat(path)).isFile(), 'Select a private connection file.');
  const config = JSON.parse(await readText(await realpath(path), 32768));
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
    if ([401, 403].includes(response.status)) throw new SyncError('Access denied. Check your connection, write permission and file access.');
    if (!response.ok) throw new Error();
    return response.json();
  }
  async function post(payload) {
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
    return request('/api/history-sync', 'Bearer ' + bearer, JSON.stringify(payload), 'application/json');
  }
  async function verify() {
    const status = await post({ action: 'status', mode: args.mode });
    check(status.profileId && ['edit', 'write'].includes(status.permission) && (args.mode === 'memories' || status.files === true),
      'Enable write access and grant file access for conversations or files.');
    check(!grant || (status.profileId === grant.profileId && status.connectionId === grant.id && status.permission === grant.permission),
      'The workspace connection has changed. Review this installation.');
  }
  return { verify, post, target: hash(origin, service || bearer) };
}

async function* discover(path, directory) {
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

// Match an explicit checkout without resolving arbitrary metadata against disk.
// Reject a whole session when its declared working directories cross projects.
function projectFor(projects, path, text) {
  const find = cwd => projects.find(p => inside(p.root, cwd) || inside(p.path, cwd));
  if (/\.md$/iu.test(path)) {
    const root = find(path)?.root;
    return root && { root, cwd: dirname(path) };
  }
  if (/\.json$/iu.test(path)) return { exported: true };
  let project, directory;
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { if (i === lines.length - 1) break; return; }
    if (row?.type === 'session_meta' && row.payload?.source?.subagent != null) return;
    const cwd = row?.cwd ?? (['session_meta', 'turn_context'].includes(row?.type) && row.payload?.cwd);
    if (!cwd) continue;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return;
    const match = find(cwd);
    if (!match || project && match !== project) return;
    const actual = inside(match.root, cwd) ? resolve(cwd) : resolve(match.root, relative(match.path, cwd));
    if (!project) directory = actual;
    else if (directory !== actual) directory = null;
    project = match;
  }
  return project && { ...project, cwd: directory };
}

async function attach(file, project, folder) {
  // Exported chats and embedded content are never filesystem authorities.
  const ref = file.ref;
  if (!folder || project.exported || typeof ref !== 'string' || ref.split(/[\\/]/u).includes('..')) return;
  // A relative reference is ambiguous after a working-directory change.
  if (!project.cwd && !isAbsolute(ref)) return;
  const path = resolve(project.cwd || project.root, ref);
  const rel = relative(project.root, path);
  const type = mime.get(extname(rel).toLowerCase());
  if (!type || !inside(join(project.root, folder), path) || !safeFolder(rel) || privateName.test(rel)
      || basename(path) !== file.name || file.name.length > 180) return;
  const text = await readText(path, 64 * 1024).catch(() => undefined);
  if (!text || text.includes('\0') || sensitive(text)) return;
  file.bytes = new TextEncoder().encode(text);
  file.mime = type;
}

async function prepare(args, path, threads, project, prior, started) {
  const seen = { ...prior?.seen };
  const pending = new Set();
  const first = !started;
  const include = args['include-existing'];
  const stats = { baseline: 0, eligible: 0, withheld: 0 };
  for (const thread of threads) {
    if (thread.provider === 'Markdown') thread.key = hash('markdown', project.root, relative(project.root, path));
    let privateTurn = false;
    for (const message of thread.messages) {
      // The browser allows separately reviewed embedded files. The watcher
      // must only use bytes from the explicit, project-relative folder.
      for (const file of message.files) delete file.text;
      const key = hash(thread.provider, thread.key, message.key, message.role, message.text);
      if (message.role === 'user') privateTurn = sensitive(message.text);
      if (seen[key] === 1 || seen[key] === 0 && !include) continue;
      if (!include && (first || message.at && message.at < started)) {
        seen[key] = 0;
        stats.baseline++;
        continue;
      }
      seen[key] = 1;
      if (privateTurn || sensitive(message.text) || sensitive(thread.title)) {
        stats.withheld++;
        continue;
      }
      pending.add(message);
      stats.eligible++;
      if (args.mode === 'files') {
        for (const file of message.files.slice(0, 3)) await attach(file, project, args.files);
      }
    }
  }
  if (!pending.size) return { seen, stats };
  // Include earlier context in local conflict detection, but never send it.
  const plan = planHistory(threads, args.mode);
  for (const [i, thread] of plan.threads.entries()) {
    for (const [j, message] of thread.messages.entries()) {
      message.selected &&= pending.has(threads[i].messages[j]) && args.mode !== 'memories';
      for (const file of message.files) file.selected = message.selected && !file.sensitive && file.available;
    }
  }
  for (const note of plan.notes) {
    const thread = threads[note.thread];
    note.selected &&= pending.has(thread.messages[note.message]);
  }
  for (const link of plan.links) link.selected = false;
  return { seen, stats, plan };
}

async function localReview(args) {
  const dest = join(await realpath(dirname(resolve(args.review))), basename(args.review));
  check((await lstat(dirname(resolve(args.review)))).isDirectory() &&
    !args.sources.some(s => s.directory ? inside(s.path, dest) : s.path === dest) &&
    !args.projects.some(p => inside(p.root, dest)), 'Keep reviews outside projects and source folders.');
  const threads = [], walked = new Set();
  let ignored = 0, size = 0;
  for (const source of args.sources) {
    for await (const file of discover(source.path, source.directory)) {
      if (walked.has(file)) continue;
      walked.add(file);
      const text = await readText(file, 64 * 1024 * 1024).catch(() => undefined);
      if (!text || !projectFor(args.projects, file, text)) { ignored++; continue; }
      let parsed;
      try { parsed = parseHistory(basename(file), text); } catch { ignored++; continue; }
      for (const thread of parsed) {
        for (const m of thread.messages) {
          m.files = [];
          size += m.text.length;
          check(size <= 64 * 1024 * 1024, 'Review fewer sessions at a time.');
        }
        threads.push(thread);
      }
    }
  }
  check(threads.length, 'No readable conversations in the selected projects.');
  const plan = planHistory(threads);
  if (args.model) {
    try {
      const notes = await suggestLocal(plan.threads, { model: args.model, limit: args.limit, existing: plan.notes,
        progress: ({ completed, total }) => console.log('Local model', completed, 'of', total) });
      plan.notes.push(...notes);
    } catch { throw new SyncError('Local classification failed. Check the installed Ollama model or omit --model for rules only.'); }
  }
  const review = reviewFile(plan);
  await writeFile(dest, JSON.stringify(review), { flag: 'wx', mode: 0o600 }).catch(() => {
    throw new SyncError('Choose a new review file in a writable private folder.');
  });
  console.log('Private review ready', JSON.stringify({ ...review.analytics, ignored, suggestions: review.items.length,
    model: review.items.filter(n => n.model).length, redacted: review.items.filter(n => n.redacted).length }));
}

async function run(args) {
  if (args.review) return localReview(args);
  const client = await connection(args);
  const scope = hash('history-sync-v1', client.target, args.projects.map(p => p.root).sort(),
    args.sources.map(s => s.path).sort(), args.mode, args.files);
  const folder = join(homedir(), '.memrize', 'history-sync');
  const path = join(folder, scope + '.json');
  let state = { files: {} };
  try {
    state = JSON.parse(await readFile(path, 'utf8'));
    check(state.files && Number.isSafeInteger(state.started), 'Invalid sync checkpoint.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (args.apply) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    check((await lstat(folder)).isDirectory(), 'Use a private sync folder.');
  }
  let checked = 0;
  async function scan() {
    const started = Date.now();
    if (args.apply && started - checked > 86400000) {
      await client.verify();
      checked = started;
    }
    const counts = { baseline: 0, eligible: 0, withheld: 0, ignored: 0, notes: 0, messages: 0, files: 0, skipped: 0 };
    const walked = new Set();
    const updates = {};
    for (const source of args.sources) {
      for await (const file of discover(source.path, source.directory)) {
        if (walked.has(file)) continue;
        walked.add(file);
        const id = hash(file);
        const prior = args.reprocess ? undefined : state.files[id];
        const stat = await lstat(file);
        const stamp = hash(stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size, !!args['include-existing']);
        if (prior?.stamp === stamp) continue;
        const text = await readText(file, 64 * 1024 * 1024).catch(() => undefined);
        const project = text && projectFor(args.projects, file, text);
        let threads;
        if (project) {
          try { threads = parseHistory(basename(file), text); }
          catch { /* A partially written session can be retried when it changes. */ }
        }
        if (!threads) {
          counts.ignored++;
          if (text !== undefined) updates[id] = { stamp, seen: prior?.seen ?? {} };
          continue;
        }
        const { plan, seen, stats } = await prepare(args, file, threads, project, prior, state.started);
        for (const key of Object.keys(stats)) counts[key] += stats[key];
        if (plan) {
          if (args.apply) {
            const result = await applyHistory(plan, client.post, { sync: true });
            for (const key of ['notes', 'messages', 'files', 'skipped']) counts[key] += result[key] || 0;
          } else {
            counts.notes += plan.notes.filter(n => n.selected).length;
            for (const thread of plan.threads) for (const message of thread.messages) {
              if (message.selected) counts.messages++;
              counts.files += message.files.filter(f => f.selected).length;
            }
          }
        }
        updates[id] = { stamp, seen };
      }
    }
    const changed = !state.started || Object.keys(updates).length > 0;
    if (args.apply && changed && !args.reprocess) {
      const next = { started: state.started || started, files: { ...state.files, ...updates } };
      const temp = path + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
      state = next;
    }
    if (changed || !args.watch) console.log(args.apply ? 'Sync complete' : 'Offline preview', JSON.stringify(counts));
  }
  do {
    try { await scan(); }
    catch (error) {
      if (error instanceof SyncError || !args.watch) throw error;
      console.error('Sync incomplete. Retrying after the next interval.');
    }
    if (args.watch) await delay(args.interval * 1000);
  } while (args.watch);
}

try {
  const args = await options();
  if (args) await run(args);
  else console.log(help);
} catch (error) {
  // Never print source paths, provider payloads, auth headers or stored text.
  console.error(error instanceof SyncError ? error.message :
    'Sync incomplete. Check the selected paths, permissions, connection and profile quotas. Retry to resume.');
  process.exitCode = 1;
}
