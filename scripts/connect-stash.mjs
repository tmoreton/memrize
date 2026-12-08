// npm supplies its bundled Stash binary on PATH.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../public/stash-client.py', import.meta.url));
const child = spawnSync('python3', ['-I', script, ...process.argv.slice(2)], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
