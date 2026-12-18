import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('../scripts/benchmark-sessions.mjs', import.meta.url));
const run = promisify(execFile);

test('session benchmark separates hook evidence from scoped controls and resets after losing access', async t => {
  const root = await mkdtemp(join(tmpdir(), 'memrize-sessions-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stdout, stderr } = await run(process.execPath, [script], {
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, MEMORY_DB: join(root, 'untouched.sqlite') },
  });
  assert.deepEqual(await readdir(root), []);
  assert.doesNotMatch(stdout + stderr, /mem_|Bearer |CANARY|LANTERN|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu);
  const { turns, model, facts, explicit, byGroup, resumes, withdrawals } = JSON.parse(stdout);
  assert.equal(model, undefined);
  assert.equal(turns.length, 108);
  assert.equal(facts.total, 90);
  assert.equal(facts.normalized, facts.total);
  assert.equal(facts.first, facts.total);
  assert.equal(facts.foreign, 0);
  assert.equal(explicit.total, 48);
  assert.equal(explicit.first, explicit.total);
  assert.equal(byGroup['follow-up'].total, 40);
  assert.equal(byGroup['follow-up'].first, 40);
  assert.equal(byGroup['indirect return'].first, 2);
  assert.equal(byGroup.updated.first, 2);
  assert.equal(resumes.length, 6);
  assert.ok(resumes.every(row => row.scoped && row.complete && !row.earlier));
  assert.ok(withdrawals.total > 0);
  assert.equal(withdrawals.cleared, withdrawals.total);
  assert.equal(byGroup.detour.withNotes, 0);
  for (const turn of turns) {
    assert.ok(turn.notes.length <= 3);
    if (['unlinked', 'filtered', 'revoked', 'revoked fresh', 'archived', 'ambiguous'].includes(turn.group)) {
      assert.deepEqual(turn.notes, []);
      assert.ok(turn.clear);
    }
  }
});

test('session benchmark cannot be pointed at another endpoint', async () => {
  await assert.rejects(run(process.execPath, [script, '--ollama', '--url', 'https://example.test']),
    error => error.code === 1 && !error.stdout && error.stderr.includes('Usage:'));
});
