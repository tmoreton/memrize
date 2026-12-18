import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/http.js';
import { Store } from '../src/store.js';
import { digest, token } from '../src/security.js';
import { registerMemoryTools } from '../public/site-tools.js';
import { projectSetup, chatgptPrompt } from '../public/setup.js';

test('ChatGPT reads only the shared profile, stages changes for review, and stops on disconnect', async t => {
  const store = new Store(':memory:');
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const now = Date.now(), invite = digest(token()), cookie = token();
  store.initialInvite('site-tools@example.test', invite, now, now + 60_000);
  const user = store.acceptInvite(invite, 'unused', digest(cookie), now, now + 60_000);
  const [work, personal] = store.profiles(user.id);
  const note = { title: 'test marker', body: 'acceptance fixture', kind: 'Fact' };
  const saved = store.createMemory(work.id, note, 'user', user.email, now);
  const privateNote = store.createMemory(personal.id, note, 'user', user.email, now);

  async function api(path, method = 'GET', data) {
    const res = await fetch(origin + '/api' + path, { method, headers: { Cookie: 'memory_session=' + cookie, Origin: origin, 'X-Memrize-Client': 'chatgpt', 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    if (!res.ok) throw new Error('Workspace HTTP ' + res.status);
    return res.json();
  }
  const drafts = [];
  const captures = [];
  async function connect(allowDrafts, autoSave = false, modelAutoSave = false) {
    const tools = new Map(), controller = new AbortController();
    const lookup = await registerMemoryTools({ registerTool(def) { tools.set(def.name, def.execute); } },
      { workspace: origin, profile: work, allowDrafts, autoSave, modelAutoSave, api, onCapture: outcome => captures.push(outcome), review: draft => drafts.push(draft), signal: controller.signal });
    assert.equal(lookup, tools.get('search_memory'));
    return { tools, controller };
  }
  const accessRows = () => api('/profiles/' + work.id + '/agent-access').then(r => r.connections);
  assert.equal((await api('/profiles')).agentSetupPending, true);
  await assert.rejects(registerMemoryTools({ registerTool() { throw new Error('Registration failed'); } },
    { profile: work, api, signal: new AbortController().signal }), /Registration failed/u);
  assert.deepEqual(await accessRows(), []);
  const { tools, controller } = await connect(false);
  const onboarding = await api('/profiles');
  assert.equal(onboarding.agentSetupPending, false);
  assert.ok(onboarding.profiles.find(p => p.id === work.id).chatgptSharedAt);
  assert.equal(onboarding.profiles.find(p => p.id === personal.id).chatgptSharedAt, undefined);
  assert.equal((await accessRows())[0].id, 'chatgpt');
  assert.deepEqual([...tools.keys()], ['memrize_profile', 'search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context']);
  assert.deepEqual(await tools.get('memrize_profile')({}), {
    profile: work.name, access: 'Look up memories', scope: 'This tab only, until stopped, reloaded or closed',
  });
  const search = await tools.get('search_memory')({ query: 'marker' });
  assert.deepEqual(search.results.map(r => r.id), [saved.id]);
  assert.equal((await tools.get('get_memory')({ id: saved.id })).body, note.body);
  await assert.rejects(tools.get('get_memory')({ id: privateNote.id }), /404/u);
  const handoff = await tools.get('prepare_handoff')({ id: saved.id });
  assert.equal(handoff.workspace, origin);
  assert.equal(handoff.profile.id, work.id);
  assert.ok(handoff.prompt.includes(saved.id) && !handoff.prompt.includes(note.body));
  await assert.rejects(tools.get('prepare_handoff')({ id: privateNote.id }), /404/u);
  const linked = store.createMemory(work.id, { title: 'Approver', body: 'Ask Jo for signoff.', kind: 'Workflow' }, 'user', user.email, now);
  const edge = { from: saved.id, to: linked.id, type: 'depends_on' };
  const graph = id => '/profiles/' + work.id + '/memories/' + id + '/related';
  await api(graph(saved.id), 'POST', { action: 'link', ...edge });
  const related = tools.get('get_related_memories');
  const project = tools.get('get_project_context');
  const result = await related({ id: saved.id });
  assert.equal(result.profile, work.name);
  assert.deepEqual(result.links, [{ ...edge, memory: {
    id: linked.id, title: linked.title, kind: linked.kind, preview: linked.body, status: 'active',
  } }]);
  assert.equal((await related({ id: linked.id })).links[0].memory.id, saved.id);
  await assert.rejects(related({ id: privateNote.id }), /404/u);
  await assert.rejects(related({ id: '../profiles' }), /saved memory/u);
  await assert.rejects(project({ query: ' ' }), /short search/u);
  const context = await project({ query: 'marker' });
  assert.equal(context.profile, work.name);
  assert.deepEqual(context.links, [edge]);
  assert.deepEqual(context.results.map(m => m.id), [saved.id, linked.id]);
  await api(graph(linked.id), 'POST', { action: 'status', status: 'archived' });
  assert.deepEqual((await project({ query: 'marker' })).results.map(m => m.id), [saved.id]);
  assert.equal((await related({ id: saved.id })).links[0].memory.status, 'archived');
  store.deleteMemory(work.id, linked.id);
  assert.deepEqual((await related({ id: saved.id })).links, []);
  controller.abort();
  await assert.rejects(tools.get('search_memory')({ query: 'marker' }), { name: 'AbortError' });
  await assert.rejects(related({ id: saved.id }), { name: 'AbortError' });
  await assert.rejects(project({ query: 'marker' }), { name: 'AbortError' });
  const writable = (await connect(true)).tools;
  await writable.get('draft_memory')({ body: 'second note', kind: 'Note' });
  await writable.get('draft_memory_edit')({ id: saved.id, body: 'new body' });
  assert.equal(drafts.length, 2);
  assert.equal(drafts[1].previous.version, saved.version);
  assert.deepEqual((await api('/profiles/' + work.id + '/memories')).items.map(m => m.id), [saved.id]);
  assert.equal(store.memory(work.id, saved.id).body, note.body);
  const sample = await api('/profiles/' + work.id + '/recall-sample', 'POST', {});
  await api('/profiles/' + work.id + '/memories?q=Trailhead');
  await api('/profiles/' + work.id + '/memories/' + sample.id);
  assert.equal((await accessRows())[0].sampleSearchAt, null);
  assert.equal((await accessRows())[0].lastLookupId, saved.id);
  await writable.get('search_memory')({ query: sample.question });
  assert.equal((await accessRows())[0].sampleSearchId, sample.id);
  await writable.get('get_memory')({ id: sample.id });
  assert.equal((await accessRows())[0].lastLookupId, sample.id);
  assert.deepEqual((await api('/profiles/' + personal.id + '/agent-access')).connections, []);
  assert.equal(writable.has('auto_save_memory'), false);
  assert.equal((await connect(false, true)).tools.has('auto_save_memory'), false);
  const optedIn = await connect(true, true);
  const capture = statement => optedIn.tools.get('auto_save_memory')({ statement });
  const { id: newId, status } = await capture('I prefer dark mode.');
  assert.equal(status, 'saved');
  assert.equal(store.memory(work.id, newId).sourceLabel, 'ChatGPT');
  assert.equal(store.memory(personal.id, newId), undefined);
  assert.equal((await capture('I prefer dark theme')).status, 'duplicate');
  assert.equal((await capture('I prefer light mode')).status, 'conflict');
  assert.equal(store.memory(work.id, newId).body, 'I prefer dark mode.');
  const undo = (profileId, receipt) => api('/profiles/' + profileId + '/auto-save/' + newId + '/undo', 'POST', { receipt });
  await assert.rejects(undo(personal.id, captures[0].receipt), /409/u);
  assert.deepEqual(await undo(work.id, captures[0].receipt), { undone: true });
  await capture('I prefer light mode');
  await assert.rejects(undo(work.id, captures[0].receipt), /409/u);
  store.editMemory(work.id, newId, { title: 'Theme', body: 'I prefer light mode.', kind: 'Preference', version: 1 }, now, user.email);
  await assert.rejects(undo(work.id, captures.at(-1).receipt), /409/u);
  optedIn.controller.abort();
  await assert.rejects(capture('I live in Denver.'), { name: 'AbortError' });
  const setup = projectSetup(user.id, work.id, origin);
  assert.ok(setup.prompt.includes(setup.command));
  assert.doesNotMatch(setup.prompt, /ChatGPT desktop/iu);
  assert.doesNotMatch(chatgptPrompt(origin), /project\.py|git rev-parse|Terminal/iu);
  assert.ok(!chatgptPrompt(origin).includes(cookie));
  const organizer = id => api('/profiles/' + id + '/organizer');
  await connect(false, true, true);
  assert.equal((await organizer(work.id)).enabled, false);
  await connect(true, true, true);
  const enabled = await organizer(work.id);
  assert.ok(enabled.enabled && enabled.model && enabled.modelOnly);
  assert.equal((await organizer(personal.id)).enabled, false);
});
