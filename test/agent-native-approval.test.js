import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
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
import json, pathlib, sys
path = pathlib.Path.home() / ".claude.json"
settings = json.loads(path.read_text()) if path.exists() else {"mcpServers":{}}
command, name = sys.argv[2:4]
if command == "add-json":
    settings["mcpServers"][name] = json.loads(sys.argv[4])
    path.write_text(json.dumps(settings))
elif command == "get" and name in settings["mcpServers"]:
    print("Connected")
else:
    sys.exit(1)
`, { mode: 0o700 });
  const options = ['claude', '--profile', 'Work', '--access', 'write'];
  async function run(args, onApproval) {
    const child = spawn('python3', ['-I', bootstrap, ...options, ...args], {
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, PATH: dir + ':' + process.env.PATH, BROWSER: '/usr/bin/true %s' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
  return { run, approve, account, installed, legacyCache, store };
}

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
