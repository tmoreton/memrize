import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { LocalSkills } from '../src/skills.js';
import { digest, token, INVITE_MS } from '../src/security.js';

const password = 'fixture-user-password';
const original = { title: 'Release window', kind: 'Workflow', body: 'Deploy checkout on Wednesday after lunch.' };

async function service(store) {
  const server = createApp(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

async function request(base, path, { method = 'GET', body, cookie, bearer, origin } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const type = response.headers.get('content-type');
  const data = type?.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function connect(base, bearer, name) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  await client.connect(transport);
  return client;
}

const search = (client, query) => client.callTool({ name: 'search_memory', arguments: { query } });
const get = (client, id) => client.callTool({ name: 'get_memory', arguments: { id } });

function getInviteToken(url) { return new URLSearchParams(new URL(url).hash.slice(1)).get('invite'); }

function afterServer(t, server, store) {
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
}

test('every local module imported by the dashboard is served as JavaScript', async t => {
  const store = new Store(':memory:');
  const { base, server } = await service(store);
  afterServer(t, server, store);
  const html = await (await fetch(base + '/')).text();
  const modules = new Set([...html.matchAll(/<script type="module" src="([^"]+)"/gu)].map(match => match[1]));
  assert.ok(modules.has('/app.js') && modules.has('/memory-network.js'));
  for (const path of modules) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^text\/javascript/u, path);
    const code = await response.text();
    for (const [, file] of code.matchAll(/(?:from |import\()['"]\.\/([\w-]+\.js)['"]/gu)) modules.add('/' + file);
  }
  assert.ok(modules.has('/ui.js') && modules.has('/connections.js'));
  assert.equal((await fetch(base + '/security.js')).status, 404);
});

test('two users, profile CRUD, independent agents, deletion and revocation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'memrize-e2e-'));
  const store = new Store(join(directory, 'workspace.sqlite'));
  store.skills = new LocalSkills(join(directory, 'skills'));
  const { base, server } = await service(store);
  afterServer(t, server, store);
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const api = (path, options) => request(base, `/api${path}`, options);
  const now = Date.now();
  const ownerInvite = token();
  assert.ok(store.initialInvite('owner@example.test', digest(ownerInvite), now, now + INVITE_MS));
  const workspace = await request(base, '/');
  assert.equal(workspace.status, 200);
  assert.match(workspace.data, /src="\/app\.js"/u);
  const marketing = await request(base, '/welcome');
  assert.match(marketing.data, /id="cloud-setup-prompt"/u);
  assert.ok(marketing.data.includes('https://memrize.ai/agents.md') && marketing.data.includes('href="https://memrize.ai/signup"'));
  const guideIndex = await fetch(base + '/guides');
  assert.equal(guideIndex.status, 200);
  const handoffGuide = await request(base, '/guides/share-memory-claude-code-codex');
  assert.ok(handoffGuide.data.includes(base + '/connect.py'));
  assert.ok(handoffGuide.data.includes(base + '/guides/share-memory-claude-code-codex#start-in-your-agent'));
  assert.match(handoffGuide.data, /listens on loopback/u);
  assert.match(guideIndex.headers.get('x-robots-tag'), /\bnoindex\b/iu);
  assert.equal((await request(base, '/sitemap.xml')).status, 404);
  assert.equal((await api('/profiles')).status, 401);
  assert.equal((await request(base, '/mcp', { method: 'POST' })).status, 401);
  assert.equal((await api('/invitations/lookup', { method: 'POST', body: { token: ownerInvite }, origin: 'http://other.test' })).status, 403);

  const joined = await api('/invitations/accept', { method: 'POST', body: { token: ownerInvite, password } });
  assert.equal(joined.status, 201);
  assert.equal(joined.data.user.role, 'admin');
  const owner = { cookie: joined.cookie };
  assert.equal((await api('/profiles', owner)).data.agentSetupPending, true);
  assert.equal((await api('/onboarding/dismiss', { ...owner, method: 'POST', body: {} })).status, 204);
  assert.equal((await api('/profiles', owner)).data.agentSetupPending, false);
  assert.equal((await api('/invitations/accept', { method: 'POST', body: { token: ownerInvite, password } })).status, 404);
  const { profiles } = (await api('/profiles', owner)).data;
  assert.deepEqual(profiles.map(p => p.name), ['Work', 'Personal']);
  const [work, personal] = profiles;
  const added = await api('/profiles', { ...owner, method: 'POST', body: { name: 'Research' } });
  assert.equal(added.status, 201);
  const duplicate = await api('/profiles', { ...owner, method: 'POST', body: { name: 'research' } });
  assert.equal(duplicate.status, 409);

  const invited = await api('/invitations', { ...owner, method: 'POST', body: { email: 'Reader@example.test' } });
  assert.equal(invited.status, 201);
  const secondToken = getInviteToken(invited.data.url);
  const lookup = await api('/invitations/lookup', { method: 'POST', body: { token: secondToken } });
  assert.equal(lookup.data.email, 'reader@example.test');
  const registered = await api('/invitations/accept', { method: 'POST', body: { token: secondToken, password } });
  assert.equal(registered.status, 201);
  const member = { cookie: registered.cookie };
  assert.equal((await api('/profiles', member)).data.agentSetupPending, true);
  const memberWork = (await api('/profiles', member)).data.profiles[0];
  assert.notEqual(memberWork.id, work.id);
  const unauthorizedInvite = await api('/invitations', { ...member, method: 'POST', body: { email: 'unknown@example.test' } });
  assert.equal(unauthorizedInvite.status, 403);

  const workPath = `/profiles/${work.id}/memories`;
  const created = await api(workPath, { ...owner, method: 'POST', body: original });
  assert.equal(created.status, 201);
  const record = created.data.memory;
  const memoryPath = `${workPath}/${record.id}`;
  assert.equal((await api(memoryPath, member)).status, 404);
  assert.equal((await api(`/profiles/${memberWork.id}/memories`, owner)).status, 404);
  assert.equal((await api(`/profiles/${personal.id}/memories/${record.id}`, owner)).status, 404);
  const edited = await api(memoryPath, { ...owner, method: 'PATCH', body: { ...original, body: 'Deploy checkout on Thursday.', version: record.version } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.memory.version, 2);
  assert.equal((await api(memoryPath, { ...owner, method: 'PATCH', body: { ...original, version: record.version } })).status, 409);
  assert.deepEqual((await api(`${workPath}?q=Wednesday`, owner)).data.items, []);
  assert.equal((await api(`${workPath}?q=Thursday&kind=Workflow`, owner)).data.items[0].id, record.id);

  async function grant(profile, permission, label, autoSave) {
    const response = await api(`/profiles/${profile.id}/connections`, { ...owner, method: 'POST', body: { label, permission, autoSave } });
    assert.equal(response.status, 201);
    return response.data;
  }
  const laptopGrant = await grant(work, 'read', 'Laptop', true);
  const desktopGrant = await grant(work, 'read', 'Desktop');
  const personalGrant = await grant(personal, 'write', 'Personal agent');
  const connections = (await api('/connections', owner)).data.connections;
  assert.equal(connections.length, 3);
  assert.equal(personalGrant.connection.autoSave, true);
  assert.equal(laptopGrant.connection.autoSave, false);
  assert.ok(!JSON.stringify(connections).includes(laptopGrant.token));
  assert.equal((await api(`/connections/${laptopGrant.connection.id}`, { ...member, method: 'DELETE' })).status, 404);

  const laptop = await connect(base, laptopGrant.token, 'laptop');
  const desktop = await connect(base, desktopGrant.token, 'desktop');
  const personalAgent = await connect(base, personalGrant.token, 'personal');
  t.after(() => Promise.all([laptop.close(), desktop.close(), personalAgent.close()]));
  assert.deepEqual((await laptop.listTools()).tools.map(tool => tool.name).sort(),
    ['get_context', 'get_memory', 'get_project_brief', 'get_project_context', 'get_related_memories', 'get_skill', 'list_projects', 'list_skills', 'prepare_handoff', 'search_memory']);
  const skill = { name: 'workflow', files: [{ path: 'SKILL.md', data: Buffer.from('---\nname: workflow\ndescription: Test a workflow.\n---\nQA workflow').toString('base64') }] };
  const skillPath = '/profiles/' + work.id + '/skills';
  const pin = await api(skillPath, { ...owner, method: 'POST', body: skill });
  assert.equal(pin.status, 201);
  const installer = join(directory, 'skill.py'), credentials = join(directory, 'connection.json'), target = join(directory, 'strands');
  await writeFile(installer, await (await fetch(base + '/skill.py')).text());
  await writeFile(credentials, JSON.stringify({ url: base + '/mcp', token: laptopGrant.token }));
  const pull = (version, profile = work.id) => promisify(execFile)('python3', ['-I', installer, 'pull', skill.name, version,
    profile, 'strands', target, '--connection', credentials]);
  assert.match((await pull(pin.data.version)).stdout, /Installed/u);
  assert.match((await pull(pin.data.version)).stdout, /Already installed/u);
  await assert.rejects(pull(pin.data.version, personal.id), /selected profile/u);
  const editedSkill = { ...skill, files: [...skill.files, { path: 'notes.txt', data: 'YWJj' }] };
  const updatedPin = await api(skillPath, { ...owner, method: 'POST', body: editedSkill });
  assert.match((await pull(updatedPin.data.version)).stdout, /Installed/u);
  await writeFile(join(target, skill.name, 'notes.txt'), 'local edit');
  await assert.rejects(pull(pin.data.version), /Local edits preserved/u);
  assert.equal(await readFile(join(target, skill.name, 'notes.txt'), 'utf8'), 'local edit');
  assert.equal((await api(skillPath, { ...owner, method: 'POST', body: { ...skill, files: [{ path: 'SKILL.md', data: 'YWJj' }] } })).status, 400);
  assert.deepEqual(new Set((await api(skillPath, owner)).data.skills.map(s => s.version)), new Set([pin.data.version, updatedPin.data.version]));
  assert.deepEqual(JSON.parse((await desktop.callTool({ name: 'get_skill', arguments: pin.data })).content[0].text), skill);
  assert.equal((await personalAgent.callTool({ name: 'get_skill', arguments: pin.data })).isError, true);
  assert.ok((await personalAgent.listTools()).tools.some(tool => tool.name === 'auto_save_memory'));
  for (const agent of [laptop, desktop]) {
    assert.equal((await search(agent, 'Thursday')).structuredContent.results[0].id, record.id);
    assert.equal((await get(agent, record.id)).structuredContent.memory.body, 'Deploy checkout on Thursday.');
  }
  const scoped = await get(personalAgent, record.id);
  assert.equal(scoped.isError, true);
  const miss = (await search(personalAgent, 'Thursday')).structuredContent;
  assert.deepEqual(miss, { profile: personal, results: [] });
  const accessPath = `/profiles/${work.id}/agent-access`;
  assert.equal((await api(accessPath, member)).status, 404);
  const access = (await api(accessPath, owner)).data.connections;
  assert.deepEqual(access.map(g => g.label).sort(), ['Desktop', 'Laptop']);
  assert.ok(access.every(g => g.lastSearchAt && g.lastLookupAt && g.lastLookupId === record.id));
  const handoff = await laptop.callTool({ name: 'prepare_handoff', arguments: { id: record.id } });
  assert.equal(handoff.structuredContent.workspace, base);
  assert.equal(handoff.structuredContent.profile.id, work.id);
  assert.ok(handoff.structuredContent.prompt.includes(record.id));
  assert.match(handoff.structuredContent.prompt, /local workspace/u);
  assert.equal((await get(desktop, handoff.structuredContent.id)).structuredContent.memory.id, record.id);
  assert.equal((await personalAgent.callTool({ name: 'prepare_handoff', arguments: { id: record.id } })).isError, true);
  const injectedScope = await personalAgent.callTool({ name: 'get_memory', arguments: { id: record.id, profileId: work.id } });
  assert.equal(injectedScope.isError, true);
  const remember = await personalAgent.callTool({ name: 'remember', arguments: { title: 'Tea order', kind: 'Preference', body: 'Order green tea.' } });
  assert.equal(remember.structuredContent.memory.sourceLabel, 'Personal agent');
  assert.equal((await api('/agent/memories?q=tea', { bearer: personalGrant.token })).data.items.length, 1);
  assert.equal((await api('/agent/memories', { bearer: laptopGrant.token, method: 'POST', body: original })).status, 403);
  assert.equal((await api(`/agent/memories/${record.id}`, { bearer: personalGrant.token })).status, 404);
  const exportPath = `/profiles/${personal.id}/export`;
  assert.equal((await api(exportPath)).status, 401);
  assert.equal((await api(exportPath, { cookie: registered.cookie })).status, 404);
  assert.equal((await api(exportPath, owner)).data.items[0].body, 'Order green tea.');
  const editGrant = await api(`/profiles/${personal.id}/connections`, { ...owner, method: 'POST', body: { label: 'Editor', permission: 'edit' } });
  const editor = await connect(base, editGrant.data.token, 'editor');
  t.after(() => editor.close());
  const edit = { id: remember.structuredContent.memory.id, version: 1, title: 'Tea', body: 'Green tea.', kind: 'Preference' };
  assert.equal((await editor.callTool({ name: 'edit_memory', arguments: edit })).structuredContent.memory.version, 2);
  assert.equal((await editor.callTool({ name: 'edit_memory', arguments: edit })).isError, true);
  assert.ok(!(await personalAgent.listTools()).tools.some(tool => tool.name === 'edit_memory'));
  const historyPath = `/profiles/${personal.id}/memories/${edit.id}/history`;
  assert.equal((await api(historyPath, member)).status, 404);
  const versions = (await api(historyPath, owner)).data.versions;
  assert.deepEqual(versions.map(v => [v.version, v.editor]), [[2, 'Editor'], [1, 'Personal agent']]);
  const restore = (version) => api(historyPath, { ...owner, method: 'POST', body: { restore: 1, version } });
  assert.equal((await restore(1)).status, 409);
  assert.equal((await restore(2)).data.memory.body, 'Order green tea.');
  assert.deepEqual((await api(historyPath, owner)).data.versions.map(v => v.version), [3, 2, 1]);

  const importPath = `/profiles/${work.id}/import`;
  const batch = { preview: true, memories: [original, original] };
  assert.equal((await api(importPath, { ...member, method: 'POST', body: batch })).status, 404);
  const importBatch = preview => api(importPath, { ...owner, method: 'POST', body: { ...batch, preview } });
  assert.deepEqual((await importBatch(true)).data, { added: 1, skipped: 1 });
  assert.deepEqual((await importBatch(false)).data, { added: 1, skipped: 1 });
  assert.deepEqual((await importBatch(false)).data, { added: 0, skipped: 2 });
  const savedByRest = await api('/agent/memories', { bearer: personalGrant.token, method: 'POST', body: original });
  assert.equal(savedByRest.status, 201);
  assert.equal(savedByRest.data.memory.sourceLabel, 'Personal agent');
  assert.equal((await api(`/profiles/${personal.id}/memories/${savedByRest.data.memory.id}`, owner)).status, 200);
  assert.equal((await api(`${workPath}/${savedByRest.data.memory.id}`, owner)).status, 404);

  const remove = memory => api(memoryPath, { ...owner, origin: base, method: 'DELETE', body: {
    version: memory.version, createdAt: memory.createdAt, graphVersion: memory.graphVersion ?? 0,
  } });
  assert.equal((await remove(record)).status, 409);
  assert.equal((await api(memoryPath + '/history', owner)).data.versions.length, 2);
  assert.equal((await remove(edited.data.memory)).status, 200);
  for (const agent of [laptop, desktop]) {
    assert.equal((await search(agent, 'Thursday')).structuredContent.results.length, 0);
    assert.equal((await get(agent, record.id)).isError, true);
  }
  const samplePath = `/profiles/${work.id}/recall-sample`;
  assert.equal((await api(samplePath, { ...member, method: 'POST', body: {} })).status, 404);
  const check = async () => (await api(samplePath, { ...owner, method: 'POST', body: { connectionId: laptopGrant.connection.id } })).data;
  const sample = await check();
  assert.notEqual((await check()).id, sample.id);
  assert.equal((await get(laptop, sample.id)).isError, true);
  assert.deepEqual((await search(desktop, sample.question)).structuredContent.results, []);
  const browse = await laptop.callTool({ name: 'search_memory', arguments: { view: 'recent' } });
  assert.ok(!browse.structuredContent.results.some(r => r.id === sample.id));
  assert.ok(!(await api(accessPath, owner)).data.connections.find(c => c.id === laptopGrant.connection.id).sampleSearchId);
  assert.deepEqual((await search(personalAgent, sample.question)).structuredContent.results, []);
  assert.equal((await search(laptop, sample.question)).structuredContent.results[0].id, sample.id);
  const readLog = (await api(`/profiles/${work.id}/read-history`, owner)).data;
  assert.ok(!JSON.stringify(readLog.events).includes(sample.id));
  await search(laptop, 'no matches');
  const receipts = (await api(accessPath, owner)).data.connections;
  assert.equal(receipts.find(c => c.id === laptopGrant.connection.id).sampleSearchId, sample.id);
  assert.equal(receipts.find(c => c.id === desktopGrant.connection.id).sampleSearchAt, null);
  assert.equal((await api(`/connections/${laptopGrant.connection.id}`, { ...owner, method: 'DELETE' })).status, 204);
  assert.equal((await api(`/connections/${laptopGrant.connection.id}`, { ...owner, method: 'DELETE' })).status, 204);
  const remaining = (await api('/connections', owner)).data.connections.map(row => row.id);
  assert.ok(!remaining.includes(laptopGrant.connection.id) && remaining.includes(desktopGrant.connection.id));
  assert.equal((await api('/agent/memories', { bearer: laptopGrant.token })).status, 401);
  await assert.rejects(laptop.listTools(), { code: 401 });
  assert.equal((await api('/agent/memories', { bearer: desktopGrant.token })).status, 200);
  assert.equal((await api(`/connections/${personalGrant.connection.id}`, { ...owner, method: 'DELETE' })).status, 204);
  assert.equal((await api('/agent/memories', { bearer: personalGrant.token, method: 'POST', body: original })).status, 401);
  await assert.rejects(personalAgent.callTool({ name: 'remember', arguments: original }), { code: 401 });

  assert.equal((await api('/auth/logout', { ...owner, method: 'POST', body: {} })).status, 204);
  assert.equal((await api('/profiles', owner)).status, 401);
  const loggedIn = await api('/auth/login', { method: 'POST', body: { email: 'owner@example.test', password } });
  assert.equal(loggedIn.status, 200);
  assert.notEqual(loggedIn.cookie, joined.cookie);
});

test('file-backed records and keyword index survive a restart', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'memory-workspace-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const db = join(temp, 'memory.sqlite');
  let store = new Store(db);
  const now = Date.now();
  const hash = digest(token());
  assert.ok(store.initialInvite('owner@example.test', hash, now, now + INVITE_MS));
  const owner = store.acceptInvite(hash, 'unused-in-storage-test', digest(token()), now, now + 5000);
  const { id } = store.profiles(owner.id)[0];
  const record = store.createMemory(id, original, 'user', owner.email, now);
  const legacyHash = digest(token()), activeHash = digest(token());
  const connection = { label: 'Project agent', permission: 'read' };
  const legacy = store.createGrant(id, connection, legacyHash, now, now + 5000);
  const active = store.createGrant(id, connection, activeHash, now, now + 5000);
  store.db.prepare('UPDATE grants SET revoked_at = ? WHERE id = ?').run(now, legacy.id);
  store.close();
  store = new Store(db);
  try {
    assert.equal(store.memory(id, record.id).body, original.body);
    assert.equal(store.listMemories(id, { query: 'release', offset: 0, limit: 10 }).items[0].id, record.id);
    assert.deepEqual(store.grants(owner.id).map(g => g.id), [active.id]);
    assert.equal(store.revokeGrant(owner.id, active.id), true);
    assert.equal(store.revokeGrant(owner.id, active.id), true);
    assert.deepEqual(store.grants(owner.id), []);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM grants').get().n, 0);
    for (const [grant, hash] of [[legacy, legacyHash], [active, activeHash]]) {
      assert.equal(store.grant(hash, now), undefined);
      assert.equal(store.createProjectGrants(id, [{ ...connection, id: grant.id, hash }], now, now + 5000), false);
    }
  } finally {
    store.close();
  }
});

test('ordinary questions rank relevant memories inside the selected profile', () => {
  const store = new Store(':memory:');
  try {
    const now = Date.now();
    const hash = digest(token());
    store.initialInvite('qa@example.test', hash, now, now + INVITE_MS);
    const owner = store.acceptInvite(hash, 'unused', digest(token()), now, now + 5000);
    const [work, personal] = store.profiles(owner.id);
    const make = (profile, title, body, time) => store.createMemory(profile.id, { kind: 'Fact', title, body }, 'agent', 'Claude Code', time);
    const jack = make(personal, 'My dogs name is Jack', 'My dogs name is Jack.', 1);
    make(personal, 'Family notes', "My dog's name is Jack.", 2);
    make(personal, 'My cat’s name is Matthew', 'My cat’s name is Matthew.', 3);
    const find = (profile, query, offset = 0) => store.listMemories(profile.id, { query, offset, limit: 1 }).items;
    for (const query of ["What's my dog's name?", 'whats my dogs name', 'What are my dogs named?']) {
      assert.equal(find(personal, query)[0].id, jack.id);
      assert.equal(find(personal, query, 1)[0].title, 'Family notes');
      assert.deepEqual(find(work, query), []);
    }
  } finally { store.close(); }
});

test('MCP save acknowledgements are immutable, scoped and never replay a deleted note', async t => {
  const store = new Store(':memory:');
  const { base, server } = await service(store);
  afterServer(t, server, store);
  const now = Date.now(), expires = now + INVITE_MS;
  store.initialInvite('receipts@example.test', 'invite', now, expires);
  const owner = store.acceptInvite('invite', 'hash', digest(token()), now, expires);
  const [profile] = store.profiles(owner.id);
  async function writer(label) {
    const bearer = 'mem_' + token();
    const grant = store.createGrant(profile.id, { label, permission: 'write' }, digest(bearer), now, expires);
    const client = await connect(base, bearer, label);
    t.after(() => client.close());
    return { grant, call: (name, args) => client.callTool({ name, arguments: args }) };
  }
  const { grant, call } = await writer('sender');
  const other = await writer('other');
  const requestId = randomUUID();
  const status = () => call('get_save_status', { requestId });
  const save = () => call('remember', { ...original, requestId });
  assert.deepEqual((await status()).structuredContent, { status: 'unknown' });
  const [first, retry] = await Promise.all([save(), save()]);
  assert.deepEqual(first.structuredContent, retry.structuredContent);
  const { memory, status: outcome } = first.structuredContent;
  assert.equal(outcome, 'saved');
  assert.equal(store.graphPage(profile.id).items.length, 1);
  assert.deepEqual((await status()).structuredContent, { operation: 'remember', status: 'saved', id: memory.id });
  assert.deepEqual((await other.call('get_save_status', { requestId })).structuredContent, { status: 'unknown' });
  assert.ok((await call('remember', { ...original, requestId, title: 'Other' })).isError);
  assert.ok((await call('auto_save_memory', { requestId, statement: 'I prefer brief answers.' })).isError);
  assert.ok((await call('get_save_status', { requestId: 'do not store this text' })).isError);
  assert.ok(store.deleteMemory(profile.id, memory.id));
  assert.ok((await save()).isError);
  assert.equal(store.graphPage(profile.id).items.length, 0);
  const autoId = digest('turn');
  const auto = () => call('auto_save_memory', { requestId: autoId, statement: 'I prefer brief answers.' });
  const capture = (await auto()).structuredContent;
  assert.equal(capture.status, 'saved');
  assert.deepEqual((await auto()).structuredContent, capture);
  assert.deepEqual((await call('get_save_status', { requestId: autoId })).structuredContent,
    { operation: 'auto_save_memory', status: 'saved', id: capture.id });
  store.setAutoSave(owner.id, grant.id, false, Date.now());
  assert.ok((await call('get_save_status', { requestId: autoId })).isError);
  store.revokeGrant(owner.id, grant.id);
  await assert.rejects(status(), { code: 401 });
});

test('only the owner manages consolidation and MCP recall sees explicit saves immediately and inbox claims after processing', async t => {
  const store = new Store(':memory:');
  const { base, server } = await service(store);
  afterServer(t, server, store);
  const now = Date.now(), expires = now + INVITE_MS, session = token();
  store.initialInvite('organizer@example.test', 'invite', now, expires);
  const owner = store.acceptInvite('invite', 'hash', digest(session), now, expires);
  const [profile, other] = store.profiles(owner.id);
  const bearer = 'mem_' + token();
  store.createGrant(profile.id, { label: 'Agent', permission: 'write' }, digest(bearer), now, expires);
  const agent = await connect(base, bearer, 'organizer');
  t.after(() => agent.close());
  const path = '/api/profiles/' + profile.id + '/organizer';
  const projection = '/api/profiles/' + profile.id + '/overview';
  const read = () => request(base, projection, { cookie: 'memory_session=' + session });
  assert.equal((await request(base, projection, { bearer })).status, 401);
  assert.deepEqual((await read()).data, { enabled: false });
  const update = (body, origin = base) => request(base, path, { method: 'POST', cookie: 'memory_session=' + session, body, origin });
  const settings = { action: 'settings', enabled: true, model: false, retentionDays: 7 };
  assert.equal((await request(base, path, { bearer })).status, 401);
  assert.equal((await update(settings, 'http://elsewhere.test')).status, 403);
  assert.equal((await update({ ...settings, profileId: other.id })).status, 400);
  assert.equal((await update(settings)).data.enabled, true);
  const requestId = randomUUID();
  const submit = () => agent.callTool({ name: 'auto_save_memory', arguments: { requestId, statement: 'I live in Denver.' } });
  assert.deepEqual((await submit()).structuredContent, { status: 'pending' });
  assert.deepEqual((await submit()).structuredContent, { status: 'pending' });
  const queued = await agent.callTool({ name: 'get_save_status', arguments: { requestId } });
  assert.deepEqual(queued.structuredContent, { status: 'pending', operation: 'auto_save_memory' });
  assert.deepEqual((await search(agent, 'Denver')).structuredContent.results, []);
  const explicit = await agent.callTool({ name: 'remember', arguments: {
    title: 'Tea order', kind: 'Preference', body: 'I prefer green tea.', deduplicate: true } });
  assert.equal((await search(agent, 'green tea')).structuredContent.results[0].id, explicit.structuredContent.memory.id);
  const result = await update({ action: 'run' });
  assert.equal(result.data.lastRun.added, 1);
  const found = (await search(agent, 'Denver')).structuredContent.results[0];
  assert.equal(found.title, 'Location · Denver');
  const final = await agent.callTool({ name: 'get_save_status', arguments: { requestId } });
  assert.deepEqual(final.structuredContent, { status: 'saved', operation: 'auto_save_memory', id: found.id });
  assert.deepEqual((await submit()).structuredContent, { status: 'saved', id: found.id });
  const { data } = await read();
  assert.equal(data.activity[0].added, 1);
  assert.equal(data.entities.length, 2);
  assert.equal(data.entities.find(e => e.topic === 'About').title, 'Location · Denver');
  assert.doesNotMatch(JSON.stringify(data), /"body"|I prefer green tea/u);
  assert.equal(store.graphPage(other.id).items.length, 0);
  const view = async (client, view, extra) => (await client.callTool({ name: 'search_memory', arguments: { view, ...extra } })).structuredContent;
  assert.equal((await view(agent, 'activity')).activity.changes[0].memoryId, found.id);
  assert.deepEqual((await view(agent, 'activity', { since: Date.now() + 10000 })).activity.changes, []);
  assert.equal((await update({ ...settings, enabled: false })).data.enabled, false);
  const paused = (await view(agent, 'status')).access;
  assert.equal(paused.autoSave, false);
  assert.equal(paused.processing, 'off');
  assert.ok(!(await agent.listTools()).tools.some(t => t.name === 'auto_save_memory'));
  assert.ok((await submit()).isError);
  const secret = 'mem_' + token();
  store.createGrant(profile.id, { label: 'Editor', permission: 'edit' }, digest(secret), now, expires);
  const editor = await connect(base, secret, 'editor');
  t.after(() => editor.close());
  assert.doesNotMatch(editor.getInstructions(), /automatically submit/u);
  const [event] = (await view(editor, 'activity')).activity.changes;
  assert.ok(event.canUndo);
  const { changeKey } = (await get(editor, found.id)).structuredContent;
  const undo = args => editor.callTool({ name: 'manage_memory', arguments: {
    action: 'undo', id: found.id, activityId: event.id, changeKey, ...args,
  } });
  assert.ok((await undo()).isError);
  assert.ok((await undo({ confirmed: true, changeKey: randomUUID() })).isError);
  assert.ok((await undo({ confirmed: true, id: explicit.structuredContent.memory.id })).isError);
  assert.equal((await undo({ confirmed: true })).structuredContent.status, 'archived');
  assert.ok((await undo({ confirmed: true })).isError);
  assert.deepEqual((await view(agent, 'activity')).activity.changes, []);
  assert.ok((await view(editor, 'activity')).activity.changes[0].undone);
  assert.equal((await update(settings)).data.enabled, true);
  assert.ok((await agent.listTools()).tools.some(t => t.name === 'auto_save_memory'));
});
