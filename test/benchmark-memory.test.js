import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('../scripts/benchmark-memory.mjs', import.meta.url));
const run = promisify(execFile);

test('local MCP benchmark isolates data and scores distinct decisions independently of timed repetitions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'memrize-benchmark-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stdout, stderr } = await run(process.execPath, [script, '--sqlite'], {
    env: { HOME: root, TMPDIR: root, MEMORY_DB: join(root, 'untouched.sqlite') },
  });
  assert.deepEqual(await readdir(root), []);
  assert.ok(!/mem_|bearer |[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu.test(stdout + stderr));
  const { environment, corpus, cases, metrics } = JSON.parse(stdout);
  assert.equal(environment.storage, 'SQLite');
  assert.equal(environment.transport, 'Streamable HTTP on loopback');
  assert.deepEqual(corpus, {
    profiles: 2, decisionsPerProfile: 16, distractorsPerProfile: 4, searchLimit: 5,
    warmupRounds: 1, measuredRounds: 10, encoding: 'cl100k_base', tokenSource: 'search_memory content[0].text',
  });
  assert.equal(cases.length, 32);
  const questions = Map.groupBy(cases, item => item.question);
  assert.equal(questions.size, 16);
  for (const pair of questions.values()) {
    assert.deepEqual(pair.map(item => item.profile), ['Work', 'Personal']);
    assert.equal(pair[0].expected, pair[1].expected);
    assert.notEqual(pair[0].expectedBody, pair[1].expectedBody);
  }
  for (const item of cases) {
    assert.equal(item.top1, item.returned[0] === item.expected);
    assert.ok(item.returned.length <= corpus.searchLimit);
    assert.ok(item.handoff && item.isolated && item.denied);
    if (item.replacementBody) {
      assert.notEqual(item.replacementBody, item.expectedBody);
      assert.ok(item.replacement && item.history);
      assert.equal(item.stale, false);
    }
  }
  assert.deepEqual(metrics.top1, { count: cases.filter(item => item.top1).length, total: 32 });
  assert.equal(metrics.top1.count, 32, 'Search missed a previously resolved decision.');
  for (const name of ['handoffs', 'isolated', 'denied']) assert.deepEqual(metrics[name], { count: 32, total: 32 });
  for (const name of ['replacements', 'history']) assert.deepEqual(metrics[name], { count: 8, total: 8 });
  assert.deepEqual(metrics.stale, { count: 0, total: 8 });
  const tokens = cases.map(item => item.resultTokens).sort((a, b) => a - b);
  assert.ok(tokens.every(n => Number.isInteger(n) && n > 0));
  assert.deepEqual(metrics.resultTokens, { samples: 320, p50: tokens[15], p95: tokens[30] });
  const times = cases.flatMap(item => item.latencyMs).sort((a, b) => a - b);
  assert.equal(times.length, 320);
  assert.deepEqual(metrics.latencyMs, { samples: 320, p50: times[159], p95: times[303] });
  assert.ok(metrics.latencyMs.p50 > 0 && metrics.latencyMs.p95 >= metrics.latencyMs.p50);
});

test('benchmark CLI rejects custom endpoints', async () => {
  await assert.rejects(run(process.execPath, [script, '--url', 'http://example.test/mcp']),
    error => error.code === 1 && !error.stdout && error.stderr.includes('Usage:'));
});

test('separate SQLite questions find each expected note and abstain on unanswered questions', async () => {
  const queries = fileURLToPath(new URL('../scripts/benchmark-queries.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [queries]);
  const { digest, top1, falsePositives, outcomes } = JSON.parse(stdout);
  assert.equal(digest, 'a4968c68a9bfa22e5f7d11f27dabe8dff64069512dfca0c127db510f03dc651e');
  for (const item of outcomes) assert.equal(item.returned[0] ?? null, item.expected, item.query);
  assert.deepEqual(top1, { count: 24, total: 24 });
  assert.deepEqual(falsePositives, { count: 0, total: 12 });
});

test('short prefixes, similar names and missing actions in the fixed precision challenge', async () => {
  const precision = fileURLToPath(new URL('../scripts/benchmark-precision.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [precision]);
  const { digest, top1, falsePositives, outcomes } = JSON.parse(stdout);
  assert.equal(digest, '5cd77c3ff8a83623772558247a0c08600c075332953047a10074afa17032388d');
  for (const row of outcomes) assert.equal(row.returned[0] ?? null, row.expected, row.query);
  assert.deepEqual(top1, { count: 24, total: 24 });
  assert.deepEqual(falsePositives, { count: 0, total: 12 });
});
