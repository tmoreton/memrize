// Real Memrize OAuth/MCP handlers, in-memory SQLite and synthetic service grants.
// Only the hosted grant repository is simulated. Bind to loopback for the test process.
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from '../../../src/http.js';
import { digest, token } from '../../../src/security.js';
import { installation } from '../../../src/service-connection.js';
import { Store } from '../../../src/store.js';

const source = new URL('../../../public/memory-benchmark.json', import.meta.url);
const { cases } = JSON.parse(await readFile(source, 'utf8'));
const store = new Store(':memory:');
const now = Date.now();
const invite = digest(token());
store.initialInvite('fixture@example.test', invite, now, now + 600_000);
const owner = store.acceptInvite(invite, 'unused', digest(token()), now, now + 600_000);
store.userId = owner.id;
const grants = new Map();
store.remoteConnection = id => grants.get(id);
store.renewConnection = (grant, accessTokens, renewedAt, expiresAt) =>
  Object.assign(grant, { accessTokens, renewedAt, expiresAt });

const groups = [];
for (const { id, name } of store.profiles(owner.id)) {
  const secret = token();
  const grant = store.createGrant(id, { label: 'Fixture', permission: 'read' }, digest(secret), now, now + 600_000);
  grants.set(grant.id, { ...grant, tokenHash: digest(secret), authentication: 'client_credentials' });
  const { key, setup } = installation(grant, owner.id, secret, 'https://memrize.ai');
  const file = join(process.argv[2], name + '.json');
  await writeFile(file, JSON.stringify({ ...setup, credential: key }), { flag: 'wx', mode: 0o600 });
  const notes = {};
  let stamp = now - 100;
  function save(title, body) {
    const note = store.createMemory(id, { title, body, kind: 'Fact' }, 'user', 'Fixture', ++stamp);
    notes[note.id] = body;
    return note.id;
  }
  const prompts = cases.filter(row => row.profile === name).map(row => ({
    query: row.question, id: save(row.expected, row.expectedBody),
  }));
  save('Release checklist', 'Review database changes before a release.');
  save('Website voice', 'Use a conversational tone on the website.');
  save('Catalog images', 'Resize catalog images before delivery.');
  save('Design approval', 'The art director signs off on illustrations.');
  groups.push({ file, profile: id, member: name.toLowerCase(), prompts, notes });
}

const hosted = { origin: 'https://fixture.example.test', remote: {}, store: id => id === owner.id ? store : null };
console.info = () => {}; // Suppress the hosted handler's access log.
const app = createApp(null, { hosted }).listen(0, '127.0.0.1');
await once(app, 'listening');
process.stdout.write(JSON.stringify({ port: app.address().port, groups }) + '\n');
process.stdin.resume().on('end', () => app.close(() => store.close()));
