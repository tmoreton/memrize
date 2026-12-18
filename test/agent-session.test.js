import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { Store } from '../src/store.js';

function python(file, args, input = '', env = {}) {
  const child = spawn('python3', ['-I', file, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let out = '', error = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { error += chunk; });
  child.stdin.end(input);
  return once(child, 'close').then(([code]) => ({ code, out, error }));
}

async function verifySession(t, client, fallback = false) {
  const store = new Store(':memory:');
  const server = createApp(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const dir = await mkdtemp(join(tmpdir(), 'memrize-session-test-'));
  t.after(async () => { await new Promise(done => server.close(done)); store.close(); await rm(dir, { recursive: true, force: true }); });
  const now = Date.now(), invite = token(), cookie = token(), account = 'session@example.test';
  store.initialInvite(account, digest(invite), now, now + 60_000);
  const user = store.acceptInvite(digest(invite), 'unused', digest(cookie), now, now + 60_000);
  const work = store.profiles(user.id).find(p => p.name === 'Work');
  const note = store.createMemory(work.id, { title: 'First handoff', body: 'Use the blue tent.', kind: 'Note' }, 'user', account, now);
  const bootstrap = join(dir, 'download.py');
  await writeFile(bootstrap, await (await fetch(origin + '/connect.py')).text());
  const start = await python(bootstrap, [client, ...(fallback ? [] : ['--session']), '--begin', '--account', account, '--profile', 'Work', '--access', 'read'],
    '', fallback ? { HOME: dir, CODEX_HOME: bootstrap } : {});
  assert.equal(start.code, 0, start.error);
  const helper = /^python3 -I (\/tmp\/memrize-session-[\w-]+\/connect\.py) finish$/mu.exec(start.out)?.[1];
  assert.ok(helper);
  t.after(() => rm(dirname(helper), { recursive: true, force: true }));
  assert.equal((await stat(dirname(helper))).mode & 0o777, 0o700);
  assert.equal((await stat(join(dirname(helper), 'state.json'))).mode & 0o777, 0o600);
  const fragment = start.out.match(/#agent=(\S+)/u)[1];
  const req = JSON.parse(decodeURIComponent(fragment));
  assert.equal(req.session, true);
  assert.equal(req.client, client);
  assert.match(start.out, /This chat only · 1 hour/u);
  const pending = JSON.parse(await readFile(join(dirname(helper), 'state.json'), 'utf8'));
  assert.equal(start.out.includes(pending.proof), false);
  assert.equal((await python(helper, ['finish'])).code, 1);
  const approval = { id: req.id, hash: req.hash, client: req.client, deadline: req.deadline, account,
    profileId: work.id, requestedProfile: 'Work', permission: 'read', session: true };
  const response = await fetch(origin + '/api/agent-setup/approve', { method: 'POST',
    headers: { Cookie: 'memory_session=' + cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(approval) });
  assert.equal(response.status, 204);
  const grant = store.grant(digest('mem_' + pending.proof), Date.now());
  assert.equal(grant.expiresAt - grant.createdAt, 3_600_000);
  assert.equal(store.grant(digest('mem_' + pending.proof), grant.expiresAt), undefined);
  const ready = await python(helper, ['finish']);
  assert.equal(ready.code, 0, ready.error);
  assert.match(ready.out, /Verified search_memory in Work \(read access\)/u);
  assert.match(ready.out, /This chat only · expires .* UTC/u);
  assert.match((await python(helper, ['test-preference'], 'I prefer dark mode.')).out, /Skipped/u);
  const listing = await python(helper, ['tools']);
  assert.equal(listing.code, 0, listing.error);
  assert.ok(JSON.parse(listing.out).some(tool => tool.name === 'get_memory'));
  const opened = await python(helper, ['call', 'get_memory'], JSON.stringify({ id: note.id }));
  assert.equal(opened.code, 0, opened.error);
  assert.ok(opened.out.includes(note.body));
  assert.equal((await python(helper, ['call', 'remember'], '{}')).code, 1);
  store.revokeGrant(user.id, req.id, Date.now());
  assert.notEqual((await python(helper, ['call', 'get_memory'], JSON.stringify({ id: note.id }))).code, 0);
  assert.equal((await python(helper, ['close'])).code, 0);
  await assert.rejects(stat(dirname(helper)), { code: 'ENOENT' });
}

test('a temporary Codex helper resumes in the same chat and enforces scope', t => verifySession(t, 'codex'));
test('a generic shell completes temporary MCP setup without a native client', t => verifySession(t, 'agent'));
test('unwritable native settings offer a session before approval', t => verifySession(t, 'codex', true));
