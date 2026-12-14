import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { library } from '../src/files.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { syncSource } from '../src/sources.js';
import { Store } from '../src/store.js';

function github(text, etag = '"fixture"') {
  const bytes = Buffer.from(text);
  const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  return Response.json({ type: 'file', sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
    { headers: { etag } });
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('sources@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'unused', 'session', now, now + 60000);
  const [work, personal] = store.profiles(owner.id);
  const api = library(store, work.id);
  const file = await syncSource(store, work.id, { provider: 'github', source: 'example/project/docs.txt' }, async () => github('First'));
  const base = await listen(t, createApp(store));
  const request = globalThis.fetch;
  const calls = [];
  let upstream = async () => github('Second');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), init });
    return upstream();
  });
  async function connection(permission = 'edit', profile = work, enabled = true) {
    const bearer = 'mem_' + token();
    const grant = store.createGrant(profile.id, { label: 'Sync', permission }, digest(bearer), now, now + 60000);
    if (enabled) await library(store, profile.id).settings(owner.id, { id: grant.id, enabled });
    const post = (body = { id: file.id }, headers) => request(base + '/api/source-sync', {
      method: 'POST', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { grant, post, bearer };
  }
  return { api, calls, owner, work, personal, store, file, base, connection, respond: fn => { upstream = fn; } };
}

test('background sync only refreshes existing owner links with current edit and file grants', async t => {
  const { api, calls, owner, work, personal, store, file, base, connection, respond } = await fixture(t);
  const { grant, post } = await connection();
  for (const client of [await connection('read'), await connection('write'), await connection('edit', work, false)]) {
    assert.equal((await client.post()).status, 403);
  }
  assert.equal((await (await connection('edit', personal)).post()).status, 404);
  assert.equal((await post(undefined, { Origin: base })).status, 403);
  assert.equal((await post({ id: file.id, source: 'other/repo/README.md' })).status, 400);
  const loose = await api.saveFile({ name: 'plain.txt', data: Buffer.from('Unlinked').toString('base64') });
  assert.equal((await post({ id: loose.file.id })).status, 404);
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await post({ id: file.id, token: 'provider-1' })).json(), { id: file.id, version: 2, changed: true });
  assert.equal(calls[0].url, 'https://api.github.com/repos/example/project/contents/docs.txt');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer provider-1');
  assert.equal((await api.download(file.id)).text, 'Second');
  respond(async () => github('Second', '"two"'));
  assert.deepEqual(await (await post()).json(), { id: file.id, version: 2, changed: false });
  respond(async () => new Response(null, { status: 304 }));
  assert.equal((await post()).status, 200);
  assert.equal(calls.at(-1).init.headers['If-None-Match'], '"two"');
  assert.ok(!JSON.stringify(store.db.prepare('SELECT record FROM library').all()).includes('provider-1'));
  store.revokeGrant(owner.id, grant.id);
  assert.equal((await post()).status, 401);
  assert.equal(calls.length, 3);
});

test('provider responses cannot bypass revoked access, changed revisions or a deleted source', async t => {
  const { api, owner, work, file, connection, respond, store, calls } = await fixture(t);
  const { grant, post } = await connection();
  respond(async () => {
    await api.settings(owner.id, { id: grant.id, enabled: false });
    return github('Changed');
  });
  assert.equal((await post()).status, 403);
  assert.equal((await api.download(file.id)).text, 'First');
  await api.settings(owner.id, { id: grant.id, enabled: true });
  respond(async () => {
    store.revokeGrant(owner.id, grant.id);
    return github('First', '"stale"');
  });
  assert.equal((await post()).status, 403);
  assert.equal((await api.current(file.id)).sync.validator.etag, '"fixture"');
  const replacement = await connection('edit', work);
  respond(async () => {
    await api.saveFile({ id: file.id, name: file.name, version: 1, data: Buffer.from('Local').toString('base64') });
    return github('Changed');
  });
  assert.equal((await replacement.post()).status, 409);
  assert.equal((await replacement.post()).status, 409);
  assert.equal((await api.download(file.id)).text, 'Local');
  await api.removeFile(file.id);
  assert.equal((await replacement.post()).status, 404);
  assert.equal(calls.length, 3);
  assert.equal((await api.files()).files.length, 0);
});

test('background Drive refresh reuses only the stored provider and rejects expired access', async t => {
  const { store, work, connection, respond, calls } = await fixture(t);
  const { post, grant } = await connection();
  const meta = { name: 'Guide', mimeType: 'text/plain', capabilities: { canDownload: true }, version: '1' };
  const file = await syncSource(store, work.id, { provider: 'drive', source: 'file00001', token: 'first' },
    async url => url.includes('fields=') ? Response.json(meta) : new Response('Old text'));
  assert.equal((await post({ id: file.id })).status, 400);
  respond(async () => calls.length === 1 ? Response.json({ ...meta, version: '2' }) : new Response('New text'));
  const body = { id: file.id, token: 'updated' };
  assert.deepEqual(await (await post(body)).json(), { id: file.id, version: 2, changed: true });
  assert.ok(calls.every(c => c.url.startsWith('https://www.googleapis.com/drive/v3/files/file00001?') &&
    c.init.headers.Authorization === 'Bearer updated'));
  store.db.prepare('UPDATE grants SET expires_at=0 WHERE id=?').run(grant.id);
  assert.equal((await post(body)).status, 401);
  assert.equal(calls.length, 2);
});

async function files(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'source-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const connection = join(root, 'connection.json'), provider = join(root, 'provider');
  await writeFile(connection, JSON.stringify(config), { mode: 0o600 });
  await writeFile(provider, 'first-token\n', { mode: 0o600 });
  async function run(id, ...args) {
    const child = spawn(process.execPath, ['scripts/source-sync.mjs', '--connection', connection, '--file', id, ...args]);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    for (const value of [root, config.credential, config.token, 'first-token', 'second-token', 'provider-body']) {
      if (value) assert.ok(!output.includes(value));
    }
    return { code, output };
  }
  return { connection, provider, run };
}

test('CLI checks a saved GitHub file with a private bearer and no provider token', async t => {
  const { base, connection, file, calls } = await fixture(t);
  const { bearer } = await connection();
  const cli = await files(t, { url: base + '/mcp', token: bearer });
  const result = await cli.run(file.id);
  assert.equal(result.code, 0);
  assert.match(result.output, /Saved revision 2/u);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  await chmod(cli.provider, 0o644);
  assert.equal((await cli.run(file.id, '--token-file', cli.provider)).code, 1);
  await chmod(cli.connection, 0o644);
  assert.equal((await cli.run(file.id)).code, 1);
  assert.equal(calls.length, 1);
});

test('watcher renews a service grant, rereads the provider token and stops on denial', { timeout: 12000 }, async t => {
  const id = randomUUID(), profileId = randomUUID(), file = randomUUID();
  const credential = 'mzc_' + randomUUID() + '.' + id + '.' + token();
  const access = 'mza_' + randomUUID() + '.' + id + '.' + token();
  let cli, exchanges = 0;
  const bodies = [];
  const origin = await listen(t, createServer(async (request, response) => {
    let content = '';
    for await (const chunk of request) content += chunk;
    if (request.url === '/oauth/token') {
      assert.ok(request.headers.authorization.startsWith('Basic '));
      exchanges++;
      return response.end(JSON.stringify({ token_type: 'Bearer', access_token: access, expires_in: 3600,
        scope: 'edit', connection: { id, profileId, permission: 'edit' } }));
    }
    assert.equal(request.url, '/api/source-sync');
    assert.ok(request.headers.authorization === 'Bearer ' + access);
    bodies.push(JSON.parse(content));
    if (bodies.length === 1) {
      await writeFile(cli.provider, 'second-token\n');
      return response.end(JSON.stringify({ id: file, version: 2, changed: false }));
    }
    response.writeHead(403).end('provider-body');
  }));
  cli = await files(t, { url: origin + '/mcp', tokenEndpoint: origin + '/oauth/token', credential });
  const result = await cli.run(file, '--token-file', cli.provider, '--watch', '--interval', '2');
  assert.equal(result.code, 1);
  assert.match(result.output, /Up to date at revision 2/u);
  assert.match(result.output, /Access denied/u);
  assert.equal(exchanges, 1);
  assert.deepEqual(bodies, [{ id: file, token: 'first-token' }, { id: file, token: 'second-token' }]);
});
