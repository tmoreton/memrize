import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/memrize.mjs', import.meta.url));

test('npx CLI validates arguments before creating a private workspace outside the checkout', t => {
  const home = mkdtempSync(join(tmpdir(), 'memrize-npx-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: home, env: { HOME: home, ...env }, encoding: 'utf8', timeout: 10000,
  });
  const example = 'developer@example.test';
  assert.equal(run(['--help']).status, 0);
  for (const args of [[], ['init'], ['init', 'invalid'], ['init', example, 'extra'], ['start', 'extra']]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: memrize init/u);
  }
  assert.equal(run(['start'], { PORT: '0' }).status, 1);
  assert.equal(existsSync(join(home, '.memrize')), false);
  const init = run(['init', example], { PORT: '4318' });
  assert.equal(init.status, 0);
  assert.ok(init.stdout.includes('http://127.0.0.1:4318/#invite='));
  assert.ok(existsSync(join(home, '.memrize', 'memory.sqlite')));
  const custom = join(home, 'custom.sqlite');
  assert.equal(run(['init', example], { MEMORY_DB: custom }).status, 0);
  assert.ok(existsSync(custom));
  assert.equal(existsSync(join(home, '.data')), false);
});
