import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { digest, token } from '../src/security.js';
import { changeGraph, projectContext, relatedMemories, replacementFor, searchNotes } from '../src/memory-graph.js';
import { importRelationships, planImport, profileExport } from '../public/memory-graph.js';

function fixture(t) {
  const store = new Store(':memory:');
  const now = Date.now(), session = token();
  store.initialInvite('test@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'password', digest(session), now, now + 60000);
  const [{ id: work }, { id: personal }] = store.profiles(owner.id);
  const save = (title, body, profile = work) => store.createMemory(profile, { title, body, kind: 'Fact' }, 'user', owner.email, now).id;
  const link = (from, to, type, action = 'link') => changeGraph(store, work, from, { action, from, to, type });
  const status = (id, status) => changeGraph(store, work, id, { action: 'status', status });
  const info = id => relatedMemories(store, work, id);
  const context = (query, limit = 10) => projectContext(store, work, { query, limit });
  t.after(() => store.close());
  return { store, owner, work, personal, session, save, link, status, info, context };
}

test('suggestions stay private, are recomputed, and change no status without a confirmed link', async t => {
  const { store, save, link, status, info, work, personal, context } = fixture(t);
  const one = save('Editor theme', 'I prefer dark mode.');
  const two = save('UI setting', 'I prefer light mode.');
  const secret = save('Other preference', 'I prefer system mode.', personal);
  const data = await info(one);
  assert.deepEqual(data.links, []);
  assert.equal(data.status, 'active');
  assert.equal(data.suggestions[0].memory.id, two);
  assert.equal(data.suggestions[0].type, 'contradicts');
  assert.ok(!JSON.stringify(data).includes(secret));
  assert.equal((await link(one, secret, 'contradicts')).code, 404);
  assert.equal((await link(one, one, 'related_to')).code, 400);
  assert.ok((await link(one, two, 'contradicts')).ok);
  assert.equal((await link(two, one, 'contradicts')).unchanged, true);
  assert.equal((await info(two)).status, 'conflicting');
  assert.equal((await status(one, 'active')).code, 409);
  assert.equal((await context('dark mode')).results[0].status, 'conflicting');
  assert.ok((await link(two, one, 'supersedes')).ok);
  assert.equal((await info(one)).status, 'superseded');
  assert.equal((await info(two)).status, 'active');
  assert.equal((await info(two)).links.length, 1);
  assert.equal((await link(one, two, 'supersedes')).code, 409);
  assert.deepEqual((await context('dark mode')).results, []);
  assert.deepEqual((await context('previous dark mode')).results.map(m => m.id), [one, two]);
  assert.ok((await link(two, one, 'supersedes', 'unlink')).ok);
  assert.equal((await info(one)).status, 'active');
  store.editMemory(work, two, { title: 'Groceries', body: 'Buy oranges.', kind: 'Note', version: 1 }, Date.now(), 'QA');
  assert.deepEqual((await info(one)).suggestions, []);
});

test('project context expands confirmed links by one hop, handles cycles and honors the budget and archive', async t => {
  const { save, link, context, info, status } = fixture(t);
  const ship = save('Atlas launch', 'Ship on Friday.');
  const approval = save('Approval', 'Consult the DBA.');
  const owner = save('Owner', 'Talk to Sarah.');
  assert.ok((await link(ship, approval, 'depends_on')).ok);
  assert.ok((await link(approval, owner, 'part_of')).ok);
  assert.ok((await link(approval, ship, 'decided_because')).ok);
  assert.deepEqual((await context('Atlas', 1)).links, []);
  const result = await context('Atlas');
  assert.deepEqual(result.results.map(row => row.id), [ship, approval]);
  assert.deepEqual(result.links.map(edge => edge.type).sort(), ['decided_because', 'depends_on']);
  assert.deepEqual(await context('lunar telescope'), { results: [], links: [] });
  assert.ok((await status(approval, 'archived')).ok);
  assert.deepEqual((await context('Atlas')).results.map(row => row.id), [ship]);
  assert.equal((await info(ship)).links[0].memory.status, 'archived');
  assert.equal((await info(approval)).status, 'archived');
  assert.ok((await status(approval, 'pinned')).ok);
  assert.equal((await context('Atlas')).results[1].status, 'pinned');
});

test('dashboard import remaps duplicate notes and restores links, flags and chains without trusting input IDs', async t => {
  const { store, work, personal, save, link, status, session } = fixture(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function api(profile, path, body, expected = 200) {
    const response = await fetch(origin + '/api/profiles/' + profile + path, {
      method: body ? 'POST' : 'GET', headers: { Origin: origin, Cookie: 'memory_session=' + session, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  const a = save('One', 'Decide'), b = save('Two', 'Implement'), c = save('Three', 'Deploy');
  const existing = save('One', 'Decide', personal);
  await link(b, a, 'supersedes');
  await link(c, b, 'supersedes');
  await status(c, 'pinned');
  const file = profileExport({ id: work, name: 'Work' }, (await api(work, '/export')).items);
  const plan = planImport(file, ['Fact']);
  const imported = await api(personal, '/import', { memories: plan.items, mapping: true, preview: false });
  assert.equal(imported.added, 2);
  assert.ok(imported.ids.includes(existing));
  const restore = () => importRelationships(plan, imported.ids, body => api(personal, '/relationships/import', body), () => true);
  assert.deepEqual(await restore(), { applied: 3, skipped: 0 });
  assert.deepEqual(await restore(), { applied: 0, skipped: 3 });
  const graph = await api(personal, '/memories/' + existing + '/related');
  assert.equal(graph.status, 'superseded');
  assert.equal(graph.links[0].memory.title, 'Two');
  assert.ok(imported.ids.includes(graph.links[0].from));
  assert.equal((await api(personal, '/project-context?query=Three')).results[0].status, 'pinned');
  const path = '/memories/' + existing + '/related';
  await api(personal, path, { action: 'link', from: existing, to: c, type: 'part_of' }, 404);
  await api(personal, path, { action: 'link', from: a, to: b, type: 'part_of' }, 400);
  await api(personal, path, { action: 'status', status: 'superseded' }, 400);
  await api(personal, path, { action: 'unlink', type: 'supersedes', from: graph.links[0].from, to: existing });
  assert.equal((await api(personal, path)).status, 'active');
});

test('a replacement requires reciprocal links in the same profile and a current endpoint', async () => {
  const previous = { id: 'a', status: 'superseded', links: [{ type: 'supersedes', from: 'b', to: 'a' }] };
  const next = { id: 'b', links: [] };
  const rows = new Map([['a', previous]]);
  const store = { graphRows: (profile, ids) => {
    assert.equal(profile, 'work');
    return ids.map(id => rows.get(id));
  } };
  const open = () => replacementFor(store, 'work', 'a');
  assert.equal(await open(), undefined);
  rows.set('b', next);
  assert.equal(await open(), undefined);
  next.links.push(previous.links[0]);
  next.status = 'conflicting';
  assert.deepEqual(await open(), { id: 'b', status: 'conflicting' });
  next.status = 'superseded';
  const cycle = { type: 'supersedes', from: 'a', to: 'b' };
  next.links.push(cycle);
  previous.links.push(cycle);
  assert.equal(await open(), undefined);
});

test('partial suggestions need a single literal name and cannot cross a project boundary', async t => {
  const { store, work, save, link, status, context } = fixture(t);
  const project = save('Project · Harbor', 'Harbor');
  const other = save('Project · Summit', 'Summit');
  const note = save('Design', 'Find copperleaf at the workshop.');
  const query = 'agenda copperleaf';
  const search = projectId => searchNotes(store, work, { query, projectId, limit: 1 });
  const suggestion = { results: [], suggestion: { id: note, unmatched: 'agenda' } };
  assert.deepEqual(await search(), suggestion);
  assert.deepEqual((await context(query)).results, []);
  assert.deepEqual(await searchNotes(store, work, { query: 'Harbor copperleaf', limit: 1 }), { results: [] });
  assert.deepEqual(await searchNotes(store, work, { query: 'agenda copper', limit: 1 }), { results: [] });
  assert.ok((await link(note, project, 'part_of')).ok);
  assert.deepEqual(await search(), { results: [] });
  assert.deepEqual(await search(other), { results: [] });
  assert.deepEqual(await search(project), suggestion);
  const second = save('Another', 'Another copperleaf item.');
  assert.ok((await link(second, project, 'part_of')).ok);
  assert.deepEqual(await search(project), { results: [] });
  await status(second, 'archived');
  await status(note, 'archived');
  assert.deepEqual(await search(project), { results: [] });
});

test('MCP graph tools enforce edit-only linking, profile boundaries and revocation', async t => {
  const { session, store, work, personal, owner, save, status, link } = fixture(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const current = save('Backend', 'Use DynamoDB.'), old = save('Legacy store', 'Use AgentCore.');
  const reason = save('Cost', 'Lower operating costs.'), secret = save('Private', 'Personal', personal);
  async function connect(permission) {
    const bearer = 'mem_' + token();
    const grant = store.createGrant(work, { permission, label: permission }, digest(bearer), Date.now(), Date.now() + 60000);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
    }));
    t.after(() => client.close());
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    assert.equal(tools.includes('link_memories'), permission === 'edit');
    assert.equal(tools.includes('supersede_memory'), permission === 'edit');
    assert.equal(tools.includes('manage_memory'), permission === 'edit');
    return { call: (name, args) => client.callTool({ name, arguments: args }), revoke: () => store.revokeGrant(owner.id, grant.id) };
  }
  const reader = await connect('read'), writer = await connect('write'), editor = await connect('edit');
  const input = { from: current, to: reason, type: 'decided_because' };
  assert.ok((await writer.call('link_memories', input)).isError);
  assert.ok((await editor.call('link_memories', { ...input, to: secret })).isError);
  assert.ok((await editor.call('link_memories', { ...input, type: 'supersedes' })).isError);
  assert.ok((await editor.call('link_memories', input)).structuredContent.ok);
  assert.ok((await editor.call('supersede_memory', { previousId: old, replacementId: current })).structuredContent.ok);
  const ctx = (await reader.call('get_project_context', { query: 'DynamoDB' })).structuredContent;
  assert.deepEqual(ctx.results.map(m => m.id), [current, reason]);
  assert.deepEqual(ctx.links, [input]);
  const graph = (await reader.call('get_related_memories', { id: current })).structuredContent;
  assert.equal(graph.links.length, 2);
  assert.ok(!JSON.stringify(graph).includes(session));
  assert.ok(!JSON.stringify(graph).includes(owner.email));
  assert.ok((await reader.call('get_related_memories', { id: secret })).isError);
  const openOld = async () => (await reader.call('get_memory', { id: old })).structuredContent;
  const first = await openOld();
  assert.equal(first.memory.status, 'superseded');
  assert.equal(first.memory.body, 'Use AgentCore.');
  assert.deepEqual(first.replacement, { id: current, status: 'active' });
  assert.ok(!JSON.stringify(first).includes('DynamoDB'));
  const latest = save('New backend', 'Use SQLite.');
  assert.ok((await link(latest, current, 'supersedes')).ok);
  assert.deepEqual((await openOld()).replacement, { id: latest, status: 'active' });
  assert.ok((await status(latest, 'archived')).ok);
  assert.equal((await openOld()).replacement, undefined);
  const project = save('Project · Lake', 'Lake');
  const outside = save('Operating costs', 'Operating costs elsewhere.');
  assert.ok((await link(reason, project, 'part_of')).ok);
  const scoped = async projectId => (await reader.call('search_memory',
    { projectId, query: 'Operating costs', limit: 1 })).structuredContent.results;
  assert.deepEqual((await scoped(project)).map(m => m.id), [reason]);
  assert.deepEqual(await scoped(secret), []);
  assert.deepEqual((await scoped(outside)).map(m => m.id), [outside]);
  const related = await reader.call('search_memory', { projectId: project, query: 'notes operating' });
  assert.deepEqual(related.structuredContent.suggestion, { id: reason, unmatched: 'notes' });
  const note = save('Puddle', 'I use Puddle for planning.');
  const open = async () => (await editor.call('get_memory', { id: note })).structuredContent;
  const browse = async args => (await editor.call('search_memory', args)).structuredContent;
  const firstPage = await browse({ view: 'recent', limit: 1 });
  const rest = await browse({ view: 'recent', offset: firstPage.nextOffset, limit: 10 });
  assert.ok(firstPage.nextOffset >= 1);
  assert.equal(firstPage.results.length, 1);
  assert.ok(!rest.results.some(row => row.id === firstPage.results[0].id || row.id === secret));
  assert.ok((await reader.call('search_memory', { view: 'archived' })).isError);
  assert.ok((await editor.call('search_memory', { query: 'Puddle', view: 'recent' })).isError);
  const change = (action, changeKey, id = note) => editor.call('manage_memory', { id, action, changeKey });
  const stale = (await open()).changeKey;
  assert.ok((await change('archive', stale, secret)).isError);
  await status(note, 'pinned');
  assert.ok((await change('archive', stale)).isError);
  const currentKey = (await open()).changeKey;
  assert.equal((await change('archive', currentKey)).structuredContent.status, 'archived');
  assert.deepEqual((await browse({ query: 'Puddle' })).results, []);
  assert.ok((await browse({ view: 'archived' })).results.some(row => row.id === note));
  assert.ok((await change('restore', currentKey)).isError);
  assert.equal((await change('restore', (await open()).changeKey)).structuredContent.status, 'active');
  assert.equal((await browse({ query: 'Puddle' })).results[0].id, note);
  reader.revoke();
  await assert.rejects(openOld(), { code: 401 });
  editor.revoke();
  await assert.rejects(change('archive', currentKey), { code: 401 });
  await assert.rejects(editor.call('link_memories', input), { code: 401 });
});
