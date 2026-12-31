import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { digest, token } from '../src/security.js';
import { changeGraph, getContext, projectContext } from '../src/memory-graph.js';
import { readHistory } from '../src/read-history.js';
const recallSample = { title: 'Trailhead project check-in', body: 'The Trailhead project check-in is on Thursday.' };

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('test@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'password', digest(token()), now, now + 60000);
  const [{ id: work }, { id: personal }] = store.profiles(owner.id);
  const save = (title, body, profile = work, at = now) => store.createMemory(profile, { title, body, kind: 'Fact' }, 'user', owner.email, at).id;
  const link = async (from, to, type = 'part_of', action = 'link') =>
    assert.ok((await changeGraph(store, work, from, { action, from, to, type })).ok);
  const status = async (id, status) => assert.ok((await changeGraph(store, work, id, { action: 'status', status })).ok);
  return { store, owner, work, personal, save, link, status };
}

test('prompt context follows relevant reasons and conflicts without pulling in loose links or dependents', async t => {
  const { store, work, save, link, status } = fixture(t);
  const anchor = save('Atlas', 'Project overview.');
  const match = save('Cedar badges', 'Rotate on Fridays.');
  const reason = save('Reception', 'The desk closes at noon.');
  const dependent = save('Mail room', 'Bring stamps.');
  const loose = save('Park', 'Weekend walks.');
  for (const id of [match, reason, dependent, loose]) await link(id, anchor);
  await link(match, reason, 'decided_because');
  await link(dependent, match, 'depends_on');
  await link(loose, match, 'related_to');
  const ask = async (query, projectId) => (await getContext(store, work,
    { query, project: true, forPrompt: true, projectId, limit: 3 })).results.map(row => row.id);
  for (const scope of [undefined, anchor]) {
    assert.deepEqual(await ask('Cedar badges', scope), [match, reason]);
    assert.deepEqual(await ask('Mail room', scope), [dependent, match]);
    assert.deepEqual(await ask('Park', scope), [loose]);
    assert.deepEqual(await ask('Mountain bikes', scope), []);
  }
  await status(reason, 'archived');
  const alternative = save('Replacement schedule', 'Rotate on Mondays.');
  await link(match, alternative, 'contradicts');
  assert.deepEqual(await ask('Cedar badges'), [match, alternative]);
});

test('scope before ranking, expand only confirmed direct members and recheck exact follow-ups', async t => {
  const { store, work, personal, save, link, status } = fixture(t);
  const projectId = save('Project · Atlas', 'We maintain Atlas.');
  const choice = save('Installer', 'We use pnpm.');
  const reason = save('Reason', 'Fast reproducible builds.');
  const outside = save('Package manager', 'We use yarn.');
  const other = save('Another choice', 'We use npm.', personal);
  const archived = save('Package manager', 'We use bun.');
  const read = input => getContext(store, work, { limit: 3, projectId, ...input });
  await link(choice, projectId);
  await link(reason, projectId);
  await link(archived, projectId);
  await link(choice, reason, 'decided_because');
  await link(choice, outside, 'depends_on');
  await link(projectId, outside);
  await status(archived, 'archived');
  await status(projectId, 'pinned');
  const query = 'Package manager';
  const ctx = await read({ query });
  assert.deepEqual(ctx.results.map(row => row.id), [choice, reason, projectId]);
  assert.deepEqual(ctx.links, [
    { type: 'decided_because', from: choice, to: reason },
    { type: 'part_of', from: choice, to: projectId },
  ]);
  const preview = await projectContext(store, work, { query, projectId, limit: 1 });
  assert.deepEqual(preview.results.map(row => row.id), [choice]);
  assert.equal(preview.results[0].body, undefined);
  assert.deepEqual((await read({ ids: [projectId] })).results.map(row => row.id), [projectId]);
  const exact = await read({ ids: [outside, reason, choice] });
  assert.deepEqual(exact.results.map(row => row.id), [reason, choice]);
  assert.deepEqual(exact.links, [ctx.links[0]]);
  assert.deepEqual((await read({ ids: [outside, other, archived] })).results, []);
  assert.deepEqual(await read({ query, projectId: other }), { projectId: other, results: [], links: [] });
  await link(choice, projectId, 'part_of', 'unlink');
  assert.deepEqual((await read({ ids: [choice] })).results, []);
  assert.deepEqual((await read({ query })).results, []);
  await status(projectId, 'archived');
  assert.deepEqual(await read({ ids: [projectId, reason] }), { projectId, results: [], links: [] });
});

test('prompt project hints resolve only current anchors and never widen an ambiguous or lost scope', async t => {
  const { store, work, personal, save, link, status } = fixture(t);
  const north = save('Project · North Star', 'Routing work.');
  const comet = save('Project · Comet-2', 'Messaging work.');
  const privateId = save('Project · North Star', 'Other profile.', personal);
  const host = save('Gateway hostname', 'Use lime.test.');
  const other = save('Gateway hostname', 'Use plum.test.');
  const owner = save('Owner', 'Rose');
  const early = save('Decision · North Star · Accessibility', 'Require keyboard navigation.', work, 1000);
  const latest = save('Decision · North Star · Localization', 'Translate labels.', work, 2000);
  await link(host, north);
  await link(other, comet);
  await link(owner, north);
  await link(early, north);
  await link(latest, north);
  const hints = { first: north, recent: [comet, north], active: true };
  const ask = (query, session = hints) => getContext(store, work, { query, session, project: true, forPrompt: true, limit: 3 });
  const ids = async (...args) => (await ask(...args)).results.map(row => row.id);
  assert.deepEqual(await ids('What is the gateway hostname for North Star?'), [host]);
  assert.deepEqual(await ids('What is its gateway hostname?'), [other]);
  assert.deepEqual(await ids('Who owns the previous project?'), [owner]);
  assert.deepEqual(await ids('What is the original project gateway hostname?'), [host]);
  assert.deepEqual(await ids('What is the gateway hostname for Comet-2?'), [other]);
  assert.deepEqual(await ids('What did we decide for North Star?'), [latest]);
  assert.deepEqual(await ids('What is the accessibility decision for North Star?'), [early]);
  assert.equal((await ask('resume project north star')).projectId, north);
  assert.equal((await ask('Compare Comet-2 and North Star')).clarifyProject, true);
  const suspended = { ...hints, active: false };
  assert.equal((await ask('What is the gateway hostname?', suspended)).clarifyProject, true);
  assert.equal((await ask('Where did we leave off?', suspended)).projectId, comet);
  assert.deepEqual(await ids('Who owns that one?', { ...hints, recent: [north] }), [owner]);
  assert.deepEqual(await ids('Who is responsible for this project?', { ...hints, recent: [north] }), [owner]);
  assert.deepEqual(await ids('What is its gateway hostname?', { ...hints, recent: [privateId] }), []);
  await link(other, comet, 'part_of', 'unlink');
  assert.deepEqual(await ids('What is its gateway hostname?'), []);
  await status(north, 'archived');
  assert.deepEqual(await ids('Who owns the first project?'), []);
  await status(north, 'active');
  save('Project · North Star', 'Another team.');
  assert.equal((await ask('Resume North Star')).clarifyProject, true);
});

test('resume a named project after a long gap, prioritizing its current next step and decision', async t => {
  const { store, work, personal, save, link, status } = fixture(t);
  const past = days => Date.now() - days * 86_400_000;
  const anchor = save('Project · Atlas', 'Rebuild the order service.', work, past(90));
  const choice = save('Decision · Atlas · Database', 'Use Postgres.', work, past(84));
  const old = save('Next step · Atlas · Schema', 'Review the schema.', work, past(83));
  const next = save('Next step · Atlas · Import', 'Test the import.', work, past(81));
  const detail = save('Accessibility', 'Check keyboard navigation.', work, past(80));
  const archived = save('Next step · Atlas · Obsolete', 'Old plan.');
  const conflict = save('Decision · Atlas · Hosting', 'Unresolved.');
  const retired = save('Decision · Atlas · Legacy', 'No longer current.');
  for (const id of [old, choice, detail, next, archived, conflict, retired]) await link(id, anchor);
  await status(anchor, 'pinned');
  await status(archived, 'archived');
  await link(conflict, save('Alternative', 'Another host.'), 'contradicts');
  await link(choice, retired, 'supersedes');
  await link(save('Other project', 'Outside the project.'), anchor, 'related_to');
  save('Project · Atlas', 'Different profile.', personal);
  for (let i = 0; i < 80; i++) save('Atlas trip ' + i, 'Unrelated to Project Atlas.');
  const read = args => getContext(store, work, { projectName: 'aTlas', ...args });
  const ctx = await read();
  assert.equal(ctx.projectId, anchor);
  assert.deepEqual(ctx.results.map(row => row.id), [anchor, next, choice]);
  assert.deepEqual(ctx.links, [next, choice].map(from => ({ from, to: anchor, type: 'part_of' })));
  assert.deepEqual((await read({ query: 'keyboard navigation', limit: 2 })).results.map(row => row.id), [anchor, detail]);
  assert.deepEqual((await read({ limit: 1 })).links, []);
  await link(next, anchor, 'part_of', 'unlink');
  assert.deepEqual((await read()).results.map(row => row.id), [anchor, old, choice]);
  await status(anchor, 'archived');
  assert.deepEqual(await read(), { results: [], links: [] });
});

test('project names resolve exactly and never expand an assigned scope or guess between matches', async t => {
  const { store, work, save, link, status } = fixture(t);
  const none = { results: [], links: [] };
  const read = (projectName, projectId) => getContext(store, work, { projectName, projectId, limit: 3 });
  const bare = save('Atlas', 'Just a note.');
  save('Project Atlas Plus', 'Another project.');
  assert.deepEqual(await read('Atlas'), none);
  assert.equal((await read('Atlas', bare)).projectId, bare);
  const anchor = save('Project: Atlas', 'Project description.');
  assert.equal((await read('Atlas')).projectId, anchor);
  const second = save('Project Atlas', 'Different project.');
  assert.deepEqual(await read('Atlas'), none);
  assert.equal((await read('Atlas', second)).projectId, second);
  await status(second, 'archived');
  const member = save('Milestone', 'Finish import.');
  await link(member, bare);
  assert.deepEqual(await read('Atlas'), none);
  await status(anchor, 'archived');
  assert.deepEqual((await read('Atlas')).results.map(row => row.id), [bare, member]);
  save('Project · Atlas', 'Another match.');
  for (let i = 1; i <= 21; i++) save('Atlas', 'An unrelated note.', work, Date.now() + i);
  assert.deepEqual(await read('Atlas'), none);
  store.listMemories = () => assert.fail('A project-bound lookup must never search the profile.');
  assert.deepEqual(await read('Atlas Plus', bare), none);
  assert.deepEqual(await read('Atlas', anchor), none);
  assert.deepEqual((await read('Atlas', bare)).results.map(row => row.id), [bare, member]);
});

test('full recall reopens current rows in one batch and never uses stale previews or one-sided memberships', async () => {
  const rows = ['a', 'b', 'c'].map(id => ({ id, title: 'Atlas', body: 'Current', kind: 'Fact', version: 2 }));
  const batches = [];
  const store = {
    listMemories: () => ({ items: rows.map(({ id }) => ({ id, preview: 'Stale' })) }),
    graphRows: (profile, ids) => {
      assert.equal(profile, 'work');
      batches.push(ids);
      return rows.filter(row => ids.includes(row.id)).reverse();
    },
  };
  rows[0].links = [{ type: 'part_of', from: 'b', to: 'a' }];
  rows[2].status = 'archived';
  const ctx = await getContext(store, 'work', { query: 'Atlas', limit: 3 });
  assert.deepEqual(batches, [['a', 'b', 'c']]);
  assert.deepEqual(ctx.results.map(row => [row.id, row.body]), [['a', 'Current'], ['b', 'Current']]);
  assert.deepEqual(ctx.links, []);
  assert.deepEqual((await getContext(store, 'work', { projectId: 'a', ids: ['b'], limit: 3 })).results, []);
  assert.deepEqual(batches.slice(1), [['a'], ['b']]);
  store.listMemories = () => ({ items: [{ id: 'a', title: 'Project · Beta' }] });
  assert.deepEqual(await getContext(store, 'work', { projectName: 'Beta' }), { results: [], links: [] });
  store.listMemories = () => ({ items: rows });
  assert.deepEqual(await getContext(store, 'work', { projectName: 'Atlas' }), { results: [], links: [] });
});

test('local MCP full context is grant-bound, audited, bounded and strips editor metadata', async t => {
  const { store, work, owner, save, link } = fixture(t);
  const projectId = save(recallSample.title, recallSample.body);
  const body = 'Approved '.repeat(80).trim();
  const member = save('Meeting agenda', body);
  await link(member, projectId);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  async function connect(permission) {
    const bearer = 'mem_' + token();
    const grant = store.createGrant(work, { permission, label: permission }, digest(bearer), Date.now(), Date.now() + 60000);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + server.address().port + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
    }));
    t.after(() => client.close());
    return { grant, call: (args, name = 'get_context') => client.callTool({ name, arguments: args }) };
  }
  const reader = await connect('read');
  const input = { query: 'Trailhead', projectId };
  const full = (await reader.call(input)).structuredContent;
  assert.equal(full.profile.id, work);
  assert.equal(full.projectId, projectId);
  assert.deepEqual(full.results[1], { id: member, title: 'Meeting agenda', body, kind: 'Fact', status: 'active' });
  assert.deepEqual(full.links, [{ type: 'part_of', from: member, to: projectId }]);
  const [receipt] = (await readHistory(store, work)).events;
  assert.equal(receipt.connectionId, reader.grant.id);
  assert.equal(receipt.sampleId, undefined);
  assert.deepEqual(receipt.matches, [projectId, member]);
  assert.equal(receipt.delivery, 'context');
  assert.deepEqual(receipt.versions, { [projectId]: 1, [member]: 1 });
  assert.equal(receipt.memoryId, undefined);
  assert.deepEqual((await reader.call(input, 'get_project_context')).structuredContent.links, full.links);
  assert.deepEqual((await reader.call({ query: 'Trailhead', project: true })).structuredContent.results, full.results);
  assert.deepEqual((await reader.call({ query: 'Trailhead' })).structuredContent.results, [full.results[0]]);
  const exact = { projectId, ids: [member] };
  assert.deepEqual((await reader.call(exact)).structuredContent.results, [full.results[1]]);
  const editor = await connect('edit');
  assert.deepEqual((await editor.call(exact)).structuredContent.results, [{ ...full.results[1], version: 1 }]);
  const named = save('Project · Café-2', 'A pilot program.');
  const resumed = (await reader.call({ projectName: 'Cafe\u0301-2' })).structuredContent;
  assert.equal(resumed.projectId, named);
  assert.equal(resumed.results[0].version, undefined);
  assert.deepEqual((await readHistory(store, work)).events[0].matches, [named]);
  const session = { first: named, active: true, recent: [named] };
  for (const invalid of [{}, { ids: [member] }, { ...input, limit: 4 }, { ...input, limit: 0 },
    { ...input, session, forPrompt: true }, { session, query: 'resume project' },
    { session: { ...session, recent: Array(9).fill(named) }, forPrompt: true, query: 'resume project' },
    { ...exact, projectName: 'Atlas' }, { projectName: 'A'.repeat(61) }, { projectName: '' }, { projectName: 'a/b' },
    { ...input, ids: [member] }, { projectId, ids: [] }, { projectId, ids: [member, member] },
    { query: 'Trailhead', projectId: 'invalid' }, { ...input, profileId: work }]) {
    assert.ok((await reader.call(invalid)).isError);
  }
  store.revokeGrant(owner.id, reader.grant.id);
  await assert.rejects(reader.call(exact), { code: 401 });
});
