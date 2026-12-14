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
import { recallSample } from '../src/workspace-records.js';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('test@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'password', digest(token()), now, now + 60000);
  const [{ id: work }, { id: personal }] = store.profiles(owner.id);
  const save = (title, body, profile = work) => store.createMemory(profile, { title, body, kind: 'Fact' }, 'user', owner.email, now).id;
  const link = async (from, to, type = 'part_of', action = 'link') =>
    assert.ok((await changeGraph(store, work, from, { action, from, to, type })).ok);
  const status = async (id, status) => assert.ok((await changeGraph(store, work, id, { action: 'status', status })).ok);
  return { store, owner, work, personal, save, link, status };
}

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
  assert.equal(receipt.sampleId, projectId);
  assert.deepEqual(receipt.matches, [projectId, member]);
  assert.deepEqual((await reader.call(input, 'get_project_context')).structuredContent.links, full.links);
  assert.deepEqual((await reader.call({ query: 'Trailhead', project: true })).structuredContent.results, full.results);
  assert.deepEqual((await reader.call({ query: 'Trailhead' })).structuredContent.results, [full.results[0]]);
  const exact = { projectId, ids: [member] };
  assert.deepEqual((await reader.call(exact)).structuredContent.results, [full.results[1]]);
  const editor = await connect('edit');
  assert.deepEqual((await editor.call(exact)).structuredContent.results, [{ ...full.results[1], version: 1 }]);
  for (const invalid of [{}, { ids: [member] }, { ...input, limit: 4 }, { ...input, limit: 0 },
    { ...input, ids: [member] }, { projectId, ids: [] }, { projectId, ids: [member, member] },
    { query: 'Trailhead', projectId: 'invalid' }, { ...input, profileId: work }]) {
    assert.ok((await reader.call(invalid)).isError);
  }
  store.revokeGrant(owner.id, reader.grant.id);
  await assert.rejects(reader.call(exact), { code: 401 });
});
