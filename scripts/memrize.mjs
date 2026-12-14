#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { email } from '../src/contracts.js';
import { DEFAULT_PORT, localPort } from '../src/local-config.js';

const [command, ...args] = process.argv.slice(2);
const init = command === 'init' && args.length === 1 && email.safeParse(args[0]).success;
const start = command === 'start' && args.length === 0;
const usage = `Usage: memrize init you@example.com
       memrize start

MEMORY_DB defaults to ~/.memrize/memory.sqlite
PORT defaults to ${DEFAULT_PORT} (1024 to 65535)`;

if (command === '--help' && !args.length) {
  console.log(usage);
} else if (localPort() === null || (!init && !start)) {
  console.error(usage);
  process.exitCode = 1;
} else {
  // A disposable npx cache or a project checkout must never own the default database.
  process.env.MEMORY_DB ||= join(homedir(), '.memrize', 'memory.sqlite');
  delete process.env.MEMRIZE_CONTAINER;
  if (init) {
    process.argv.splice(2, 1);
    await import('../src/invite.js');
  } else {
    await import('../src/start.js');
  }
}
