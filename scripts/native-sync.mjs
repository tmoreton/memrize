// Installed with connect.py. Only the fixed local session roots below can
// supply history. No URL, scope, working directory or project label can
// direct a filesystem read. Never print errors containing local data.
import { createHmac, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectionLifetime, hasThreads, helperVersion, includesThread, projectLimit, providers, validProjects } from '../public/capture-scope.js';
import { isCodexAgentSession, parseHistory, sensitive } from '../public/history-read.js';
import { check, discover, hash, privateText, readText, SyncError, syncClient } from './sync-client.mjs';

const home = homedir();
const codex = process.env.CODEX_HOME || join(home, '.codex');
const claude = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const roots = [
  ['Codex', join(codex, 'sessions')], ['Codex', join(codex, 'archived_sessions')],
  ['Claude Code', join(claude, 'projects')],
];
const limit = 64 * 1024 * 1024;

async function* sessions(scope) {
  for (const [provider, path] of roots) {
    if (scope && !hasThreads(scope[provider]) || !isAbsolute(path)) continue;
    try {
      if (!(await lstat(path)).isDirectory()) continue;
      // Normalize OS aliases such as /var on macOS. Never follow links
      // within a provider's session tree.
      for await (const file of discover(await realpath(path), true)) yield { provider, file };
    } catch (error) {
      if (error.code !== 'ENOENT') yield { provider };
    }
  }
}

function projectFor(text, provider, salt, projects) {
  let cwd;
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { if (i === lines.length - 1) break; return; }
    if (!row || typeof row !== 'object' || row.isSidechain || isCodexAgentSession(row)) return;
    const metadata = ['session_meta', 'turn_context'].includes(row.type) && row.payload;
    const value = row.cwd ?? metadata?.cwd;
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || !isAbsolute(value) || /[\p{C}]/u.test(value) || value.split('/').includes('..')) return;
    const directory = resolve(value);
    if (cwd !== undefined && cwd !== directory) return; // Mixed projects.
    cwd = directory;
  }
  if (!cwd || cwd === home || cwd === '/' ||
      provider === 'Codex' && cwd.startsWith(join(home, 'Documents', 'Codex') + '/') &&
      /^\d{4}-\d{2}-\d{2}\//u.test(cwd.slice(join(home, 'Documents', 'Codex').length + 1))) return null;
  const id = createHmac('sha256', salt).update(JSON.stringify([provider, cwd])).digest('hex').slice(0, 24);
  if (projects.size < projectLimit && !projects.has(id)) {
    const name = basename(cwd).trim();
    const project = { id, provider, name };
    if (!validProjects([project]) || sensitive(name)) project.name = 'Project ' + id.slice(0, 6);
    projects.set(id, project);
  }
  return id;
}

// A bounded metadata preview for the approval picker. Only short labels
// and per-installation IDs leave the machine, never paths or messages.
async function catalog(salt) {
  const projects = new Map();
  for await (const { provider, file } of sessions()) {
    if (!file) continue;
    const text = await readText(file, limit, false, true).catch(() => undefined);
    if (text) projectFor(text, provider, salt, projects);
    if (projects.size >= projectLimit) break;
  }
  return [...projects.values()];
}

const counts = () => ({ baseline: 0, withheld: 0, excluded: 0, ignored: 0, queued: 0, duplicates: 0 });

async function scan(config, state, status, post) {
  const { scope, revision, since } = status;
  const totals = state.counts;
  const projects = new Map(state.projects.map(p => [p.id, p]));
  // Bound both the backlog and the work per pass. Each successful chunk
  // has a server receipt, including when the process exits before rename.
  let room = Math.min(60 - status.pending, 40);
  let changed = false, retryFiles = false;
  for await (const { provider, file } of sessions(scope)) {
    if (room <= 0) break;
    if (!file) { retryFiles = true; continue; }
    const id = hash(file);
    const info = await lstat(file).catch(() => null);
    if (!info) continue;
    const stamp = hash(info.ino, info.size, info.mtimeMs, info.ctimeMs);
    const previous = state.files[id];
    if (previous?.excluded || previous?.stamp === stamp) continue;
    changed = true;
    let text;
    try { text = await readText(file, limit); }
    catch (error) {
      if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') {
        retryFiles = true;
        continue;
      }
    }
    const project = text ? projectFor(text, provider, config.salt, projects) : undefined;
    let thread, excluded = false;
    if (project !== undefined && includesThread(scope[provider], project)) {
      try { [thread] = parseHistory(basename(file), text, () => { excluded = true; }); }
      catch { /* Unsupported or still being written. */ }
    }
    if (excluded) {
      // Do not upload the directive or any other pending turns from this chat.
      totals.excluded++;
      state.files[id] = { stamp, excluded: true };
      continue;
    }
    if (!thread || thread.provider !== provider) {
      if (project !== undefined && !includesThread(scope[provider], project)) totals.excluded++;
      else totals.ignored++;
      state.files[id] = { stamp };
      continue;
    }
    const key = hash(provider, thread.key);
    const seen = new Set(previous?.seen);
    const pending = [];
    for (const message of thread.messages) {
      const { role, text, at } = message;
      if (role !== 'user') continue;
      const receipt = hash(key, message.key, role, 0, text);
      if (seen.has(receipt)) continue;
      if (since && (!at || at < since)) totals.baseline++;
      else if (text.length > 8000 || sensitive(text) || sensitive(thread.title)) totals.withheld++;
      else {
        pending.push({ key: receipt, text, at });
        continue;
      }
      seen.add(receipt);
    }
    while (pending.length && room > 0) {
      const messages = pending.splice(0, Math.min(room, 20));
      const { added } = await post({ action: 'inbox', provider, project, revision, key, messages });
      totals.queued += added;
      totals.duplicates += messages.length - added;
      for (const m of messages) seen.add(m.key);
      room -= messages.length;
    }
    state.files[id] = { stamp: pending.length ? null : stamp, seen: [...seen] };
  }
  state.projects = [...projects.values()];
  return { changed, retryFiles };
}

async function run(file, watch, login) {
  const config = JSON.parse(await privateText(file, 32768));
  const client = await syncClient(file, true);
  const post = async body => {
    try { return await client.post('/api/history-sync', body); }
    catch (error) {
      // File access can be switched off between the status check and
      // upload. Recheck on the next tick. A denied status ends the watcher.
      if (error instanceof SyncError && body.action !== 'capture-status') throw new Error();
      throw error;
    }
  };
  const path = join(dirname(file), 'checkpoint.json');
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    // Rebuild an interrupted checkpoint under the current server scope.
    // Stable server receipts prevent replaying previously submitted messages.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  // A valid JSON document can still be a partial or outdated checkpoint.
  // Rebuild only local cursors. Server-side receipts continue to deduplicate.
  if (state && (!validProjects(state.projects) || !state.files || typeof state.files !== 'object' ||
      Array.isArray(state.files) || !Object.keys(counts()).every(key =>
        Number.isSafeInteger(state.counts?.[key]) && state.counts[key] >= 0) ||
      !Object.values(state.files).every(row => row && (row.stamp === null || typeof row.stamp === 'string') &&
        (row.seen === undefined || Array.isArray(row.seen) && row.seen.every(key => typeof key === 'string'))))) state = undefined;
  let heartbeat = 0, retry = 0, issue = null, failures = 0;
  async function tick() {
    const status = await post({ action: 'capture-status' });
    if (login && !status.resumeAtLogin) return false;
    check(status.connectionId === config.id && status.profileId === config.profileId && providers.every(p => status.scope?.[p]),
      'Check capture settings.');
    if (!status.active) return;
    const { revision, since } = status;
    const reset = state?.revision !== revision || state.since !== since;
    if (reset) {
      state = { revision, since, files: {}, counts: counts(), projects: [] };
      retry = 0;
      issue = null;
    }
    const report = () => post({ action: 'capture-report', projects: state.projects, revision, counts: state.counts, issue,
      version: helperVersion, loginInstalled: !!config.loginInstalled });
    const before = state.counts.queued;
    const { changed, retryFiles } = await scan(config, state, status, post);
    if (changed || reset) {
      const temp = path + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
    }
    const pending = status.pending || state.counts.queued > before;
    if ((!pending || issue === 'sync') && issue && !retryFiles) {
      issue = null;
      retry = heartbeat = 0;
    }
    if (retryFiles && !issue) issue = 'sync';
    if (changed || reset || Date.now() >= heartbeat) {
      await report();
      heartbeat = Date.now() + 300000;
    }
    if (pending && Date.now() >= retry) {
      const result = await post({ action: 'capture-process', revision });
      const previous = issue;
      issue = result.issue ?? (retryFiles ? 'sync' : null);
      if (result.issue) retry = Date.now() + 300000;
      if (previous !== issue) await report();
    }
  }
  do {
    if (['expired', 'revoked'].includes(connectionLifetime(config)) || !(await lstat(file).catch(() => null))?.isFile()) return;
    try {
      if (await tick() === false) return;
      failures = 0;
    }
    catch (error) {
      if (watch && error instanceof SyncError) { process.exitCode = 3; return; }
      if (error instanceof SyncError || !watch) throw error;
      failures++;
      heartbeat = 0;
      issue = 'sync';
    }
    if (watch) await delay(failures ? Math.min(120000, 3000 * 2 ** Math.min(failures - 1, 6)) : 30000);
  } while (watch);
}

try {
  const [mode, path] = process.argv.slice(2);
  if (mode === '--catalog') {
    let salt = '';
    for await (const chunk of process.stdin) salt += chunk;
    salt = salt.trim();
    check(salt.length >= 32, 'Missing setup key.');
    process.stdout.write(JSON.stringify(await catalog(salt)));
  } else if (['--watch', '--once', '--login'].includes(mode) && path) await run(path, mode !== '--once', mode === '--login');
  else throw new Error();
} catch {
  console.error('Inbox sync stopped. Check the connection in Memrize.');
  process.exitCode = 1;
}
