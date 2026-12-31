// Run with AWS credentials for the deployment. Creates an isolated, unmailed Cognito test account.
import assert from 'node:assert/strict';
import { checkBackup } from './check-backup.mjs';
import { checkHistory } from './check-history.mjs';
import { checkFiles } from './check-files.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AdminCreateUserCommand, AdminDeleteUserCommand, InitiateAuthCommand, RespondToAuthChallengeCommand,
  CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { accountClient } from '../public/account-client.js';
import { registerMemoryTools } from '../public/site-tools.js';
import { recallNotes, recallQuestions } from './recall-examples.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [origin, pool, clientId] = process.argv.slice(2);
if (!origin || !pool || !clientId || new URL(origin).protocol !== 'https:') {
  throw new Error('Usage: node scripts/check-hosted.mjs HTTPS_ORIGIN USER_POOL_ID BROWSER_CLIENT_ID');
}
const cognito = new CognitoIdentityProviderClient({ region: pool.split('_')[0] });
const account = { UserPoolId: pool, Username: `smoke-${randomUUID()}@example.invalid` };
const password = 'Mr1!' + randomBytes(24).toString('base64url');
await cognito.send(new AdminCreateUserCommand({ ...account, MessageAction: 'SUPPRESS', TemporaryPassword: password,
  UserAttributes: [{ Name: 'email', Value: account.Username }, { Name: 'email_verified', Value: 'true' }] }));
const cleanup = [];
try {
  let cookie;
  const accounts = accountClient(clientId, 'https://cognito-idp.' + pool.split('_')[0] + '.amazonaws.com', async (url, options) => {
    const response = await fetch(new URL(url, origin), { ...options, headers: { ...options.headers, Origin: origin } });
    if (url === '/api/auth/session') {
      const cookies = response.headers.getSetCookie();
      const session = cookies.find(value => value.startsWith('__Host-memory-session='));
      const refresh = cookies.find(value => value.startsWith('__Host-memory-refresh='));
      assert.ok(refresh && /; Secure; HttpOnly; SameSite=Lax; Max-Age=[1-9]/u.test(refresh), 'Expected a persistent browser cookie');
      assert.match(session ?? '', /; Secure; HttpOnly; SameSite=Lax/u);
      cookie = [session, refresh].map(value => value.split(';')[0]).join('; ');
    }
    return response;
  });
  const magic = (await (await fetch(origin + '/login')).text()).includes('/email-link.js');
  async function login(secret) {
    if (!magic) return accounts.login(account.Username, secret);
    // Only this synthetic account has an explicitly assigned test password.
    const choice = await cognito.send(new InitiateAuthCommand({ ClientId: clientId, AuthFlow: 'USER_AUTH',
      AuthParameters: { USERNAME: account.Username, PREFERRED_CHALLENGE: 'PASSWORD', PASSWORD: secret } }));
    if (choice.ChallengeName !== 'PASSWORD') return choice;
    return cognito.send(new RespondToAuthChallengeCommand({ ClientId: clientId, Session: choice.Session, ChallengeName: 'PASSWORD',
      ChallengeResponses: { USERNAME: choice.ChallengeParameters?.USERNAME || account.Username, PASSWORD: secret } }));
  }
  const first = await login(password);
  assert.equal(first.ChallengeName, 'NEW_PASSWORD_REQUIRED');
  const chosen = 'Mz9!' + randomBytes(24).toString('base64url');
  await accounts.newPassword(first.ChallengeParameters.USER_ID_FOR_SRP || account.Username, chosen, first.Session);
  const { AuthenticationResult } = await login(chosen);
  await accounts.session(AuthenticationResult.IdToken, AuthenticationResult.RefreshToken);
  const dashboard = await fetch(origin + '/app', { headers: { Cookie: cookie }, redirect: 'error' });
  assert.equal(dashboard.status, 200);
  const markup = await dashboard.text();
  assert.match(markup, /id="list-view"[^>]*aria-pressed="true"/u);
  assert.match(markup, /id="graph"[^>]*aria-pressed="false"/u);
  for (const id of ['map', 'auto-filter', 'organizer', 'json-view']) assert.ok(markup.includes(`id="${id}"`));
  async function api(path, method = 'GET', body, headers = {}) {
    if (method === 'DELETE' && /\/memories\/[a-f0-9-]+$/u.test(path)) {
      const { memory } = await api(path);
      body = { version: memory.version, createdAt: memory.createdAt, graphVersion: memory.graphVersion ?? 0, permanent: true };
    }
    const response = await fetch(origin + '/api' + path, { method, redirect: 'error',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  const { profiles } = await api('/profiles');
  const work = profiles.find(p => p.name === 'Work');
  const personal = profiles.find(p => p.name === 'Personal');
  assert.ok(work && personal);
  const path = '/profiles/' + work.id;
  async function agent(permission, profileId = work.id, autoSave, upgrade = false) {
    const { key, connection } = await api('/remote-connections', 'POST', {
      profileId, label: 'Smoke ' + permission, permission, autoSave, authentication: 'token', client: 'token',
    });
    const revoke = () => api('/remote-connections/' + connection.id, 'DELETE');
    cleanup.push(revoke);
    let access = key;
    let exchange;
    if (upgrade) {
      const service = await api('/remote-connections/' + connection.id + '/renewal', 'POST', {});
      const split = service.key.lastIndexOf('.');
      const auth = Buffer.from(service.key.slice(0, split) + ':' + service.key.slice(split + 1)).toString('base64');
      exchange = () => fetch(origin + '/oauth/token', { method: 'POST', redirect: 'error', headers: { Authorization: 'Basic ' + auth },
        body: new URLSearchParams({ grant_type: 'client_credentials' }) });
      for (let i = 0; i < 2; i++) {
        const response = await exchange();
        assert.equal(response.status, 200);
        const grant = await response.json();
        assert.equal(grant.connection.id, connection.id);
        assert.equal(grant.connection.profileId, profileId);
        assert.equal(grant.scope, permission);
        assert.ok(grant.access_token.startsWith('mza_') && grant.access_token !== access);
        access = grant.access_token;
      }
    }
    const client = new Client({ name: 'memeriz-live-check', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + access } },
    }));
    cleanup.push(() => client.close());
    return { client, revoke, id: connection.id, exchange, access };
  }
  const { client: reader, revoke, id: readerId, exchange } = await agent('read', work.id, false, true);
  const { client: writer, id: writerId, access: writerToken } = await agent('edit');
  const { profile: evaluation } = await api('/profiles', 'POST', { name: 'Recall evaluation' });
  const evaluationPath = '/profiles/' + evaluation.id + '/memories';
  const { client: evaluator } = await agent('read', evaluation.id);
  for (const [title, body] of recallNotes) {
    const { memory } = await api(evaluationPath, 'POST', { title, body, kind: 'Fact' });
    cleanup.push(() => api(evaluationPath + '/' + memory.id, 'DELETE'));
  }
  const seededAt = Date.now();
  const config = await api('/config');
  const readerTools = ['search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context', 'get_context',
    'list_projects', 'get_project_brief', ...(config.skills ? ['list_skills', 'get_skill'] : [])];
  assert.deepEqual((await reader.listTools()).tools.map(t => t.name).sort(), readerTools.sort());
  const input = { title: 'My dogs name is Jack', body: 'Initial content.', kind: 'Fact' };
  const added = await writer.callTool({ name: 'remember', arguments: input });
  const { id, version } = added.structuredContent.memory;
  cleanup.push(() => api(path + '/memories/' + id, 'DELETE'));
  await writer.callTool({ name: 'edit_memory', arguments: { ...input, id, version, body: 'Updated content.' } });
  const read = await reader.callTool({ name: 'get_memory', arguments: { id } });
  assert.equal(read.structuredContent.memory.body, 'Updated content.');
  const history = await api(path + '/read-history');
  assert.ok(history.events.some(event => event.connectionId === readerId && event.memoryId === id));
  const access = await api(path + '/agent-access?receipt=' + id);
  assert.ok(access.connections.find(row => row.id === readerId)?.openReceipt > 0);
  const search = (client, query) => client.callTool({ name: 'search_memory', arguments: { query } });
  const found = await search(reader, 'What’s my dog’s name?');
  assert.equal(found.structuredContent.results[0].id, id);
  const { client: other } = await agent('read', personal.id);
  const handoff = (await writer.callTool({ name: 'prepare_handoff', arguments: { id } })).structuredContent;
  assert.equal(handoff.profile.id, work.id);
  assert.equal(handoff.workspace, origin);
  assert.ok(handoff.prompt.includes(id) && !handoff.prompt.includes('Updated content.'));
  assert.equal((await reader.callTool({ name: 'get_memory', arguments: { id: handoff.id } })).structuredContent.memory.body, 'Updated content.');
  assert.equal((await other.callTool({ name: 'prepare_handoff', arguments: { id } })).isError, true);
  if (config.files) {
    assert.match(markup, /id="files-view"/u);
    await checkFiles({ hosted: true, api, path, personal, writer, writerId, reader, readerId, memoryId: id });
    await checkHistory({ api, path, origin, writerId, writerToken, reader });
    await checkBackup({ api, profile: personal, cleanup });
    console.log('Verified unified search, revocation, versioned source sync and profile backup.');
  }
  {
    const ids = [];
    try {
      for (const body of ['I prefer dark mode.', 'I prefer light mode.']) {
        const { memory } = await api(path + '/memories', 'POST', { title: 'QA theme', kind: 'Preference', body });
        ids.push(memory.id);
      }
      const pair = (await api(path + '/review')).proposals.find(p => p.from.id === ids[1] && p.to?.id === ids[0]);
      assert.ok(pair?.conflict);
      await api(path + '/review', 'POST', { key: pair.key, action: 'supersedes', from: ids[1], to: ids[0] });
      assert.equal((await api(path + '/memories/' + ids[0])).memory.status, 'superseded');
    } finally {
      for (const memoryId of ids) await api(path + '/memories/' + memoryId, 'DELETE');
    }
  }
  if (config.skills) {
    const bundle = { name: 'smoke-skill', files: [{ path: 'SKILL.md', data: Buffer.from('---\nname: smoke-skill\ndescription: Test a hosted skill.\n---\n# Synthetic skill').toString('base64') }] };
    const pinned = await api(path + '/skills', 'POST', bundle);
    assert.deepEqual(await api(path + '/skills', 'POST', bundle), pinned);
    assert.deepEqual(await api(path + '/skills/' + pinned.name + '/' + pinned.version), bundle);
    assert.deepEqual(JSON.parse((await reader.callTool({ name: 'list_skills', arguments: {} })).content[0].text), [pinned]);
    assert.deepEqual(JSON.parse((await reader.callTool({ name: 'get_skill', arguments: pinned })).content[0].text), bundle);
    assert.equal((await other.callTool({ name: 'get_skill', arguments: pinned })).isError, true);
    const { user } = await api('/session');
    console.log('Verified skill bundle for test cleanup', 'skills/' +
      createHash('sha256').update(JSON.stringify([user.id, work.id])).digest('hex') + '/' + pinned.name + '/' + pinned.version);
  }
  assert.deepEqual((await search(other, 'whats my dogs name')).structuredContent.results, []);
  const list = await api(path + '/memories');
  assert.equal(list.items.find(m => m.id === id).lastEditor, 'Smoke edit');
  const challenge = () => api(path + '/recall-sample', 'POST', { connectionId: readerId });
  const probe = await challenge();
  assert.notEqual((await challenge()).id, probe.id);
  const receipt = async () => (await api(path + '/agent-access?receipt=' + probe.id)).connections.find(c => c.id === readerId);
  assert.deepEqual((await search(writer, probe.question)).structuredContent.results, []);
  assert.deepEqual((await search(other, probe.question)).structuredContent.results, []);
  assert.equal((await receipt()).sampleReceipt, 0);
  assert.equal((await search(reader, probe.question)).structuredContent.results[0].id, probe.id);
  await search(reader, 'nonexistent');
  assert.ok((await receipt()).sampleReceipt > 0);
  assert.ok(!JSON.stringify((await api(path + '/read-history')).events).includes(probe.id));
  assert.ok((await reader.callTool({ name: 'get_memory', arguments: { id: probe.id } })).isError);
  assert.deepEqual((await api(path + '/memories')).items.map(row => row.id), list.items.map(row => row.id));
  const edited = await api(path + '/memories/' + id, 'PATCH', { ...input, version: 2, body: 'Dashboard edit.' });
  assert.equal(edited.memory.version, 3);
  // Stay within the disposable account. No invitation, email or second user.
  assert.ok(markup.includes('id="teams-page"'));
  assert.ok((await api('/teams/activity/' + work.id)).events.some(event => event.action === 'memory.edited' && event.resourceId === id));
  const { team } = await api('/teams', 'POST', { name: 'Team smoke test', alias: 'Owner' });
  const teamPath = '/teams/' + team.id;
  try {
    assert.equal(team.role, 'owner');
    assert.deepEqual(team.notes, []);
    assert.ok((await api('/teams')).teams.some(item => item.id === team.id));
    await api(teamPath + '/notes', 'POST', { title: 'Smoke decision', kind: 'Decision', body: 'Review the prototype.' });
    const shared = (await api(teamPath)).team;
    assert.equal(shared.notes[0].body, 'Review the prototype.');
    assert.equal(shared.events[0].action, 'note.created');
  } finally {
    await api(teamPath, 'DELETE');
  }
  assert.ok(!(await api('/teams')).teams.some(item => item.id === team.id));
  console.log('Verified private profile activity, team creation, shared decision, team history and removal.');
  // Graph operations require two real notes. The connection check never creates one.
  const { memory: sample } = await api(path + '/memories', 'POST', {
    title: 'Trailhead project check-in', kind: 'Fact', body: 'The Trailhead project check-in is on Thursday.',
  });
  const projectQuestion = 'When is the Trailhead project check-in?';
  cleanup.push(() => api(path + '/memories/' + sample.id, 'DELETE'));
  const page = await api(path + '/export');
  assert.equal(page.items.find(m => m.id === id).body, 'Dashboard edit.');
  const graphPath = path + '/memories/' + id + '/related';
  const edge = { from: id, to: sample.id, type: 'depends_on' };
  // Compare the complete dashboard payload so body, editor and revision fields cannot leak.
  async function checkMap(links, status = 'active') {
    const map = await api(path + '/graph');
    const items = page.items.map(({ id: nodeId, title, kind, updatedAt }) => ({
      id: nodeId, title, kind, updatedAt, status: nodeId === id ? status : 'active', links,
    }));
    assert.deepEqual(map, { items, next: null });
    return items;
  }
  const linkResult = await writer.callTool({ name: 'link_memories', arguments: edge });
  assert.ok(linkResult.structuredContent?.ok, 'Edit grant can link two notes');
  const nodes = await checkMap([edge]);
  assert.equal(nodes.length, 2);
  assert.deepEqual(await api(path + '/graph?after=' + nodes[0].id), { items: nodes.slice(1), next: null });
  assert.deepEqual(await api('/profiles/' + personal.id + '/graph'), { items: [], next: null });
  const related = await reader.callTool({ name: 'get_related_memories', arguments: { id: sample.id } });
  assert.equal(related.structuredContent.links[0].memory.id, id);
  assert.equal((await other.callTool({ name: 'get_related_memories', arguments: { id } })).isError, true);
  const project = await reader.callTool({ name: 'get_project_context', arguments: { query: projectQuestion } });
  assert.deepEqual(project.structuredContent.links, [edge]);
  const promptContext = async query => (await reader.callTool({ name: 'get_context',
    arguments: { query, project: true, forPrompt: true } })).structuredContent;
  assert.deepEqual((await promptContext(input.title)).links, [edge]);
  assert.deepEqual((await promptContext(projectQuestion)).results.map(note => note.id), [sample.id]);
  assert.deepEqual((await api(path + '/export')).items.find(m => m.id === id).links, [edge]);
  await api(graphPath, 'POST', { action: 'unlink', ...edge });
  await api(graphPath, 'POST', { action: 'status', status: 'archived' });
  await checkMap([], 'archived');
  assert.ok(!(await search(reader, input.title)).structuredContent.results.some(row => row.id === id));
  await api(graphPath, 'POST', { action: 'status', status: 'active' });
  const superseded = await writer.callTool({ name: 'supersede_memory', arguments: { previousId: id, replacementId: sample.id } });
  assert.ok(superseded.structuredContent?.ok);
  await checkMap([{ from: sample.id, to: id, type: 'supersedes' }], 'superseded');
  assert.equal((await api(graphPath)).status, 'superseded');
  assert.ok(!(await search(reader, input.title)).structuredContent.results.some(row => row.id === id));
  assert.equal((await search(reader, 'Previous ' + input.title)).structuredContent.results[0]?.id, id);
  await api(graphPath, 'POST', { action: 'unlink', type: 'supersedes', from: sample.id, to: id });
  assert.equal((await api(graphPath)).status, 'active');
  await checkMap([]);
  console.log('Verified dashboard graph metadata, cursor, profile isolation, backlinks, archive, historical recall and restoration.');
  const { user } = await api('/session');
  const clients = ['claude', 'codex'].map(client => {
    const secret = randomBytes(32).toString('base64url');
    const id = randomUUID();
    return { client, id, secret, hash: createHash('sha256').update(secret).digest('hex'),
      permission: client === 'claude' ? 'edit' : 'read' };
  });
  await api('/project-approval', 'POST', { owner: user.id, profileId: work.id, project: 'Smoke project',
    deadline: Date.now() + 300000, agents: clients.map(({ secret, ...agent }) => agent) });
  const paired = [];
  for (const agent of clients) {
    cleanup.push(() => api('/remote-connections/' + agent.id, 'DELETE'));
    const client = new Client({ name: agent.client, version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer mz_' + user.id + '.' + agent.id + '.' + agent.secret } },
    }));
    cleanup.push(() => client.close());
    paired.push(client);
  }
  const decision = { title: 'Package choice', body: 'We use pnpm for this project.', kind: 'Workflow', deduplicate: true };
  const captured = await paired[0].callTool({ name: 'remember', arguments: decision });
  const decisionId = captured.structuredContent.memory.id;
  cleanup.push(() => api(path + '/memories/' + decisionId, 'DELETE'));
  const replay = await paired[0].callTool({ name: 'remember', arguments: decision });
  assert.equal(replay.structuredContent.memory.id, decisionId);
  assert.equal((await search(paired[1], 'How should I install dependencies here?')).structuredContent.results[0].id, decisionId);
  assert.deepEqual((await search(other, 'How should I install dependencies here?')).structuredContent.results, []);
  const capture = statement => writer.callTool({ name: 'auto_save_memory', arguments: { statement } });
  const toggle = autoSave => api('/remote-connections/' + writerId, 'PATCH', { autoSave });
  assert.ok((await writer.listTools()).tools.some(t => t.name === 'auto_save_memory'));
  assert.ok((await paired[0].listTools()).tools.some(t => t.name === 'auto_save_memory'));
  assert.ok(!(await paired[1].listTools()).tools.some(t => t.name === 'auto_save_memory'));
  const { client: optedOut } = await agent('write', work.id, false);
  assert.ok(!(await optedOut.listTools()).tools.some(t => t.name === 'auto_save_memory'));
  const captureResults = await Promise.all([capture('I prefer dark mode.'), capture('I prefer dark theme.')]);
  assert.deepEqual(captureResults.map(r => r.structuredContent?.status).sort(), ['duplicate', 'saved']);
  const captureId = captureResults[0].structuredContent.id;
  assert.equal((await capture('I prefer light mode.')).structuredContent.status, 'conflict');
  assert.equal((await capture('Maybe I prefer light mode.')).structuredContent.status, 'skipped');
  assert.equal((await capture('We use npm for this repo.')).structuredContent.status, 'conflict');
  assert.equal((await search(reader, 'dark mode')).structuredContent.results[0].id, captureId);
  assert.deepEqual((await search(other, 'dark mode')).structuredContent.results, []);
  const detail = (await api(path + '/memories/' + captureId)).memory;
  assert.equal(detail.sourceLabel, 'Smoke edit');
  assert.equal(detail.version, 1);
  const captureGraph = path + '/memories/' + captureId + '/related';
  await api(captureGraph, 'POST', { action: 'status', status: 'archived' });
  const replacement = await api(path + '/auto-save', 'POST', { statement: 'I prefer light mode.' });
  assert.equal(replacement.status, 'saved');
  assert.notEqual(replacement.id, captureId);
  await api(captureGraph, 'POST', { action: 'link', type: 'related_to', from: captureId, to: replacement.id });
  await api(path + '/auto-save/' + captureId + '/undo', 'POST', { receipt: detail.autoReceipt });
  assert.deepEqual((await api(path + '/memories/' + replacement.id + '/related')).links, []);
  await api(path + '/auto-save/' + replacement.id + '/undo', 'POST', { receipt: replacement.receipt });
  const chat = await api(path + '/auto-save', 'POST', { statement: 'I prefer light mode.' });
  assert.equal(chat.status, 'saved');
  assert.equal((await api(path + '/memories/' + chat.id)).memory.sourceLabel, 'ChatGPT');
  await api(path + '/auto-save/' + chat.id + '/undo', 'POST', { receipt: chat.receipt });
  await toggle(false);
  assert.ok(!(await writer.listTools()).tools.some(t => t.name === 'auto_save_memory'));
  assert.ok((await capture('I prefer light mode.')).isError);
  console.log('Live default auto-save, explicit opt-out, simultaneous capture, deduplication, conflict protection, scope, source, undo and disable passed.');
  // The same question should return different answers when both profiles have a matching fact.
  async function share(profile) {
    const controller = new AbortController();
    const tools = new Map();
    await registerMemoryTools({ registerTool: tool => tools.set(tool.name, tool.execute) }, {
      workspace: origin, profile, api: (path, method, body) => api(path, method, body, { 'X-Memrize-Client': 'chatgpt' }),
      allowDrafts: true, autoSave: true, onCapture() {}, signal: controller.signal,
    });
    return { tools, controller };
  }
  const workShare = await share(work);
  const workFact = 'My cat is named Clover.';
  const personalFact = 'My cat is named Saffron.';
  const question = "What's my cat's name?";
  const workSave = await workShare.tools.get('auto_save_memory')({ statement: workFact });
  assert.equal(workSave.status, 'saved');
  cleanup.push(() => api(path + '/memories/' + workSave.id, 'DELETE'));
  const personalWriter = await agent('write', personal.id);
  const personalSave = (await personalWriter.client.callTool({
    name: 'auto_save_memory', arguments: { statement: personalFact },
  })).structuredContent;
  assert.equal(personalSave.status, 'saved');
  cleanup.push(() => api('/profiles/' + personal.id + '/memories/' + personalSave.id, 'DELETE'));
  assert.notEqual(workSave.id, personalSave.id);
  for (const [client, expected, excluded] of [[paired[1], workSave.id, personalSave.id], [other, personalSave.id, workSave.id]]) {
    const { results } = (await search(client, question)).structuredContent;
    assert.equal(results[0]?.id, expected);
    assert.ok(results.every(row => row.id !== excluded));
  }
  workShare.controller.abort();
  await assert.rejects(workShare.tools.get('search_memory')({ query: question }), { name: 'AbortError' });
  const personalShare = await share(personal);
  try {
    assert.equal((await personalShare.tools.get('memrize_profile')({})).profile, 'Personal');
    const { results } = await personalShare.tools.get('search_memory')({ query: question });
    assert.equal(results[0]?.id, personalSave.id);
    assert.ok(results.every(row => row.id !== workSave.id));
    assert.equal((await personalShare.tools.get('get_memory')({ id: personalSave.id })).body, personalFact);
    const reference = await personalShare.tools.get('prepare_handoff')({ id: personalSave.id });
    assert.equal(reference.profile.id, personal.id);
    assert.equal((await other.callTool({ name: 'get_memory', arguments: { id: reference.id } })).structuredContent.memory.body, personalFact);
  } finally {
    personalShare.controller.abort();
  }
  console.log('Browser-to-MCP and MCP-to-browser recall, conflicting facts in two populated profiles, and stop-sharing passed.');
  await revoke();
  assert.ok(!(await api('/remote-connections')).connections.some(connection => connection.id === readerId));
  await assert.rejects(reader.listTools());
  assert.equal((await exchange()).status, 401);
  console.log('Renewed twice with unchanged scope. Revocation blocked both the access token and the installation credential.');
  assert.equal((await search(paired[1], question)).structuredContent.results[0]?.id, workSave.id);
  // Let these records age out of the recent-write fallback to exercise actual index retrieval.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, seededAt + 65000 - Date.now())));
  for (const [question, expected] of recallQuestions) {
    const dashboard = await api(evaluationPath + '?' + new URLSearchParams({ q: question, limit: '3' }));
    assert.equal(dashboard.items[0]?.title, expected, 'Dashboard: ' + question);
    const agentResult = await evaluator.callTool({ name: 'search_memory', arguments: { query: question, limit: 3 } });
    assert.equal(agentResult.structuredContent?.results[0]?.title, expected, 'MCP: ' + question);
  }
  console.log('Verified all', recallQuestions.length, 'indexed recall questions through the dashboard API and MCP.');
  assert.deepEqual((await search(evaluator, 'lunar telescope')).structuredContent.results, []);
  const indexTestNotes = new Set();
  cleanup.push(async () => {
    for (const id of indexTestNotes) await api(path + '/memories/' + id, 'DELETE');
  });
  const manualInput = { title: 'Smoke home city', body: 'I live in Austin.', kind: 'Fact' };
  const importedInput = { title: 'Smoke editor', body: 'I prefer Vim.', kind: 'Preference' };
  const { memory: manual } = await api(path + '/memories', 'POST', manualInput);
  indexTestNotes.add(manual.id);
  assert.equal((await api(path + '/import', 'POST', { memories: [importedInput], preview: false })).added, 1);
  const imported = (await api(path + '/export')).items.find(note => note.title === importedInput.title);
  assert.ok(imported);
  indexTestNotes.add(imported.id);
  const browserCapture = async statement => {
    const outcome = await api(path + '/auto-save', 'POST', { statement });
    if (outcome.status === 'saved') indexTestNotes.add(outcome.id);
    return outcome;
  };
  assert.deepEqual(await browserCapture(manualInput.body), { status: 'duplicate', id: manual.id });
  assert.deepEqual(await browserCapture('I live in Boston.'), { status: 'conflict', id: manual.id });
  const importedCheck = await paired[0].callTool({ name: 'auto_save_memory', arguments: { statement: importedInput.body } });
  if (importedCheck.structuredContent?.status === 'saved') indexTestNotes.add(importedCheck.structuredContent.id);
  assert.deepEqual(importedCheck.structuredContent, { status: 'duplicate', id: imported.id });
  await api(path + '/memories/' + manual.id, 'PATCH', { ...importedInput, body: 'I prefer Emacs.', version: manual.version });
  assert.equal((await browserCapture(manualInput.body)).status, 'saved');
  // A conflicting entry must win even when another memory matches the submitted preference.
  assert.deepEqual(await browserCapture(importedInput.body), { status: 'conflict', id: manual.id });
  await api(path + '/memories/' + manual.id, 'DELETE');
  indexTestNotes.delete(manual.id);
  assert.deepEqual(await browserCapture(importedInput.body), { status: 'duplicate', id: imported.id });
  console.log('Verified auto-save after manual save, import, subject-changing edit and delete through the hosted API and MCP.');
  {
    const { projectId } = await api(path + '/projects', 'POST',
      { name: 'Harbor', aliases: ['Seaport'], description: 'QA shipping plans' });
    cleanup.push(() => api(path + '/memories/' + projectId, 'DELETE'));
    const { memory } = await api(path + '/memories', 'POST',
      { title: 'Decision · Shipping', kind: 'Fact', body: 'OPS-355 ships from Dover.' });
    cleanup.push(() => api(path + '/memories/' + memory.id, 'DELETE'));
    await api(path + '/memories/' + memory.id + '/related', 'POST',
      { action: 'link', type: 'part_of', from: memory.id, to: projectId });
    const readProject = async (name, args) => (await writer.callTool({ name, arguments: args })).structuredContent;
    assert.equal((await readProject('list_projects', {})).projects.find(p => p.id === projectId)?.count, 1);
    assert.equal((await readProject('get_context', { projectName: 'Seaport' })).projectId, projectId);
    const brief = await readProject('get_project_brief', { projectId });
    assert.equal(brief.decisions[0].id, memory.id);
    assert.equal((await readProject('search_memory', { projectId, query: 'OPS-355' })).results[0].id, memory.id);
    await api(path + '/memories/' + memory.id, 'PATCH',
      { title: memory.title, kind: memory.kind, version: memory.version, body: 'OPS-355 ships from Hull.' });
    const update = await api(path + '/projects/' + projectId + '?since=' + brief.asOf);
    assert.equal(update.changedCount, 1);
    assert.equal(update.changed[0].version, memory.version + 1);
    assert.ok((await other.callTool({ name: 'get_project_brief', arguments: { projectId } })).isError);
    console.log('Verified project membership, alias resolution, scoped search, briefing revisions and profile isolation.');
  }
  console.log('Live Cognito login, cross-agent question recall, profile isolation, sample verification, edit attribution, grouped project approval, idempotent decision capture, package-manager recall, export and revocation passed.');
} finally {
  try {
    for (const action of cleanup.reverse()) await action();
  } finally {
    await cognito.send(new AdminDeleteUserCommand(account));
  }
}
