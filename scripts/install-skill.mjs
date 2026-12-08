// Keep the original offline CLI compatible with the dashboard installer.
import { spawnSync } from 'node:child_process';
import { agentScript } from '../src/agent-scripts.js';

const args = process.argv.slice(2);
if (!['pull', 'file'].includes(args[0])) args.unshift('file');
const child = spawnSync('python3', ['-I', '-c', await agentScript('skill.py', 'MEMERIZ_ORIGIN'), ...args], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
