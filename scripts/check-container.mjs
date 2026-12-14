// Test a disposable container without exposing a port or printing its invite.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const image = process.argv[2] || 'memrize:test';
const platform = process.argv[3];
const name = 'memrize-test-' + randomUUID();
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const execute = (...args) => docker('exec', name, 'node', ...args);
function request(path, payload, cookie, origin = 'http://127.0.0.1:4317') {
  const options = { method: payload ? 'POST' : 'GET', headers: { 'content-type': 'application/json', origin, cookie: cookie ?? '' },
    body: payload ? JSON.stringify(payload) : undefined };
  return JSON.parse(execute('--input-type=module', '-e', `
    const r = await fetch('http://127.0.0.1:4317/api/' + ${JSON.stringify(path)}, ${JSON.stringify(options)});
    console.log(JSON.stringify({status: r.status, data: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0]}));
  `));
}
async function ready() {
  for (let n = 0; n < 40; n++) {
    try { if (request('config').status === 200) return; } catch { /* still starting */ }
    await delay(500);
  }
  throw new Error('Container failed to start.');
}
let running = false;
try {
  docker('run', '--detach', '--name', name, '--init', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--mount', 'type=volume,destination=/data', ...platform ? ['--platform', platform] : [], image);
  running = true;
  await ready();
  assert.equal(execute('-p', 'process.getuid() === 0').trim(), 'false');
  execute('--input-type=module', '-e', `
    for (const path of ['/welcome', '/memory-demo.js', '/guides/memory-benchmark', '/memory-benchmark.json', '/memory-benchmark-baseline.json']) {
      const response = await fetch('http://127.0.0.1:4317' + path);
      if (!response.ok || !(await response.text()).length) throw new Error('Missing public asset ' + path);
    }
  `);
  assert.equal(request('profiles', null, '', 'https://other.test').status, 403);
  const token = execute('src/invite.js', 'container@example.test').split('#invite=')[1].trim();
  const signup = request('invitations/accept', { token, password: randomUUID() });
  assert.equal(signup.status, 201);
  const profile = request('profiles', null, signup.cookie).data.profiles[0];
  const path = 'profiles/' + profile.id + '/';
  assert.equal(request(path + 'memories', { title: 'Container test', body: 'Preserve my notes.', kind: 'Fact' }, signup.cookie).status, 201);
  docker('restart', name);
  await ready();
  assert.deepEqual(request(path + 'memories?q=telescope', null, signup.cookie).data.items, []);
  assert.equal(request(path + 'memories?q=preserve', null, signup.cookie).data.items[0].title, 'Container test');
  console.log('Container signup, origin checks and persistent native recall passed on ' + execute('-p', 'process.arch').trim());
} catch (error) {
  if (running) console.error(docker('logs', name).slice(-500));
  console.error(error.code === 'ERR_ASSERTION' ? error.message : error.stderr?.slice(-350) || 'Container verification failed');
  process.exitCode = 1;
} finally {
  if (running) docker('rm', '--force', '--volumes', name);
}
