import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { AgentCoreStore } from '../src/agentcore-store.js';
import { AgentCoreRecords, profileNamespace } from '../src/agentcore-records.js';
import { publishChange } from '../src/publish-memory.js';
import { StashNotes } from '../src/stash-notes.js';

test('AgentCore never returns a record with a different profile, ID or revision', () => {
  const backend = new AgentCoreRecords(null, 'unused');
  const ns = profileNamespace('owner', 'work');
  assert.notEqual(ns, profileNamespace('other', 'work'));
  const row = { id: 'a', title: 'Decision', agentCoreId: 'record' };
  const hit = { memoryRecordId: 'record', namespaces: [ns], content: { text: 'Decision\nUse pnpm.' },
    metadata: { memrizeId: { stringValue: 'a' } } };
  assert.equal(backend.body(ns, row, hit), 'Use pnpm.');
  for (const patch of [{ namespaces: ['/other/'] }, { memoryRecordId: 'old' }, { metadata: {} }]) {
    assert.throws(() => backend.body(ns, row, { ...hit, ...patch }));
  }
});

test('a superseded or deleted pending publication is discarded after a conditional conflict', async () => {
  const removals = [];
  const records = { publish: async () => 'orphan', remove: async (_, id) => removals.push(id) };
  const db = { async send(cmd) {
    if (cmd instanceof GetCommand) return {};
    throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
  } };
  await publishChange(db, 'qa', records, { Keys: marshall({ pk: 'USER#qa', sk: 'MEMORY#p#m' }),
    NewImage: marshall({ publicationId: 'attempt', body: 'Note' }) });
  assert.deepEqual(removals, ['orphan']);
});

test('hosted create, publication retry, semantic recall, edit, history, export, revocation and delete',
  { skip: !process.env.MEMRIZE_QA_TABLE || !process.env.MEMRIZE_QA_MEMORY_ID }, async t => {
    const table = process.env.MEMRIZE_QA_TABLE;
    assert.match(table, /^memrize-stash-qa-/u);
    const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const records = new AgentCoreRecords(new BedrockAgentCoreClient({}), process.env.MEMRIZE_QA_MEMORY_ID);
    const owner = randomUUID(), profile = randomUUID(), other = randomUUID();
    const store = new AgentCoreStore(db, table, owner, records);
    const input = { title: 'Package manager', body: 'Use pnpm for project dependencies.', kind: 'Workflow' };
    const memory = await store.createMemory(profile, input, 'user', 'qa', Date.now() - 120000);
    const key = store.key('MEMORY#' + profile + '#' + memory.id);
    const current = async () => (await db.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item;
    const publish = (before, after) => publishChange(db, table, records, { Keys: marshall(key),
      ...(before && { OldImage: marshall(before) }), ...(after && { NewImage: marshall(after) }) });
    const pending = await current();
    await publish(null, pending);
    await publish(null, pending);
    const first = await current();
    assert.ok(first.agentCoreId);
    assert.equal(first.body, undefined);
    assert.equal((await store.memory(profile, memory.id)).body, input.body);
    assert.equal(await store.memory(other, memory.id), null);
    let found = false;
    for (let i = 0; i < 15 && !found; i++) {
      found = (await store.listMemories(profile, { query: 'How should I install dependencies?', limit: 5, offset: 0 })).items.some(hit => hit.id === memory.id);
      if (!found) await new Promise(resolve => setTimeout(resolve, 2000));
    }
    assert.ok(found, 'new record becomes searchable in AgentCore');
    if (process.env.MEMRIZE_QA_MEMORY_ARN) {
      const dir = mkdtempSync('/tmp/memrize-native-cloud-');
      const stash = new StashNotes(dir);
      t.after(() => {
        try { stash.run(['daemon', 'stop']); } finally {
          rmSync(stash.env.STASH_CONTROL_ROOT, { recursive: true, force: true });
          rmSync(dir, { recursive: true, force: true });
        }
      });
      const config = join(dir, 'stash.toml');
      writeFileSync(config, execFileSync(process.execPath, ['scripts/stash-cloud-config.mjs',
        process.env.MEMRIZE_QA_MEMORY_ARN, owner, profile, join(dir, 'mounted')]));
      stash.run(['create', 'qa', '--config', config]);
      let result = '';
      for (let attempt = 0; attempt < 20; attempt++) {
        if (/state:\s*ready\b/u.test(stash.run(['status', 'qa']))) {
          result = stash.run(['search', 'qa', 'package manager dependencies', '--path', '/agentcore-memory/memrize']);
          if (/pnpm/iu.test(result)) break;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      assert.match(result, /pnpm/iu, 'native Stash can search a Memrize record in AgentCore');
    }
    const agent = await store.createRemoteConnection({ profileId: profile, label: 'qa', permission: 'edit', authentication: 'token' }, 'fake', Date.now(), Date.now()+60000);
    assert.ok(await store.writeRemoteMemory(agent, { ...input, body: 'Use bun.', version: 1 }, memory.id));
    assert.equal(await store.editMemory(profile, memory.id, { ...input, version: 1 }, Date.now(), 'qa'), null);
    await publish(first, await current());
    assert.equal((await store.exportPage(profile)).items[0].body, 'Use bun.');
    assert.equal((await store.history(profile, memory.id))[1].body, input.body);
    await store.revokeRemoteConnection(agent.id, Date.now());
    assert.equal(await store.writeRemoteMemory(agent, input), null);
    const latest = await current();
    assert.ok(await store.deleteMemory(profile, memory.id));
    await publish(latest, null);
    assert.equal(await store.memory(profile, memory.id), null);
    for (let attempt = 0; ; attempt++) {
      try { await records.read(profileNamespace(owner, profile), latest); }
      catch (error) { assert.equal(error.name, 'ResourceNotFoundException'); break; }
      assert.ok(attempt < 20, 'AgentCore retires the deleted revision');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  });
