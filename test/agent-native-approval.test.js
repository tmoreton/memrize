import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { organizer } from '../src/consolidation.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { Store } from '../src/store.js';

async function nativeSetup(t) {
  const store = new Store(':memory:');
  const server = createApp(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const dir = await mkdtemp(join(tmpdir(), 'memrize-native-approval-'));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const bootstrap = join(dir, 'connect.py');
  await writeFile(bootstrap, await (await fetch(origin + '/connect.py')).text());
  // The application and MCP requests are real. Only the native settings writer is replaced.
  await writeFile(join(dir, 'claude'), `#!/usr/bin/env python3
import json, os, pathlib, sys
path = pathlib.Path.home() / ".claude.json"
settings = json.loads(path.read_text()) if path.exists() else {"mcpServers":{}}
command, name = sys.argv[2:4]
if command == "add-json":
    if name in settings["mcpServers"]:
        sys.exit(1)
    settings["mcpServers"][name] = json.loads(sys.argv[4])
    path.write_text(json.dumps(settings))
elif command == "remove":
    del settings["mcpServers"][name]
    path.write_text(json.dumps(settings))
elif command == "get" and name in settings["mcpServers"]:
    if os.environ.get("FAIL_VERIFY"):
        sys.exit(1)
    print("Connected")
else:
    sys.exit(1)
`, { mode: 0o700 });
  const options = ['claude', '--profile', 'Work', '--access', 'write'];
  async function run(args, onApproval, { input = '', env = {}, file = bootstrap } = {}) {
    const child = spawn('python3', ['-I', file, ...options, ...args], {
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, PATH: dir + ':' + process.env.PATH, BROWSER: '/usr/bin/true %s', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(input);
    const done = once(child, 'close');
    let output = '', error = '', request;
    child.stderr.setEncoding('utf8').on('data', data => { error += data; });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        output += line + '\n';
        if (line.startsWith(origin + '/connect#agent=')) {
          request = JSON.parse(decodeURIComponent(new URL(line).hash.slice(7)));
          if (onApproval) await onApproval(request);
        }
      }
    } finally {
      if (child.exitCode === null && child.stdout.destroyed === false) child.kill();
    }
    const [code] = await done;
    return { code, output, error, request };
  }
  const now = Date.now();
  function account(email) {
    const invite = token(), cookie = token();
    store.invite(email, digest(invite), now, now + 60_000);
    const user = store.acceptInvite(digest(invite), 'unused', digest(cookie), now, now + 60_000);
    const profile = store.profiles(user.id).find(p => p.name === 'Work');
    return { id: user.id, email, cookie, profile };
  }
  async function approve(request, user, permission, autoSave) {
    const res = await fetch(origin + '/api/agent-setup/approve', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'memory_session=' + user.cookie, Origin: origin },
      body: JSON.stringify({ client: request.client, id: request.id, hash: request.hash, deadline: request.deadline,
        account: request.account, requestedProfile: request.profile, profileId: user.profile.id, permission, autoSave }),
    });
    assert.equal(res.status, 204);
  }
  async function installed(request) {
    const config = JSON.parse(await readFile(join(dir, '.claude.json'), 'utf8'));
    const name = 'memory-' + request.id.replaceAll('-', '').slice(0, 16);
    const credential = config.mcpServers[name].headers.Authorization.slice(7);
    return store.grant(digest(credential), Date.now());
  }
  async function legacyCache(request, email) {
    const identity = [origin, 'claude', 'Work', 'write', email];
    // Match the previous Python installer's json.dumps(identity) cache key and record.
    const hash = digest('[' + identity.map(value => JSON.stringify(value)).join(', ') + ']');
    const devices = join(dir, '.memrize', 'devices');
    const path = join(devices, 'request-' + request.id + '.json');
    const { id, token: credential, proof, deadline } = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(join(devices, 'setup-' + hash + '.json'), JSON.stringify({ id, token: credential, proof, deadline }), { mode: 0o600 });
    if (proof) await rm(path);
  }
  return { run, approve, account, installed, legacyCache, store, dir, origin };
}

test('the agent can wait on one request and verify access and an optional preference without copying credentials', async t => {
  const { run, approve, account, store, dir, origin } = await nativeSetup(t);
  const user = account('wait@example.test');
  const { request, output } = await run(['--begin']);
  assert.ok(output.includes('across chats on this computer · 30 days'));
  assert.ok(output.includes(request.hash.slice(0, 8).toUpperCase()));
  const file = output.match(/^python3 -I (.+\.py) claude /mu)?.[1];
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const resume = ['--resume', request.id];
  const opener = join(dir, 'browser');
  await writeFile(opener, `#!/usr/bin/env python3
import pathlib, sys
pathlib.Path.home().joinpath("opened").write_text(sys.argv[1])
`, { mode: 0o700 });
  const result = await run([...resume, '--wait'], async matching => {
    assert.deepEqual(matching, request);
    await approve(request, user, 'write');
  }, { env: { BROWSER: opener + ' %s' }, file });
  assert.equal(result.code, 0, result.error);
  assert.equal(await readFile(join(dir, 'opened'), 'utf8'), output.split('\n').find(line => line.startsWith(origin)));
  assert.match(result.output, /Look up and save memories · Auto-save on/u);
  assert.match(result.output, /expires .+ UTC/u);
  assert.doesNotMatch(result.output, /mem_[\w-]{43}/u);
  assert.equal(store.grants(user.id).length, 1);
  assert.ok(store.grants(user.id)[0].lastSearchAt);
  const memories = () => store.listMemories(user.profile.id, { limit: 10, offset: 0 }).items;
  assert.equal(memories().length, 0);
  for (const [input, expected] of [
    ['I prefer dark mode.', 'Saved and recalled in Work'],
    ['I prefer dark mode.', 'Already saved and recalled'],
    ['I prefer light mode.', 'Needs review'],
    ['Maybe some other time.', 'Skipped'],
  ]) {
    const trial = await run([...resume, '--test-preference'], null, { input });
    assert.equal(trial.code, 0, trial.error);
    assert.ok(trial.output.startsWith(expected));
    assert.ok(!trial.output.includes(input));
  }
  assert.equal(memories().length, 1);
  assert.equal(store.grants(user.id)[0].lastLookupId, memories()[0].id);
  await organizer(store, user.profile.id, { action: 'settings', enabled: true, model: false, retentionDays: 7 });
  const pending = await run([...resume, '--test-preference'], null, { input: 'I prefer Python.' });
  assert.match(pending.output, /^Needs review.*Organizer/u);
  assert.equal(memories().length, 1);
});

test('only retire an unchanged installation after a verified native upgrade, even on retry', async t => {
  const { run, approve, account, installed, dir } = await nativeSetup(t);
  const user = account('upgrade@example.test');
  const config = join(dir, '.claude.json');
  const read = async () => JSON.parse(await readFile(config, 'utf8'));
  const unrelated = { type: 'http', url: 'https://other.example.test' };
  await writeFile(config, JSON.stringify({ mcpServers: { unrelated }, custom: true }));
  const first = (await run(['--begin'])).request;
  await approve(first, user, 'read');
  const resume = request => ['--resume', request.id];
  assert.equal((await run(resume(first))).code, 0);
  assert.match((await run([...resume(first), '--test-preference'], null, { input: 'I prefer dark mode.' })).output, /Skipped/u);
  const second = (await run(['--begin'])).request;
  await approve(second, user, 'write', false);
  assert.equal((await run(resume(second), null, { env: { FAIL_VERIFY: '1' } })).code, 1);
  assert.equal((await installed(first)).permission, 'read');
  const upgraded = await run(resume(second));
  assert.equal(upgraded.code, 0, upgraded.error);
  assert.match(upgraded.output, /Auto-save off/u);
  assert.equal((await installed(second)).permission, 'write');
  const explicit = await run([...resume(second), '--test-preference'], null, { input: 'I prefer dark mode.' });
  assert.match(explicit.output, /^Saved and recalled in Work/u);
  assert.equal((await run(resume(first))).code, 1);
  assert.equal((await run(resume(second))).code, 0);
  const settings = await read();
  assert.equal(settings.custom, true);
  assert.equal(Object.keys(settings.mcpServers).length, 2);
  assert.deepEqual(settings.mcpServers.unrelated, unrelated);
  const name = 'memory-' + second.id.replaceAll('-', '').slice(0, 16);
  settings.mcpServers[name].headers.extra = 'user-defined';
  await writeFile(config, JSON.stringify(settings));
  const third = (await run(['--access', 'edit', '--begin'])).request;
  await approve(third, user, 'edit');
  assert.equal((await run(['--access', 'edit', ...resume(third)])).code, 0);
  assert.deepEqual((await read()).mcpServers[name], settings.mcpServers[name]);
});

test('direct approvals default auto-save on for writable grants and preserve each choice', async t => {
  const { approve, account, store } = await nativeSetup(t);
  const user = account('approval@example.test');
  for (const [permission, autoSave, expected] of [
    ['write', undefined, true], ['edit', undefined, true], ['write', true, true], ['write', false, false], ['read', true, false],
  ]) {
    const request = { client: 'claude', id: randomUUID(), hash: digest(token()), deadline: Date.now() + 900_000 };
    await approve(request, user, permission, autoSave);
    const grant = store.grant(request.hash, Date.now());
    assert.equal(grant.permission, permission);
    assert.equal(grant.autoSave, Number(expected), `${permission} with autoSave=${autoSave}`);
  }
});

test('native setups without a named account require their own approval and can finish out of order', async t => {
  const { run, approve, account, installed, legacyCache } = await nativeSetup(t);
  const a = account('a@example.test'), b = account('b@example.test');
  const first = await run(['--begin']), second = await run(['--begin']);
  assert.notEqual(first.request.id, second.request.id);
  assert.ok(first.output.includes('--resume ' + first.request.id));
  assert.equal((await run(['--resume', first.request.id])).code, 1);
  assert.equal((await run(['--account', b.email, '--resume', first.request.id])).code, 1);
  await approve(second.request, b, 'write');
  assert.equal((await run(['--resume', second.request.id])).code, 0);
  await approve(first.request, a, 'write');
  const finished = await run(['--resume', first.request.id]);
  assert.equal(finished.code, 0, finished.error);
  assert.ok(finished.output.includes('memory-' + first.request.id.replaceAll('-', '').slice(0, 16)));
  assert.equal((await installed(first.request)).userId, a.id);
  assert.equal((await installed(second.request)).userId, b.id);
  await legacyCache(first.request, null);
  const next = await run(['--begin']);
  assert.notEqual(next.request.id, first.request.id);
  const interactive = await run([], req => approve(req, b, 'write'));
  assert.equal(interactive.code, 0, interactive.error);
  assert.equal((await installed(interactive.request)).userId, b.id);
  assert.equal((await installed(first.request)).userId, a.id);
});

test('an explicitly named account can request higher access, reuse it, and recover from a revoked grant', async t => {
  const { run, approve, account, installed, legacyCache, store } = await nativeSetup(t);
  const user = account('pinned@example.test');
  const pinned = ['--account', user.email];
  const limited = await run([...pinned, '--begin']);
  await approve(limited.request, user, 'read');
  const first = await run([...pinned, '--resume', limited.request.id]);
  assert.equal(first.code, 0, first.error);
  assert.match(first.output, /approved read access.*request write access/u);
  assert.equal((await installed(limited.request)).permission, 'read');
  await legacyCache(limited.request, user.email);
  const upgrade = await run([...pinned, '--begin']);
  assert.notEqual(upgrade.request.id, limited.request.id);
  assert.equal((await installed(limited.request)).permission, 'read');
  await approve(upgrade.request, user, 'write');
  assert.equal((await run([...pinned, '--resume', upgrade.request.id])).code, 0);
  assert.equal((await installed(upgrade.request)).permission, 'write');
  assert.match((await run([...pinned, '--resume', limited.request.id])).output, /approved read access/u);
  const reused = await run([...pinned, '--begin']);
  assert.equal(reused.code, 0, reused.error);
  assert.equal(reused.request, undefined);
  assert.ok(reused.output.includes('Connected account: ' + user.email));
  assert.ok(reused.output.includes('memory-' + upgrade.request.id.replaceAll('-', '').slice(0, 16)));
  store.revokeGrant(user.id, upgrade.request.id, Date.now());
  const replacement = await run([...pinned, '--begin']);
  assert.notEqual(replacement.request.id, upgrade.request.id);
  assert.equal((await run([...pinned, '--resume', upgrade.request.id])).code, 1);
  await legacyCache(replacement.request, user.email);
  await approve(replacement.request, user, 'write');
  assert.equal((await run(pinned)).code, 0);
  assert.equal((await installed(replacement.request)).userId, user.id);
});
