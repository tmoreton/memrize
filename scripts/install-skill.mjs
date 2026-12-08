// Keep the original offline CLI compatible with the dashboard installer.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (!['pull', 'file'].includes(args[0])) args.unshift('file');
const child = spawnSync('python3', ['-I', fileURLToPath(new URL('../public/skill.py', import.meta.url)), ...args], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
