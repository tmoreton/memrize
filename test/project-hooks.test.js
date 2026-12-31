import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { token, digest, INVITE_MS } from '../src/security.js';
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
  assert.equal(settings.hooks.SessionStart.length, 1);
  const bindingRoot = join(dir, '.memrize', 'projects');
  const bindingPath = join(bindingRoot, (await readdir(bindingRoot)).find(n => n.endsWith('.json')));
  const binding = JSON.parse(await readFile(bindingPath, 'utf8'));
  assert.equal(binding.agents.codex.promptFilter, true);
  assert.equal(binding.agents.codex.sessionContext, true);
  assert.equal(binding.agents.codex.mount, undefined);
  assert.deepEqual((await readdir(repo)).sort(), ['.claude', '.git']);
  async function tool(args, input = {}, cwd = repo, expected = 0) {
    const child = spawn('python3', ['-I', join(dir, '.memrize', 'project.py'), ...args], { env, cwd });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify(input));
    let out = '';
    for await (const data of child.stdout) out += data;
    assert.equal((await done)[0], expected);
    return out ? JSON.parse(out) : null;
  }
  const readerTools = await tool(['tools', 'codex']);
  assert.ok(readerTools.some(t => t.name === 'get_context'));
  assert.ok(!readerTools.some(t => t.name === 'remember'));
  assert.equal(await tool(['call', 'codex', 'remember'], {}, repo, 1), null);
  assert.equal(await tool(['tools', 'codex'], {}, unrelated, 1), null);
  const start = await tool(['hook', 'claude'], { cwd: repo, hook_event_name: 'SessionStart' });
  assert.match(start.hookSpecificOutput.additionalContext, /project.py tools claude/u);
  const localSettings = JSON.parse(await readFile(join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(localSettings.env, { EXISTING: 'ok', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' });
  async function hook(agent, prompt, cwd = repo, session_id, agent_id) {
    const config = agent === 'codex' ? join(env.CODEX_HOME, 'hooks.json') : join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    const settings = JSON.parse(await readFile(config, 'utf8'));
    if (agent === 'claude') assert.equal(settings.language, 'English');
    const child = spawn('/bin/sh', ['-c', settings.hooks.UserPromptSubmit[0].hooks[0].command], { env, cwd });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify({ cwd, prompt, session_id, agent_id, hook_event_name: 'UserPromptSubmit' }));
    let out = '';
    for await (const data of child.stdout) out += data;
    assert.equal((await done)[0], 0);
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  }
  const sample = await (await fetch(origin + '/api/profiles/' + work.id + '/recall-sample', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ connectionId: req.agents.find(a => a.client === 'codex').id }),
  })).json();
  assert.doesNotMatch(output, /Test memory|approval tab/iu);
  assert.match(await hook('codex', sample.question), /Connection verified/u);
  const access = await (await fetch(origin + '/api/profiles/' + work.id + '/agent-access', { headers: { Cookie: cookie } })).json();
  assert.equal(access.connections.find(c => c.id === req.agents.find(a => a.client === 'codex').id).sampleSearchId, sample.id);
  const cue = 'Remember this decision: We use pnpm for this project.';
  assert.match(await hook('claude', 'Don’t remember anything from this conversation.', repo, 'excluded'), /capture is off/u);
  assert.match(await hook('claude', cue, repo, 'excluded'), /capture is off/u);
  assert.equal(await hook('codex', 'Which planets have icy moons?', repo, 'excluded'), '');
  assert.equal(await hook('claude', 'Which planets have icy moons?', repo, 'other-chat'), '');
  assert.match(await hook('claude', cue), /Decision saved/u);
  assert.match(await hook('claude', cue), /already saved/u);
  assert.match(await hook('codex', 'How should I install dependencies here?'), /pnpm/u);
  assert.equal(await hook('codex', 'How should I install dependencies here?', unrelated), '');
  assert.equal(await hook('codex', 'My API key is testing here'), '');
  assert.match(await hook('codex', 'Remember that we ship on Tuesday.'), /read only/u);
  const hits = store.listMemories(work.id, { query: 'pnpm', limit: 2, offset: 0 }).items;
  assert.equal(hits.length, 1);
  const result = await tool(['call', 'codex', 'get_context'], { query: 'pnpm' });
  assert.equal(result.results[0].id, hits[0].id);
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
  async function changeGraph(data, id = decision.id) {
    const res = await fetch(origin + '/api/profiles/' + work.id + '/memories/' + id + '/related', {
      method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    assert.equal(res.status, 200);
  }
  const dependency = { from: decision.id, to: prerequisite.id, type: 'depends_on' };
  await changeGraph({ action: 'link', ...dependency });
  const loose = store.createMemory(work.id, { title: 'Autumn holidays', body: 'This should stay out of automatic context.', kind: 'Note' },
    'user', user.email, Date.now());
  await changeGraph({ action: 'link', from: decision.id, to: loose.id, type: 'related_to' });
  const linked = await hook('codex', 'cedar badges');
  const project = JSON.parse(linked.slice(linked.indexOf('{')));
  assert.equal(project.profile, work.name);
  assert.deepEqual(project.notes.map(n => n.id), [decision.id, prerequisite.id]);
  assert.equal(project.notes[1].excerpt, prerequisite.body);
  assert.deepEqual(project.links, [dependency]);
  assert.equal(await hook('codex', 'cedar badges', unrelated), '');
  const turn = (prompt, cwd = repo, agent = 'codex', session = 'turns') => hook(agent, prompt, cwd, session);
  const reset = /Ignore earlier Memrize context.*No saved notes apply/u;
  const match = await turn('cedar badges');
  assert.match(match, /only for the current turn/u);
  assert.match(match, /building six/u);
  const markerDir = join(dir, '.memrize', 'context');
  const [marker] = await readdir(markerDir);
  assert.match(marker, /^[a-f0-9]{64}$/u);
  assert.equal((await readFile(join(markerDir, marker))).length, 0);
  const miss = 'Which planets have icy moons?';
  assert.equal(await turn(miss, repo, 'claude'), '');
  assert.equal(await turn(miss, repo, 'codex', 'other-session'), '');
  const changed = await turn('How should I install dependencies here?');
  assert.match(changed, /yarn/u);
  assert.doesNotMatch(changed, /cedar|building six/u);
  const cleared = await turn(miss);
  assert.match(cleared, reset);
  assert.doesNotMatch(cleared, /yarn|cedar|Work/u);
  assert.equal(await turn(miss), '');
  assert.deepEqual(await readdir(markerDir), []);
  for (const [prompt, cwd] of [['API key is private'], ['cedar badges', unrelated], ['/clear'], ['cedar\nbadges']]) {
    assert.match(await turn('cedar badges'), /building six/u);
    assert.match(await turn(prompt, cwd), reset);
  }
  const long = store.createMemory(work.id, { title: 'Cooking', body: 'Apricot '.repeat(480) + 'Marmalade recipes use citrus.', kind: 'Note' },
    'user', user.email, Date.now());
  const limited = await turn('Marmalade recipes');
  assert.match(limited, /Marmalade recipes use citrus/u);
  assert.ok(limited.length < 2200);
  assert.ok(store.deleteMemory(work.id, long.id));
  assert.match(await turn('Marmalade recipes'), reset);
  assert.match(await turn('cedar badges'), /building six/u);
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
  assert.match(await turn('cedar badges'), reset);
  await checkInactive('archived');
  await changeGraph({ action: 'status', status: 'active' });
  const replacement = store.createMemory(work.id, { title: 'Updated schedule', body: 'Use monthly rotations.', kind: 'Workflow' },
    'user', user.email, Date.now());
  await changeGraph({ action: 'link', from: replacement.id, to: decision.id, type: 'supersedes' });
  await checkInactive('superseded');
  assert.match(await turn('How should I install dependencies here?'), /yarn/u);

  // Each invocation starts a fresh interpreter. Only verified project IDs and
  // a binding digest survive a transcript reset or an unrelated detour.
  const checkpoint = (title, body) => store.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', user.email, Date.now());
  const anchor = checkpoint('Project · Mariner', 'Build a ferry map.');
  const owner = checkpoint('Mariner owner', 'Yolanda');
  const action = checkpoint('Next step · Mariner', 'Confirm routes.');
  await changeGraph({ action: 'link', type: 'part_of', from: owner.id, to: anchor.id }, owner.id);
  await changeGraph({ action: 'link', type: 'part_of', from: action.id, to: anchor.id }, action.id);
  const follow = 'Who owns it?';
  const session = 'routing';
  const resume = () => hook('codex', 'Resume Mariner', repo, session);
  const ask = (prompt = follow) => hook('codex', prompt, repo, session);
  const existing = new Set(await readdir(markerDir));
  const firstBrief = await resume();
  assert.match(firstBrief, /Mariner/u);
  assert.match(firstBrief, /"briefing"/u);
  assert.match(firstBrief, /"nextSteps"/u);
  assert.doesNotMatch(firstBrief, /"changedCount"/u);
  assert.match(await ask(), /Yolanda/u);
  const sessionFile = join(markerDir, (await readdir(markerDir)).find(name => !existing.has(name)));
  assert.equal((await stat(sessionFile)).mode & 0o077, 0);
  const state = JSON.parse(await readFile(sessionFile, 'utf8'));
  assert.deepEqual(Object.keys(state).sort(), ['active', 'binding', 'first', 'recent', 'sent']);
  assert.match(state.binding, /^[0-9a-f]{64}$/u);
  assert.equal(state.first, anchor.id);
  assert.deepEqual(state.recent, [anchor.id]);
  async function startEvent(source, session_id = session) {
    const response = await tool(['hook', 'codex'], { hook_event_name: 'SessionStart', cwd: repo, session_id, source });
    assert.equal(response.hookSpecificOutput.hookEventName, 'SessionStart');
    return response.hookSpecificOutput.additionalContext;
  }
  store.editMemory(work.id, action.id, { ...action, body: 'Publish timetables.' }, Date.now(), 'QA');
  for (const source of ['compact', 'resume']) {
    const restored = await startEvent(source);
    assert.match(restored, /Publish timetables/u);
    const brief = JSON.parse(restored.slice(restored.indexOf('{'))).briefing;
    assert.equal(brief.projectId, anchor.id);
    assert.equal(brief.nextSteps[0].version, 2);
    assert.equal(brief.changedCount, source === 'compact' ? 1 : 0);
    assert.doesNotMatch(restored, /Confirm routes|Yolanda/u);
    assert.doesNotMatch(await startEvent(source, 'different'), /Mariner|timetables/u);
  }
  assert.doesNotMatch(await hook('codex', follow, repo, 'different'), /Yolanda/u);
  assert.doesNotMatch(await hook('codex', follow, repo, session, 'subagent'), /Yolanda/u);
  assert.doesNotMatch(await hook('claude', follow, repo, session), /Yolanda/u);
  assert.match(await ask(miss), reset);
  assert.doesNotMatch(await startEvent('compact'), /Mariner|timetables/u);
  assert.doesNotMatch(await ask(), /Yolanda/u);
  assert.match(await ask('Who owns the first project?'), /Yolanda/u);
  assert.match(await hook('codex', follow, unrelated, session), reset);
  assert.doesNotMatch(await ask('Who owns the first project?'), /Yolanda/u);
  await resume();
  const other = { ...binding, agents: { ...binding.agents, codex: binding.agents.claude } };
  await writeFile(bindingPath, JSON.stringify(other));
  assert.doesNotMatch(await ask(), /Yolanda/u, 'switching grants must discard all project hints');
  await writeFile(bindingPath, JSON.stringify(binding));
  await resume();
  assert.doesNotMatch(await startEvent('clear'), /Mariner|timetables/u);
  assert.doesNotMatch(await ask('Who owns the first project?'), /Yolanda/u);
  await resume();
  assert.match(await ask('/clear'), reset);
  assert.doesNotMatch(await ask('Who owns the first project?'), /Yolanda/u);
  // A prior client attachment with a live grant must be revoked before relinking.
  binding.agents.codex.mount = 'prior-attachment';
  await writeFile(bindingPath, JSON.stringify(binding));
  const upgrade = spawn('sh', ['-c', command], { env, cwd: repo });
  const exited = once(upgrade, 'close');
  let warning = '';
  for await (const chunk of upgrade.stderr) warning += chunk;
  assert.equal((await exited)[0], 1);
  assert.match(warning, /Revoke the previous mounted project connection/u);
  assert.equal(store.grants(user.id).length, 2);
  store.revokeGrant(user.id, req.agents.find(a => a.client === 'codex').id, Date.now());
  assert.match(await turn('How should I install dependencies here?'), reset);
  assert.equal(await hook('codex', 'How should I install dependencies here?'), '');
  assert.equal(await tool(['tools', 'codex'], {}, repo, 1), null);
  assert.equal((await approve({ ...body, agents: body.agents.filter(a => a.client === 'codex') })).status, 409);
});
