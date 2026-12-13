import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.js';
import { library } from '../src/files.js';
import { syncSource, sources } from '../src/sources.js';

function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('sync@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'unused', 'session', now, now + 60000);
  const [work, personal] = store.profiles(owner.id);
  return { store, work, personal, api: library(store, work.id) };
}

test('GitHub sync avoids duplicate revisions and protects local edits and credentials', async t => {
  const { store, work, personal, api } = setup(t);
  const source = { provider: 'github', source: 'Example/Project/docs/a b.md', ref: 'feature/test', token: 'example-secret' };
  let data = 'original';
  const fetcher = async (url, init) => {
    assert.equal(String(url), 'https://api.github.com/repos/example/project/contents/docs/a%20b.md?ref=feature%2Ftest');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + source.token);
    return init.headers.Accept.includes('raw') ? new Response(data) : Response.json({ sha: createHash('sha1').update('blob ' + data.length + '\0' + data).digest('hex'), type: 'file', size: data.length });
  };
  const sync = () => syncSource(store, work.id, source, fetcher);
  const first = await sync();
  assert.equal((await sync()).changed, false);
  data = 'edited';
  const second = await sync();
  assert.equal(second.id, first.id);
  assert.equal(second.version, 2);
  assert.equal((await api.download(first.id, 1)).text, 'original');
  assert.equal((await api.files('edited')).files[0].id, first.id);
  assert.deepEqual(await sources(store, personal.id), { sources: [] });
  assert.equal((await sources(store, work.id)).sources.length, 1);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT record FROM library').all()).includes(source.token));
  await api.saveFile({ id: first.id, name: first.name, version: 2, data: Buffer.from('local').toString('base64') });
  await assert.rejects(sync, { status: 409 });
  assert.equal((await api.download(first.id)).text, 'local');
});

test('Drive sync downloads binary originals and exports Google-native documents', async t => {
  const { store, work, api } = setup(t);
  for (const [mimeType, suffix, parameter] of [['text/plain', '', 'alt=media'], ['application/vnd.google-apps.document', '.txt', '/export?mimeType=text%2Fplain'],
    ['application/vnd.google-apps.spreadsheet', '.xlsx', '/export?mimeType=application'], ['application/vnd.google-apps.presentation', '.pdf', '/export?mimeType=application%2Fpdf']]) {
    const source = { provider: 'drive', source: 'file12345' + suffix.slice(1), token: 'drive-test' };
    const file = await syncSource(store, work.id, source, async (url, init) => {
      assert.equal(new URL(url).origin, 'https://www.googleapis.com');
      assert.equal(init.headers.Authorization, 'Bearer drive-test');
      if (url.includes('fields=')) return Response.json({ name: 'Plan', mimeType, capabilities: { canDownload: true } });
      assert.ok(url.includes(parameter));
      return new Response('Hello');
    });
    assert.equal(file.name, 'Plan' + suffix);
    assert.equal((await api.download(file.id)).data, Buffer.from('Hello').toString('base64'));
  }
});

test('source errors do not expose upstream response bodies or send tokens to untrusted URLs', async t => {
  const { store, work, api } = setup(t);
  const source = { provider: 'github', source: 'example/project/plan.md', token: 'test-token' };
  for (const path of ['../foo/README', 'root/repo/../foo', 'https://other.test/p', 'user/team/a//b']) {
    await assert.rejects(syncSource(store, work.id, { ...source, source: path }, assert.fail), { status: 400 });
  }
  for (const status of [401, 404, 500]) {
    await assert.rejects(syncSource(store, work.id, source, async () => new Response('private', { status })),
      e => !e.message.includes('private') && !e.message.includes(source.token));
  }
  await assert.rejects(syncSource(store, work.id, source, async () => new Response('x', { headers: { 'Content-Length': '20000000' } })), { status: 413 });
  await assert.rejects(syncSource(store, work.id, source, async (url, init) => init.headers.Accept.includes('raw')
    ? new Response('foo') : Response.json({ type: 'file', sha: 'changed', size: 3 })), { status: 409 });
  assert.equal((await api.files()).files.length, 0);
});
