import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const [file, directory] = process.argv.slice(2);
if (!file || !directory) throw new Error('Usage: npm run stash:connect -- CONNECTION.json PROJECT_DIRECTORY');
const { url, token } = JSON.parse(readFileSync(file, 'utf8'));
const endpoint = new URL(url);
if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')) ||
    endpoint.username || endpoint.password || endpoint.hash || typeof token !== 'string' || !token.trim() || /\s/u.test(token)) {
  throw new Error('Choose the private JSON file downloaded from your workspace.');
}
const project = realpathSync(resolve(directory));
const name = 'memrize-' + createHash('sha256').update(JSON.stringify([project, url, token])).digest('hex').slice(0, 16);
const home = join(homedir(), '.memrize', 'stash', name);
mkdirSync(home, { recursive: true, mode: 0o700 });
const credential = join(home, 'token');
writeFileSync(credential, token, { mode: 0o600 });
const config = join(home, 'stash.toml');
writeFileSync(config, ['version = 1', 'mount_point = ' + JSON.stringify(join(home, 'workspace')),
  '[sources.memrize]', 'kind = "mcp"', 'description = "Profile-scoped Memrize memories and skills"',
  'url = ' + JSON.stringify(url), 'auth = { bearer = { file = ' + JSON.stringify(credential) + ' } }', ''].join('\n'), { mode: 0o600 });
const run = (...args) => execFileSync(process.env.MEMRIZE_STASH_BIN || 'stash', args, {
  encoding: 'utf8', timeout: 45000, env: { ...process.env, DO_NOT_TRACK: '1', NO_COLOR: '1' },
});
run('create', name, '--config', config);
const deadline = Date.now() + 15000;
for (;;) {
  const state = run('status', name);
  if (/state:\s*ready\b/u.test(state) && run('tool', 'list', name).includes('search_memory')) break;
  if (Date.now() >= deadline) throw new Error('The mount could not verify search_memory. Check the connection in Memrize.');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}
run('attach', name, project);
console.log('Verified search_memory. Stash attached the workspace to ' + project + '.');
