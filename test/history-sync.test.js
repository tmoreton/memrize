import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/history-sync.mjs', import.meta.url));
const row = item => JSON.stringify(item) + '\n';
const prompt = (cwd, content, type = 'user') => row({ type, cwd, sessionId: 'demo', uuid: randomUUID(), message: { content } });
const event = (message, timestamp = new Date().toISOString()) =>
  row({ type: 'event_msg', timestamp, payload: { type: 'user_message', message } });

async function fixture(t, service = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'memrize-history-test-')));
  const project = join(home, 'project'), source = join(home, 'sessions'), connection = join(home, 'private.json');
  const session = join(source, 'demo.jsonl');
  for (const dir of [project, source, join(project, 'docs')]) await mkdir(dir);
  const target = { profileId: randomUUID(), permission: 'write', connectionId: randomUUID(), files: true };
  const credential = 'mzc_' + randomUUID() + '.' + target.connectionId + '.' + 'x'.repeat(43);
  const access = (service ? 'mza_' : 'mem_') + 'y'.repeat(43);
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const send = body => res.end(JSON.stringify(body));
    if (req.url === '/oauth/token') {
      assert.ok(service);
      assert.equal(raw, 'grant_type=client_credentials');
      const split = credential.lastIndexOf('.');
      assert.equal(req.headers.authorization, 'Basic ' + Buffer.from(credential.slice(0, split) + ':' + credential.slice(split + 1)).toString('base64'));
      calls.push({ action: 'exchange' });
      return send({ token_type: 'Bearer', access_token: access, expires_in: 3600, scope: target.permission,
        connection: { ...target, id: target.connectionId } });
    }
    assert.equal(req.headers.authorization, 'Bearer ' + access);
    assert.equal(req.url, '/api/history-sync');
    const body = JSON.parse(raw);
    calls.push(body);
    if (body.action === 'status') return send(target);
    if (target.fail) {
      res.statusCode = 503;
      return send({ message: 'Private response' });
    }
    if (body.action === 'notes') return send({ added: body.notes.length, ids: body.notes.map(() => randomUUID()) });
    if (body.action === 'file') return send({ added: 1, file: { id: randomUUID(), version: 1 } });
    if (body.action === 'inbox') return send({ added: body.messages.length });
    assert.equal(body.action, 'messages');
    return send({ added: body.messages.length });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await rm(home, { force: true, recursive: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const config = { url: origin + '/mcp', ...(service ? { credential, tokenEndpoint: origin + '/oauth/token' } : { token: access }) };
  await writeFile(connection, JSON.stringify(config), { mode: 0o600 });
  function start(...options) {
    return spawn(process.execPath, [cli, '--project', project, '--source', source, '--connection', connection, ...options],
      { env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH } });
  }
  async function run(...options) {
    const child = start(...options);
    let out = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { out += data; });
    const [code] = await once(child, 'close');
    assert.ok(!out.includes(access) && !out.includes(credential) && !out.includes(home) && !out.includes('Private response'));
    return { out, code };
  }
  return { home, project, source, session, connection, target, config, calls, start, run };
}

test('session sync previews offline, remembers the baseline, checks projects and resumes after failed sends', async t => {
  const { home, session, source, project, calls, run, target } = await fixture(t);
  await writeFile(session, prompt(project, 'I prefer dark mode.'));
  await writeFile(join(source, 'other.jsonl'), prompt(project + '-elsewhere', 'I live in Paris.'));
  await writeFile(join(source, 'mixed.jsonl'), prompt(project, 'I work as a designer.') + prompt(home, 'I work as a chef.'));
  await writeFile(join(source, 'unknown.jsonl'), prompt(undefined, 'I prefer red.'));
  const preview = await run('--include-existing');
  assert.equal(preview.code, 0, preview.out);
  assert.match(preview.out, /"notes":1/u);
  assert.match(preview.out, /"ignored":3/u);
  assert.equal(calls.length, 0);
  assert.ok(!(await readdir(home)).includes('.memrize'));
  const base = await run('--apply');
  assert.equal(base.code, 0, base.out);
  assert.equal(calls.length, 1);
  assert.match(base.out, /"baseline":1/u);
  await appendFile(session, prompt(project, 'The project uses React.') +
    prompt(project, 'I prefer light mode.') + prompt(project, 'I work as a chef.', 'assistant') +
    prompt(project, 'My password is abc123.') + prompt(project, 'We use private config.', 'assistant'));
  target.fail = true;
  assert.equal((await run('--apply')).code, 1);
  target.fail = false;
  const result = await run('--apply');
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /"notes":1/u);
  assert.match(result.out, /"withheld":2/u);
  assert.deepEqual(calls.at(-1).notes.map(n => n.body), ['The project uses React.']);
  assert.equal((await run('--apply')).code, 0);
  assert.equal(calls.at(-1).action, 'status');
  assert.doesNotMatch(JSON.stringify(calls), /dark mode|Paris|light mode|chef|abc123|private config/u);
  const state = join(home, '.memrize', 'history-sync');
  const file = join(state, (await readdir(state))[0]);
  assert.doesNotMatch(await readFile(file, 'utf8'), /dark mode|React|Paris|abc123|demo|project/u);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('inbox sync stages only filtered user turns and checkpoints without saving transcripts', async t => {
  const { home, project, source, session, calls, target, run } = await fixture(t);
  const instructions = join(project, 'AGENTS.md');
  await writeFile(instructions, 'We use Markdown.');
  await writeFile(join(source, 'worker.jsonl'), row({ type: 'session_meta',
    payload: { cwd: project, thread_source: 'memory_consolidation' } }) + event('I prefer green.'));
  await writeFile(join(source, 'peer.jsonl'), row({ type: 'user', cwd: project, origin: { kind: 'peer' },
    message: { content: 'I prefer yellow.' } }));
  const reply = message => row({ type: 'event_msg', payload: { type: 'agent_message', message } });
  await writeFile(session, row({ type: 'session_meta', payload: { id: 'private-session', cwd: project } }) +
    event('My password is abc123.') + reply('Private reply') +
    event('I work on Orchard.') + reply('Assistant idea') +
    event('Can we try this?') + event('Oversized prompt ' + 'large '.repeat(1400)) +
    row({ type: 'response_item', payload: { type: 'function_call_output', output: 'Hidden trace' } }));
  const args = ['--source', instructions, '--mode', 'inbox', '--include-existing'];
  const preview = await run(...args);
  assert.equal(preview.code, 0, preview.out);
  assert.match(preview.out, /"messages":2/u);
  assert.equal(calls.length, 0);
  target.files = false;
  assert.equal((await run(...args, '--apply')).code, 1);
  assert.deepEqual(calls, [{ action: 'status', mode: 'inbox' }]);
  target.files = true;
  const result = await run(...args, '--apply');
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(calls.map(c => c.action), ['status', 'status', 'inbox']);
  const batch = calls.at(-1);
  assert.deepEqual(Object.keys(batch).sort(), ['action', 'key', 'messages', 'provider']);
  assert.equal(batch.provider, 'Codex');
  assert.match(batch.key, /^[a-f0-9]{64}$/u);
  assert.deepEqual(batch.messages.map(m => m.text), ['I work on Orchard.', 'Can we try this?']);
  for (const message of batch.messages) assert.deepEqual(Object.keys(message).sort(), ['at', 'key', 'text']);
  assert.doesNotMatch(JSON.stringify(calls), /abc123|Private reply|Assistant idea|Markdown|Hidden trace|private-session|Oversized/u);
  assert.match((await run(...args, '--apply')).out, /"messages":0/u);
  assert.equal(calls.at(-1).action, 'status');
  await appendFile(session, event('We use SQLite.'));
  assert.equal((await run(...args, '--apply')).code, 0);
  assert.deepEqual(calls.at(-1).messages.map(m => m.text), ['We use SQLite.']);
  const state = join(home, '.memrize', 'history-sync');
  const checkpoint = await readFile(join(state, (await readdir(state))[0]), 'utf8');
  assert.doesNotMatch(checkpoint + preview.out + result.out, /abc123|Orchard|SQLite|private-session|Markdown|reply/u);
});

test('reprocessing bypasses old checkpoints for notes only and leaves the live cursor unchanged', async t => {
  const { session, project, calls, run } = await fixture(t);
  await writeFile(session, prompt(project, 'Okay, we use SQLite.'));
  assert.equal((await run('--apply')).code, 0);
  const result = await run('--apply', '--reprocess');
  assert.equal(result.code, 0);
  assert.deepEqual(calls.map(c => c.action), ['status', 'status', 'notes']);
  assert.equal(calls.at(-1).notes[0].body, 'we use SQLite.');
  assert.equal((await run('--apply')).code, 0);
  assert.equal(calls.at(-1).action, 'status');
  assert.equal((await run('--apply', '--reprocess', '--mode', 'conversations')).code, 1);
  assert.equal((await run('--apply', '--model', 'test')).code, 1);
  assert.equal((await run('--apply', '--review', 'review.json')).code, 1);
});

test('service sync sends selected messages and only confined files, without embedded data or tool output', async t => {
  const { project, session, home, calls, run, target } = await fixture(t, true);
  const docs = join(project, 'docs');
  await writeFile(join(docs, 'brief.md'), 'Ship in March.');
  await writeFile(join(docs, 'personal.md'), 'Email private@example.org');
  await writeFile(join(project, 'outside.txt'), 'Foreign content');
  await symlink(join(project, 'outside.txt'), join(docs, 'symlink.txt'));
  await link(join(project, 'outside.txt'), join(docs, 'link.txt'));
  await writeFile(session, row({ type: 'session_meta', payload: { id: 'rollout', cwd: project } }) +
    event('Review @docs/brief.md @docs/personal.md and @docs/symlink.txt') +
    event('Try @docs/link.txt or @docs/../outside.txt') +
    row({ type: 'response_item', payload: { type: 'function_call_output', output: 'Hidden trace' } }));
  const file = join(home, 'conversations.json');
  await writeFile(file, JSON.stringify([{ uuid: 'u', name: 'Marketing', chat_messages: [
    { sender: 'human', text: 'Describe this.', attachments: [{ file_name: 'brief.md', extracted_content: 'Do not copy' }] },
  ] }]));
  const args = ['--source', file, '--mode', 'files', '--files', 'docs', '--apply', '--include-existing'];
  target.files = false;
  assert.equal((await run(...args)).code, 1);
  assert.deepEqual(calls.map(c => c.action), ['exchange', 'status']);
  target.files = true;
  const result = await run(...args);
  assert.equal(result.code, 0, result.out);
  assert.equal(calls.filter(c => c.action === 'exchange').length, 2);
  assert.deepEqual(calls.filter(c => c.action === 'file').map(f => Buffer.from(f.data, 'base64').toString()), ['Ship in March.']);
  const messages = calls.flatMap(c => c.messages ?? []);
  assert.equal(messages.length, 3);
  assert.equal(messages.filter(m => m.files.length === 1).length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /Foreign content|Hidden trace|Do not copy|private@example/u);
  assert.match((await run(...args)).out, /"messages":0/u);
});

test('only explicit project instruction files are synced and dry runs reject unsafe configuration', async t => {
  const { project, home, calls, run, connection, config } = await fixture(t);
  const file = join(project, 'AGENTS.md'), foreign = join(home, 'CLAUDE.md');
  await writeFile(file, '# Build\n\nWe use pnpm.');
  await writeFile(foreign, 'I prefer Emacs.');
  const args = ['--source', file, '--source', foreign, '--include-existing', '--apply'];
  const result = await run(...args);
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(calls.at(-1).notes.map(n => n.body), ['We use pnpm.']);
  assert.equal((await run('--watch')).code, 1);
  assert.equal((await run('--mode', 'files', '--files', '../bad')).code, 1);
  await writeFile(connection, JSON.stringify({ ...config, url: 'http://example.test/mcp' }));
  assert.equal((await run(...args)).code, 1);
  assert.equal(calls.length, 2);
});

test('watching polls for new Codex turns, reuses its grant and survives restart', { timeout: 20000 }, async t => {
  const { project, session, start, calls, run } = await fixture(t, true);
  await writeFile(session, row({ type: 'session_meta', payload: { id: 'sample', cwd: project } }) +
    event('I prefer blue.', '2023-01-01T00:00:00Z'));
  const args = ['--mode', 'conversations', '--apply'];
  const watcher = start(...args, '--watch', '--interval', '2');
  try {
    const output = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
    assert.match((await output.next()).value, /"baseline":1/u);
    await appendFile(session, event('We use graphite.') + '{"type":');
    assert.match((await output.next()).value, /"messages":1/u);
  } finally {
    watcher.kill();
    await once(watcher, 'close');
  }
  assert.deepEqual(calls.map(c => c.action), ['exchange', 'status', 'notes', 'messages']);
  assert.equal(calls.at(-1).messages[0].text, 'We use graphite.');
  assert.equal(calls.at(-1).messages[0].memoryIds.length, 1);
  assert.match((await run(...args)).out, /"messages":0/u);
});

test('the helper writes a real local profile once and stops on revocation', async t => {
  const { createApp } = await import('../src/http.js');
  const { library } = await import('../src/files.js');
  const { Store } = await import('../src/store.js');
  const { digest, token } = await import('../src/security.js');
  const { connection, project, session, run } = await fixture(t);
  const store = new Store(':memory:');
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const now = Date.now();
  store.initialInvite('watch@example.test', 'invite', now, now + 120000);
  const owner = store.acceptInvite('invite', 'unused', 'session', now, now + 120000);
  const [work, other] = store.profiles(owner.id);
  const key = 'mem_' + token();
  const grant = store.createGrant(work.id, { label: 'Sync', permission: 'edit' }, digest(key), now, now + 120000);
  const api = library(store, work.id);
  await api.settings(owner.id, { id: grant.id, enabled: true });
  await writeFile(connection, JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port + '/mcp', token: key }));
  await writeFile(join(project, 'docs', 'brief.md'), 'The launch is on Friday.');
  const cwd = join(project, 'docs');
  await writeFile(session, prompt(cwd, 'We use pnpm.') + prompt(cwd, 'Open @brief.md'));
  const args = ['--apply', '--include-existing', '--mode', 'files', '--files', 'docs'];
  const result = await run(...args);
  assert.equal(result.code, 0, result.out);
  assert.equal((await api.files()).files.length, 1);
  const [thread] = (await api.conversations()).conversations;
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[1].files.length, 1);
  const [id] = thread.messages[0].memoryIds;
  assert.equal(store.memory(work.id, id).body, 'We use pnpm.');
  assert.ok(!store.memory(other.id, id));
  await appendFile(session, prompt(cwd, 'What next?'));
  const next = await run(...args);
  assert.equal(next.code, 0, next.out);
  const saved = (await api.conversations()).conversations;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].messages.length, 3);
  store.revokeGrant(owner.id, grant.id);
  assert.equal((await run(...args)).code, 1);
});
