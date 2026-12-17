// Measure local SQLite writes and recall without HTTP, model calls or a real workspace.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';

const probes = [['Αθήνα', 'Αθηνα'], ['Hồ', 'Ho']];

function trial() {
  const root = mkdtempSync(join(tmpdir(), 'memrize-storage-'));
  const path = join(root, 'memory.sqlite');
  const creates = [], edits = [];
  let store;
  try {
    store = new Store(path);
    const now = Date.now();
    store.initialInvite('synthetic@example.test', 'invite', now, now + 60_000);
    const owner = store.acceptInvite('invite', 'unused', 'session', now, now + 60_000);
    const [profile] = store.profiles(owner.id);
    function create(title, index) {
      const input = { title, body: 'Use Copper Finch for rehearsal ' + index + '.', kind: 'Fact' };
      const start = performance.now();
      const row = store.createMemory(profile.id, input, 'user', owner.email, Date.now());
      creates.push(performance.now() - start);
      assert.equal(row.body, input.body);
      return row;
    }
    create('Rehearsal 0', 0);
    const first = creates.pop();
    const records = Array.from({ length: 100 }, (_, i) => create(probes[i]?.[0] ?? 'Rehearsal ' + (i + 1), i + 1));
    for (const row of records) {
      const input = { ...row, body: row.body.replace('Copper Finch', 'Ivory Harbor') };
      const start = performance.now();
      const edited = store.editMemory(profile.id, row.id, input, Date.now(), owner.email);
      edits.push(performance.now() - start);
      assert.equal(edited.version, 2);
      assert.equal(edited.body, input.body);
    }
    store.close();
    store = null;
    store = new Store(path);
    for (const row of records) {
      const [current, previous] = store.history(profile.id, row.id);
      assert.equal(current.body, row.body.replace('Copper Finch', 'Ivory Harbor'));
      assert.equal(previous.body, row.body);
    }
    const search = query => store.listMemories(profile.id, { query, limit: 101, offset: 0 }).items;
    assert.equal(search('Ivory Harbor').length, 100);
    assert.equal(search('Copper Finch').length, 1);
    const accentMatches = probes.filter(([title, query]) => search(query)[0]?.title === title);
    assert.deepEqual(accentMatches, probes);
    return { first, creates, edits, accentMatches };
  } finally {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { samples: sorted.length, p50: percentile(0.5), p95: percentile(0.95) };
}

const runs = Array.from({ length: 4 }, () => trial());
console.log(JSON.stringify({
  storage: 'SQLite', node: process.version,
  firstCreateMs: runs.map(run => +run.first.toFixed(3)),
  createMs: distribution(runs.flatMap(run => run.creates)),
  editMs: distribution(runs.flatMap(run => run.edits)),
  accentMatches: runs[0].accentMatches,
}, null, 2));
