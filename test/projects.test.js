import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { changeGraph, getContext, projectContext, projectMembers, searchNotes } from '../src/memory-graph.js';
import { listProjects, projectBrief } from '../src/projects.js';
import { membership, projectPage } from '../src/project-membership.js';
import { readHistory } from '../src/read-history.js';

function fixture(t) {
  const store = new Store(':memory:');
  const session = token(), now = Date.now();
  store.initialInvite('test@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'unused', digest(session), now, now + 60000);
  const [profile, other] = store.profiles(owner.id).map(row => row.id);
  const save = (title, body, target = profile, at = now, id) => store.createMemory(target, { title, body, kind: 'Fact' }, 'user', owner.email, at, id);
  const link = (from, to, action = 'link', type = 'part_of') => changeGraph(store, profile, from, { from, to, type, action });
  t.after(() => store.close());
  return { store, profile, other, save, link, owner, session };
}

test('memberships grow separately, coexist with reciprocal legacy links and only attach to the original rows', async t => {
  const { store, profile, other, save, link } = fixture(t);
  const anchor = save('Project · Harbor', 'Dispatch.');
  const projectId = anchor.id;
  const old = save('Reason', 'Because of latency.');
  const legacy = { type: 'part_of', from: old.id, to: projectId };
  assert.ok(store.updateGraph(profile, [anchor, old].map(row => ({ ...row, links: [legacy], status: 'active' }))));
  const rows = Array.from({ length: 160 }, (_, i) => save('Decision · ' + i, 'Invoice OPS-' + (100 + i) + '.'));
  for (const { id } of rows) assert.ok((await link(id, projectId)).ok);
  assert.equal((await link(rows[0].id, projectId)).unchanged, true);
  assert.equal((await link(save('Private', 'Secret', other).id, projectId)).code, 404);
  const scope = () => projectMembers(store, profile, projectId);
  assert.equal((await scope()).size, 162);
  assert.equal(store.memory(profile, projectId, true).links.length, 1);
  assert.equal((await listProjects(store, profile)).projects[0].count, 161);
  assert.equal((await projectBrief(store, other, { projectId })), null);
  assert.equal((await projectBrief(store, profile, { projectId, offset: 150 }, true)).members.length, 11);
  assert.deepEqual((await searchNotes(store, profile, { projectId, query: 'OPS-259', limit: 1 })).results.map(x => x.id), [rows.at(-1).id]);
  assert.ok((await link(old.id, projectId, 'unlink')).ok);
  assert.ok((await link(rows[0].id, projectId, 'unlink')).ok);
  assert.ok(!(await scope()).has(rows[0].id));
  assert.equal((await scope()).size, 160);
  const again = rows[1];
  assert.ok(store.deleteMemory(profile, again.id));
  save('Unrelated', 'Different lifetime', profile, again.createdAt + 1, again.id);
  assert.ok(!(await scope()).has(again.id));
  assert.equal((await listProjects(store, profile)).projects[0].count, 158);
  assert.ok(store.deleteMemory(profile, projectId));
  assert.equal((await scope()).size, 0);
  assert.equal((await listProjects(store, profile)).projects.length, 0);
  assert.ok(store.memory(profile, rows[2].id));
});

test('project highlights use distinct full notes without hiding records or collapsing conflicting evidence', async t => {
  const { store, profile, save, link } = fixture(t);
  const projectId = save('Project · Orchard', 'Orchard.').id;
  const add = async (title, body, at) => {
    const row = save(title, body, profile, at);
    assert.ok((await link(row.id, projectId)).ok);
    return row.id;
  };
  const shared = 'Confirm the release window with the project coordinator. '.repeat(3);
  const earlier = await add('Decision · Release', shared + 'Do not deploy on Fridays.', 1);
  const later = await add('Decision · Release', shared + 'Deploy on Fridays.', 2);
  const ids = [];
  for (const at of [3, 4, 5]) ids.push(await add('Decision · Storage', 'Use SQLite.', at));
  const read = () => projectBrief(store, profile, { projectId, since: 0 }, true);
  const brief = await read();
  assert.equal(brief.decisions[1].preview, brief.decisions[2].preview);
  assert.deepEqual(brief.decisions.map(row => row.id), [ids[2], later, earlier]);
  assert.deepEqual([brief.count, brief.members.length, brief.changedCount, brief.changed.length], [5, 5, 5, 5]);
  assert.ok(store.deleteMemory(profile, ids[2]));
  assert.equal((await read()).decisions[0].id, ids[1]);
  assert.ok((await link(ids[0], ids[1], 'link', 'contradicts')).ok);
  const after = await read();
  assert.deepEqual(after.conflicts.map(row => row.id), [ids[1], ids[0]]);
  assert.deepEqual(after.decisions.map(row => row.id), [later, earlier]);
});

test('hosted scoped search combines Titan similarity and text within verified membership, across pages and batches', async () => {
  const pk = 'USER#owner', profile = 'work', projectId = randomUUID();
  const make = (title, body, embedding, id = randomUUID()) => ({ pk, sk: 'MEMORY#work#' + id, id, title, body,
    version: 1, source: 'user', createdAt: 1, updatedAt: 2, kind: 'Fact', embedding });
  const anchor = make('Project · Atlas', 'Billing', [0, 1], projectId);
  const note = make('Payment incident', 'OPS-451 traced duplicate invoices to retries.', [0.9, 0.436]);
  const nearby = make('Cache incident', 'OPS-4510', [0.1, 0.995]);
  const outside = make('Foreign project', 'Invoices sent twice.', [1, 0]);
  const stale = make('Reused identifier', 'Invoices sent twice.', [1, 0]);
  const archived = { ...make('Retired', 'Invoices sent twice.', [1, 0]), status: 'archived' };
  const members = [...Array.from({ length: 27 }, () => make('Window', 'Thursday', [0, 1])), note, nearby, stale, archived];
  const rows = new Map([anchor, outside, ...members].map(row => [row.sk, row]));
  const prefix = 'LIBRARY#work#members#' + projectId + '#';
  const refs = members.map(row => ({ pk, sk: prefix + row.id, ...membership(row, anchor) }));
  refs.find(r => r.from === stale.id).memberCreated = 0;
  const calls = [];
  let down = false;
  const store = new DynamoStore({ async send(cmd) {
    const input = cmd.input;
    if (cmd.constructor.name === 'GetCommand') {
      assert.equal(input.Key.pk, pk);
      assert.ok(input.ConsistentRead);
      assert.ok(input.Key.sk.startsWith(prefix));
      return { Item: refs.find(ref => ref.sk === input.Key.sk) };
    }
    if (cmd.constructor.name === 'QueryCommand') {
      assert.equal(input.ExpressionAttributeValues[':prefix'], prefix);
      return input.ExclusiveStartKey ? { Items: refs.slice(20) } : { Items: refs.slice(0, 20), LastEvaluatedKey: { pk, sk: refs[19].sk } };
    }
    assert.equal(cmd.constructor.name, 'BatchGetCommand');
    const request = input.RequestItems.test;
    assert.ok(request.Keys.length <= 25 && request.ConsistentRead);
    return { Responses: { test: request.Keys.map(k => {
      assert.equal(k.pk, pk);
      assert.notEqual(k.sk, outside.sk);
      return structuredClone(rows.get(k.sk));
    }).filter(Boolean) } };
  } }, 'test', 'owner', async query => {
    calls.push(query);
    if (down) throw new Error('offline');
    return [1, 0];
  });
  const query = 'What caused the billing system to send invoices twice?';
  const ask = query => searchNotes(store, profile, { query, projectId, limit: 2 });
  const results = await ask(query);
  assert.deepEqual(results.results.map(row => row.id), [note.id]);
  assert.doesNotMatch(JSON.stringify(results), /embedding|memberCreated|memoryScope|lastEditor/);
  assert.equal((await projectContext(store, profile, { query, projectId, limit: 1 })).results[0].id, note.id);
  assert.equal((await getContext(store, profile, { query, projectId, limit: 1 })).results[0].id, note.id);
  assert.deepEqual(calls, [query, query, query]);
  assert.equal((await ask('OPS-4510')).results[0].id, nearby.id);
  assert.equal((await getContext(store, profile, { projectId, ids: [outside.id], limit: 3 })).results.length, 0);
  const checked = await getContext(store, profile, { projectId, ids: [note.id, outside.id], limit: 3 });
  assert.deepEqual(checked.results.map(item => item.id), [note.id]);
  assert.equal(calls.length, 3);
  down = true;
  assert.equal((await ask('duplicate invoices')).results[0].id, note.id);
  assert.deepEqual((await ask(query)).results, []);
  const brief = await projectBrief(store, profile, { projectId });
  assert.equal(brief.count, members.length - 2);
  assert.deepEqual(brief.recent.map(row => row.title).sort(), ['Cache incident', 'Payment incident', 'Window']);
});

test('project dashboard and MCP agree on aliases, linked changes, access, citations and stale decisions', async t => {
  const { store, profile, other, save, link, owner, session } = fixture(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const api = async (path, data, status = data ? 201 : 200) => {
    const response = await fetch(origin + '/api/profiles/' + profile + path, {
      method: data ? 'POST' : 'GET', headers: { Origin: origin, Cookie: 'memory_session=' + session, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data) });
    assert.equal(response.status, status);
    return response.json();
  };
  const { projectId } = await api('/projects', { name: 'Harbor', aliases: ['Bay', 'Studio'], description: 'Payments' });
  await api('/projects', { name: 'Bay', description: 'Other' }, 409);
  assert.equal((await api('/projects')).projects[0].description, 'Payments');
  const editor = store.createGrant(profile, { permission: 'edit', label: 'Editor' }, digest(token()), Date.now(), Date.now() + 60000);
  const saveAuto = text => store.autoSave(profile, text, editor.label, editor);
  assert.equal(saveAuto('Next step for Project Bay is to sign off.').status, 'skipped');
  assert.equal(saveAuto('Next step for Project Harbor is to sign off.').status, 'saved');
  const old = save('Decision · Old', 'Thursday', profile, 10);
  const active = save('Decision · New', 'Friday', profile, 20);
  for (const row of [old, active]) await link(row.id, projectId);
  await link(active.id, old.id, 'link', 'supersedes');
  const foreign = save('Project · Harbor', 'Private', other);
  const key = token();
  const grant = store.createGrant(profile, { label: 'Reader', permission: 'read' }, digest('mem_' + key), Date.now(), Date.now() + 60000);
  const rpc = async (name, args, status = 200) => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer mem_' + key,
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, status);
    if (status === 200) return (await response.json()).result;
  };
  assert.equal((await rpc('list_projects', {})).structuredContent.projects[0].count, 2);
  assert.equal((await rpc('get_context', { projectName: 'Bay' })).structuredContent.projectId, projectId);
  const brief = (await rpc('get_project_brief', { projectId, since: 21 })).structuredContent;
  assert.deepEqual(brief.decisions.map(row => row.id), [active.id]);
  assert.equal(brief.changedCount, 2);
  assert.equal(brief.nextSteps.length, 1);
  assert.doesNotMatch(JSON.stringify(brief), /Thursday|Private|@example|autoReceipt|sourceLabel/);
  assert.equal((await api('/projects/' + projectId)).members.length, 2);
  assert.equal((await api('/projects/' + projectId + '?query=Friday')).results[0].id, active.id);
  const event = (await readHistory(store, profile)).events[0];
  assert.equal(event.delivery, 'preview');
  assert.equal(event.versions[active.id], 1);
  assert.ok((await rpc('get_project_brief', { projectId: foreign.id })).isError);
  assert.ok(store.revokeGrant(owner.id, grant.id));
  await rpc('get_project_brief', { projectId }, 401);
  const page = await projectPage(store, profile, store.graphPage(profile));
  assert.equal(page.items.find(row => row.id === projectId).links.length, 3);
});
