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

function blobMeta(data) {
  const bytes = Buffer.from(data);
  const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  return { type: 'file', sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') + '\n' };
}

test('GitHub reuses inline bytes and sends an authorized conditional check without changing the library', async t => {
  const { store, work, api, personal } = setup(t);
  const source = { provider: 'github', source: 'example/project/plan.txt', token: 'old-token' };
  const etag = '"my-test-etag"';
  const content = 'Résumé 🐳';
  const requests = [];
  const fetcher = async (url, { headers }) => {
    requests.push(headers);
    return headers['If-None-Match'] ? new Response(null, { status: 304 })
      : Response.json(blobMeta(content), { headers: { etag } });
  };
  const first = await syncSource(store, work.id, source, fetcher);
  const before = store.db.prepare('SELECT record FROM library ORDER BY key').all();
  assert.deepEqual(await syncSource(store, work.id, { ...source, token: 'new-token' }, fetcher), { ...first, changed: false });
  assert.deepEqual(store.db.prepare('SELECT record FROM library ORDER BY key').all(), before);
  assert.equal((await api.download(first.id)).text, content);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].Accept, 'application/vnd.github.object+json');
  assert.equal(requests[0]['If-None-Match'], undefined);
  assert.equal(requests[1]['If-None-Match'], etag);
  assert.equal(requests[1].Authorization, 'Bearer new-token');
  const denied = async () => new Response(null, { status: 403 });
  await assert.rejects(syncSource(store, work.id, source, denied), { status: 403 });
  await syncSource(store, personal.id, source, fetcher);
  assert.equal(requests[2]['If-None-Match'], undefined);
  assert.ok(!JSON.stringify(await sources(store, work.id)).includes(etag));
});

test('GitHub validates downloaded bytes and upgrades pre-validator copies without creating another file or revision', async t => {
  const { store, work, api } = setup(t);
  const source = { provider: 'github', source: 'example/project/design.txt' };
  const content = 'Original text';
  let raw = 0;
  const meta = { ...blobMeta(content), content: '', encoding: 'none' };
  const fetcher = async (url, { headers }) => {
    if (!headers.Accept.includes('raw')) return Response.json(meta);
    raw++;
    return new Response(content);
  };
  const sync = () => syncSource(store, work.id, source, fetcher);
  const first = await sync();
  assert.equal((await sync()).changed, false);
  assert.equal(raw, 1);
  const file = (await api.files()).files[0];
  delete file.sync.validator;
  store.db.prepare('UPDATE library SET record=? WHERE profile_id=? AND key=?').run(JSON.stringify(file), work.id, 'file#' + file.id);
  assert.equal((await sync()).changed, false);
  assert.equal((await sync()).changed, false);
  assert.equal(raw, 2);
  assert.equal((await api.history(first.id)).versions.length, 1);
  const damaged = { ...blobMeta('New version'), content: 'invalid!' };
  await assert.rejects(syncSource(store, work.id, source, async () => Response.json(damaged)), { status: 409 });
  assert.equal((await api.download(first.id)).text, content);
});

test('Drive checks download permission and string versions, refreshes unchanged exports, and handles renames', async t => {
  const { store, work, api } = setup(t);
  const source = { provider: 'drive', source: 'document123', token: 'example-token' };
  const meta = { name: 'Notes', version: '9007199254740992', mimeType: 'application/vnd.google-apps.document',
    capabilities: { canDownload: true } };
  let exports = 0;
  const sync = () => syncSource(store, work.id, source, async url => {
    if (url.includes('fields=')) return Response.json(meta);
    exports++;
    return new Response('Same text');
  });
  const first = await sync();
  assert.equal((await sync()).changed, false);
  assert.equal(exports, 1);
  meta.capabilities.canDownload = false;
  await assert.rejects(sync, { status: 403 });
  meta.capabilities.canDownload = true;
  meta.trashed = true;
  await assert.rejects(sync, { status: 403 });
  meta.trashed = false;
  assert.equal(exports, 1);
  meta.version = '9007199254740993';
  assert.equal((await sync()).changed, false);
  assert.equal((await sync()).changed, false);
  assert.equal(exports, 2);
  meta.name = 'Revised notes';
  const renamed = await sync();
  assert.deepEqual(renamed, { ...first, version: 2, name: 'Revised notes.txt' });
  assert.equal((await api.history(first.id)).versions.length, 2);
});

test('Drive blob checksums skip unchanged content across versions and reject inconsistent downloads', async t => {
  const { store, work, api } = setup(t);
  const source = { provider: 'drive', source: 'file12345', token: 'drive-token' };
  const hash = data => createHash('sha256').update(data).digest('hex');
  let bytes = 'Original';
  const meta = { name: 'Plan.txt', mimeType: 'text/plain', version: '1', capabilities: { canDownload: true }, sha256Checksum: hash(bytes) };
  let transfers = 0;
  const sync = () => syncSource(store, work.id, source, async url => {
    if (url.includes('fields=')) return Response.json(meta);
    transfers++;
    return new Response(bytes);
  });
  const first = await sync();
  meta.version = '2';
  assert.equal((await sync()).changed, false);
  assert.equal(transfers, 1);
  meta.sha256Checksum = hash('Changed');
  await assert.rejects(sync, { status: 409 });
  assert.equal((await api.download(first.id)).text, 'Original');
  bytes = 'Changed';
  assert.equal((await sync()).version, 2);
});

test('a remote response cannot clear a concurrent local edit', async t => {
  const { store, work, api } = setup(t);
  const source = { provider: 'github', source: 'example/project/notes.txt' };
  const file = await syncSource(store, work.id, source, async () => Response.json(blobMeta('Remote')));
  await assert.rejects(syncSource(store, work.id, source, async () => {
    await api.saveFile({ id: file.id, version: 1, name: file.name, data: Buffer.from('Local').toString('base64') });
    return Response.json(blobMeta('Remote'), { headers: { etag: '"new-tag"' } });
  }), { status: 409 });
  const latest = await api.download(file.id);
  assert.equal(latest.text, 'Local');
  assert.equal(latest.file.sync.version, 1);
});
