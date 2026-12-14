// Refresh a single previously linked file. No state or provider credentials
// are written to disk by the helper.
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { check, privateText, SyncError, syncClient } from './sync-client.mjs';

const help = `Usage: node scripts/source-sync.mjs --connection FILE --file ID
  [--token-file FILE] [--watch] [--interval SECONDS]

Run once or keep checking with --watch (default every 900 seconds).
Use the saved file ID from Sync sources. A private provider token file
is required for Drive and private GitHub files. Stop with Ctrl+C.`;

async function run() {
  const field = { type: 'string' }, flag = { type: 'boolean' };
  let args;
  try {
    args = parseArgs({ options: { connection: field, file: field, 'token-file': field,
      watch: flag, interval: field, help: flag } }).values;
  } catch { throw new SyncError(help); }
  if (args.help) return console.log(help);
  const interval = Number(args.interval ?? 900);
  check(args.connection && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(args.file), help);
  check(Number.isInteger(interval) && interval >= 2 && interval <= 86400, 'Use an interval from 2 to 86400 seconds.');
  const client = await syncClient(args.connection, true);
  async function checkFile() {
    const token = args['token-file'] ? (await privateText(args['token-file'], 4098)).trim() : '';
    check(!args['token-file'] || /^[a-zA-Z0-9._~+/=-]{1,4096}$/u.test(token), 'Check the provider token file.');
    const response = await client.post('/api/source-sync', { id: args.file, token });
    check(response.id === args.file && Number.isSafeInteger(response.version) && response.version > 0 &&
      typeof response.changed === 'boolean', 'Unexpected response from the workspace.');
    console.log(response.changed ? 'Saved revision' : 'Up to date at revision', response.version);
  }
  do {
    try { await checkFile(); }
    catch (error) {
      if (!args.watch || error instanceof SyncError) throw error;
      console.error('Source unavailable. Will retry after the next interval.');
    }
    if (args.watch) await delay(interval * 1000);
  } while (args.watch);
}

try { await run(); }
catch (error) {
  console.error(error instanceof SyncError ? error.message : 'Check the private files and workspace connection, then retry.');
  process.exitCode = 1;
}
