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

  async function api(path) {
    const res = await fetch(origin + '/api' + path, { headers: { Cookie: 'memory_session=' + cookie } });
    if (!res.ok) throw new Error('Workspace HTTP ' + res.status);
    return res.json();
  }
  const drafts = [];
  async function connect(allowDrafts) {
    const tools = new Map(), controller = new AbortController();
    await registerMemoryTools({ registerTool(def) { tools.set(def.name, def.execute); } },
      { profile: work, allowDrafts, api, review: draft => drafts.push(draft), signal: controller.signal });
    return { tools, controller };
  }
  const { tools, controller } = await connect(false);
  assert.deepEqual([...tools.keys()], ['memrize_profile', 'search_memory', 'get_memory']);
  assert.equal((await tools.get('memrize_profile')({})).profile, work.name);
  const search = await tools.get('search_memory')({ query: 'marker' });
  assert.deepEqual(search.results.map(r => r.id), [saved.id]);
  assert.equal((await tools.get('get_memory')({ id: saved.id })).body, note.body);
  await assert.rejects(tools.get('get_memory')({ id: privateNote.id }), /404/u);
  controller.abort();
  await assert.rejects(tools.get('search_memory')({ query: 'marker' }), { name: 'AbortError' });
  const writable = (await connect(true)).tools;
  await writable.get('draft_memory')({ body: 'second note', kind: 'Note' });
  await writable.get('draft_memory_edit')({ id: saved.id, body: 'new body' });
  assert.equal(drafts.length, 2);
  assert.equal(drafts[1].previous.version, saved.version);
  assert.deepEqual((await api('/profiles/' + work.id + '/memories')).items.map(m => m.id), [saved.id]);
  assert.equal(store.memory(work.id, saved.id).body, note.body);
  const setup = projectSetup(user.id, work.id, origin);
  assert.ok(setup.prompt.includes(chatgptPrompt(origin)) && setup.prompt.includes(setup.command));
  assert.ok(!chatgptPrompt(origin).includes(cookie));
});
