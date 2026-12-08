// npm supplies its bundled Stash binary on PATH.
import { spawnSync } from 'node:child_process';
import { agentScript } from '../src/agent-scripts.js';

const script = await agentScript('stash-client.py', 'MEMERIZ_ORIGIN');
const child = spawnSync('python3', ['-I', '-c', script, ...process.argv.slice(2)], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
