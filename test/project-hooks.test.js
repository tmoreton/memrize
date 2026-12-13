import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { token, digest, INVITE_MS } from '../src/security.js';
import { agentScript } from '../src/agent-scripts.js';
import { projectRequest, projectSetup, recallTestPrompt } from '../public/setup.js';

test('project approval installs both native hook configurations and scopes actual MCP reads and writes to the linked checkout', { timeout: 45000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memrize-project-'));
  const store = new Store(':memory:');
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const key = token();
  store.initialInvite('owner@example.test', digest(key), Date.now(), Date.now() + INVITE_MS);
  const joinResponse = await fetch(origin + '/api/invitations/accept', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: key, password: 'a-fixture-password' }) });
  const { user } = await joinResponse.json();
  const cookie = joinResponse.headers.getSetCookie()[0].split(';')[0];
  const work = store.profiles(user.id).find(p => p.name === 'Work');
  const repo = join(dir, 'project with spaces'), unrelated = join(dir, 'other'), bin = join(dir, 'bin');
  for (const cwd of [repo, unrelated]) execFileSync('git', ['init', '-q', cwd]);
  await mkdir(bin);
  for (const name of ['codex', 'claude', 'browser']) {
    await writeFile(join(bin, name), '#!/bin/sh\nexit 0\n');
    await chmod(join(bin, name), 0o700);
  }
  await mkdir(join(repo, '.claude'));
  await writeFile(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ env: { EXISTING: 'ok' } }));
  const env = { ...process.env, HOME: dir, BROWSER: join(bin, 'browser'), CODEX_HOME: join(dir, '.codex'),
    CLAUDE_CONFIG_DIR: join(dir, '.claude'), PATH: bin + ':' + process.env.PATH };
  env.STASH_DATA_ROOT = join(dir, 'stash-data');
  env.STASH_CONTROL_ROOT = join(dir, 'control');
  t.after(() => { try { execFileSync('stash', ['daemon','stop'], { env, stdio: 'ignore' }); } catch {} });
  await mkdir(env.CLAUDE_CONFIG_DIR);
  await writeFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ language: 'English' }));
  const { command, prompt } = projectSetup(user.id, work.id, origin);
  assert.ok(prompt.includes(command));
  const noProject = spawn('sh', ['-c', command], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const noProjectExit = once(noProject, 'close');
  let message = '';
  for await (const data of noProject.stderr) message += data;
  assert.equal((await noProjectExit)[0], 1);
  assert.match(message, /Terminal to choose its folder/u);
  // Exercise the copied shell command from a fresh Terminal, including a dragged folder.
  const terminal = [
    'import os, pty, subprocess, sys',
    'master, keyboard = pty.openpty()',
    'os.write(master, sys.argv[1].encode())',
    'sys.exit(subprocess.run(["sh", "-c", sys.argv[2]], stdin=keyboard).returncode)',
  ].join('\n');
  const typed = 'missing-repo\n' + repo.replaceAll(' ', '\\ ') + '\n';
  const proc = spawn('python3', ['-c', terminal, typed, command], { env, cwd: dir });
  t.after(() => proc.kill());
  const finished = once(proc, 'close');
  let output = '', errors = '';
  proc.stderr.on('data', data => { errors += data; });
  proc.stdout.on('data', data => { output += data; });
  const deadline = Date.now() + 6000;
  while (!output.includes('#project=') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40));
  const fragment = output.split('#project=')[1]?.split('\n')[0];
  assert.ok(fragment, errors || output);
  assert.match(output, /outside a Git checkout/u);
  const req = projectRequest('#project=' + fragment);
  assert.deepEqual(req.agents.map(a => a.client), ['codex', 'claude']);
  const body = { ...req, agents: req.agents.map(a => ({ ...a, permission: a.client === 'claude' ? 'edit' : 'read' })) };
  function approve(data, requestOrigin = origin) {
    return fetch(origin + '/api/project-approval', { method: 'POST',
      headers: { Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  }
  assert.equal((await approve(body, 'https://other.test')).status, 403);
  assert.equal((await approve({ ...body, owner: work.id })).status, 403);
  assert.equal((await approve({ ...body, deadline: Date.now() - 1 })).status, 410);
  assert.equal((await approve(body)).status, 204);
  assert.equal((await approve(body)).status, 409);
  assert.equal((await finished)[0], 0, errors + output);
  assert.match(output, /Verified profile search for Codex, Claude Code/u);
  assert.equal(store.listMemories(work.id, { query: 'Connection test', limit: 10, offset: 0 }).items.length, 0);
  const again = spawn('sh', ['-c', command], { env, cwd: repo });
  const repeated = once(again, 'close');
  let rerun = '';
  for await (const data of again.stdout) rerun += data;
  assert.equal((await repeated)[0], 0);
  assert.match(rerun, /Verified profile search/u);
  assert.doesNotMatch(rerun, /#project=/u);
  assert.equal(store.grants(user.id).length, 2);
  const settings = JSON.parse(await readFile(join(env.CODEX_HOME, 'hooks.json'), 'utf8'));
  assert.equal(settings.hooks.UserPromptSubmit.length, 1);
  if (process.env.MEMRIZE_REQUIRE_NATIVE_TEST) {
    assert.match(rerun, /Codex Stash mount: memrize-[a-f0-9]+/u);
    assert.match(rerun, /Claude Code Stash mount: memrize-[a-f0-9]+/u);
    assert.equal(settings.hooks.SessionStart.length, 1);
    const otherProject = join(dir, 'single-agent');
    await mkdir(otherProject);
    const bindingRoot = join(dir, '.memrize', 'projects');
    const binding = JSON.parse(await readFile(join(bindingRoot, (await readdir(bindingRoot)).find(n => n.endsWith('.json'))), 'utf8'));
    const helper = (await agentScript('stash-client.py', origin)).split('if __name__ == "__main__":')[0];
    const script = helper + '\nprint(stash_mount(json.load(sys.stdin),sys.argv[1],["codex"]))';
    const native = spawn('python3', ['-I', '-c', script, otherProject], { env });
    const done = once(native, 'close');
    let error = '';
    native.stderr.on('data', chunk => { error += chunk; });
    native.stdin.end(JSON.stringify(binding.agents.codex));
    assert.equal((await done)[0], 0, error);
    assert.match(await readFile(join(otherProject, '.codex', 'config.toml'), 'utf8'), /stash/u);
    assert.match(await readFile(join(otherProject, 'AGENTS.md'), 'utf8'), /BEGIN strands-stash/u);
  }
  const localSettings = JSON.parse(await readFile(join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(localSettings.env, { EXISTING: 'ok', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' });
  async function hook(agent, prompt, cwd = repo) {
    const config = agent === 'codex' ? join(env.CODEX_HOME, 'hooks.json') : join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    const settings = JSON.parse(await readFile(config, 'utf8'));
    if (agent === 'claude') assert.equal(settings.language, 'English');
    const child = spawn('/bin/sh', ['-c', settings.hooks.UserPromptSubmit[0].hooks[0].command], { env, cwd });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify({ cwd, prompt, hook_event_name: 'UserPromptSubmit' }));
    let out = '';
    for await (const data of child.stdout) out += data;
    assert.equal((await done)[0], 0);
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  }
  const sample = await (await fetch(origin + '/api/profiles/' + work.id + '/recall-sample', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
  })).json();
  assert.match(output, /Test memory/u);
  assert.match(await hook('codex', sample.question), /Trailhead/u);
  const access = await (await fetch(origin + '/api/profiles/' + work.id + '/agent-access', { headers: { Cookie: cookie } })).json();
  assert.equal(access.connections.find(c => c.id === req.agents.find(a => a.client === 'codex').id).sampleSearchId, sample.id);
  const cue = 'Remember this decision: We use pnpm for this project.';
  assert.match(await hook('claude', cue), /Decision saved/u);
  assert.match(await hook('claude', cue), /already saved/u);
  assert.match(await hook('codex', 'How should I install dependencies here?'), /pnpm/u);
  assert.equal(await hook('codex', 'How should I install dependencies here?', unrelated), '');
  assert.equal(await hook('codex', 'My API key is testing here'), '');
  assert.match(await hook('codex', 'Remember that we ship on Tuesday.'), /read only/u);
  const hits = store.listMemories(work.id, { query: 'pnpm', limit: 2, offset: 0 }).items;
  assert.equal(hits.length, 1);
  const readerId = req.agents.find(a => a.client === 'codex').id;
  assert.equal(await hook('codex', recallTestPrompt(hits[0].id, 'Other client')), '');
  assert.match(await hook('codex', recallTestPrompt(hits[0].id, work.name)), /We use pnpm for this project/u);
  const otherProfile = store.profiles(user.id).find(p => p.id !== work.id);
  const privateNote = store.createMemory(otherProfile.id, { title: 'Weekend', body: 'A private plan.', kind: 'Note' }, 'user', user.email, Date.now());
  assert.match(await hook('codex', recallTestPrompt(privateNote.id, work.name)), /could not open this memory/u);
  const receipt = await (await fetch(origin + '/api/profiles/' + work.id + '/agent-access', { headers: { Cookie: cookie } })).json();
  assert.equal(receipt.connections.find(c => c.id === readerId).lastLookupId, hits[0].id);
  assert.match(await hook('claude', 'Remember this decision: We use npm for this project.'), /related note/u);
  assert.match(await hook('claude', 'Update decision ' + hits[0].id + ': We use yarn for this project.'), /Updated/u);
  assert.match(await hook('codex', 'How should I install dependencies here?'), /yarn/u);
  const claim = 'My cat’s name is Juniper.';
  const writerId = req.agents.find(a => a.client === 'claude').id;
  const toggle = (id, autoSave) => fetch(origin + '/api/connections/' + id, { method: 'PATCH',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ autoSave }) });
  const lookup = () => store.listMemories(work.id, { query: 'Juniper', limit: 4, offset: 0 }).items;
  assert.equal(lookup().length, 0);
  assert.equal((await toggle(req.agents.find(a => a.client === 'codex').id, true)).status, 409);
  assert.equal(store.grants(user.id).find(g => g.id === writerId).autoSave, 1);
  assert.match(await hook('claude', claim), /Saved to Work/u);
  assert.match(await hook('codex', 'What is my cat’s name?'), /Juniper/u);
  assert.match(await hook('claude', 'My cat is named Juniper'), /already saved/u);
  assert.match(await hook('claude', 'My cat is named Ivy'), /conflicts/u);
  assert.match(await hook('claude', 'We use npm for this repo'), /conflicts/u);
  const [captured] = lookup();
  assert.match(captured.sourceLabel, /Claude Code/u);
  assert.equal(captured.version, 1);
  assert.equal((await toggle(writerId, false)).status, 200);
  await hook('claude', 'I live in Lisbon.');
  assert.equal(store.listMemories(work.id, { query: 'Lisbon', limit: 4, offset: 0 }).items.length, 0);
  const instruction = 'Remember this decision: Rotate cedar badges every Friday.';
  assert.match(await hook('claude', instruction), /Decision saved/u);
  const [decision] = store.listMemories(work.id, { query: 'cedar badges', limit: 1, offset: 0 }).items;
  const prerequisite = store.createMemory(work.id, { title: 'Reception', body: 'Registration opens in building six.', kind: 'Note' },
    'user', user.email, Date.now());
  async function changeGraph(data) {
    const res = await fetch(origin + '/api/profiles/' + work.id + '/memories/' + decision.id + '/related', {
      method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    assert.equal(res.status, 200);
  }
  const dependency = { from: decision.id, to: prerequisite.id, type: 'depends_on' };
  await changeGraph({ action: 'link', ...dependency });
  const linked = await hook('codex', 'cedar badges');
  const project = JSON.parse(linked.slice(linked.indexOf('{')));
  assert.equal(project.profile, work.name);
  assert.deepEqual(project.notes.map(n => n.id), [decision.id, prerequisite.id]);
  assert.equal(project.notes[1].excerpt, prerequisite.body);
  assert.deepEqual(project.links, [dependency]);
  assert.equal(await hook('codex', 'cedar badges', unrelated), '');
  async function checkInactive(status) {
    assert.equal(await hook('codex', 'cedar badges'), '');
    const message = await hook('claude', instruction);
    assert.ok(message.includes('This decision is ' + status));
    assert.ok(message.includes(origin + '/connect#memory=' + work.id + '.' + decision.id));
    assert.match(message, /restore it/u);
    assert.doesNotMatch(message, /Decision saved|already saved/u);
    assert.equal(store.memory(work.id, decision.id).status, status);
  }
  await changeGraph({ action: 'status', status: 'archived' });
  await checkInactive('archived');
  await changeGraph({ action: 'status', status: 'active' });
  const replacement = store.createMemory(work.id, { title: 'Updated schedule', body: 'Use monthly rotations.', kind: 'Workflow' },
    'user', user.email, Date.now());
  await changeGraph({ action: 'link', from: replacement.id, to: decision.id, type: 'supersedes' });
  await checkInactive('superseded');
  store.revokeGrant(user.id, req.agents.find(a => a.client === 'codex').id, Date.now());
  assert.equal(await hook('codex', 'How should I install dependencies here?'), '');
  assert.equal((await approve({ ...body, agents: body.agents.filter(a => a.client === 'codex') })).status, 409);
});
