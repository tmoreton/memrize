import { readFile } from 'node:fs/promises';

const source = name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');

// Deliver one standalone Python file, even when the agent has no Memrize checkout.
export async function agentScript(name, origin) {
  let script = await source(name);
  if (name === 'connect.py') {
    // The checked download pins the watcher and its privacy filters too.
    const files = ['scripts/native-sync.mjs', 'scripts/sync-client.mjs', 'public/history-read.js',
      'public/memory-text.js', 'public/capture-scope.js'];
    const modules = await Promise.all(files.map(async file =>
      [file, await readFile(new URL('../' + file, import.meta.url), 'utf8')]));
    script = script.replace('HISTORY_MODULES = {}', () => 'HISTORY_MODULES = ' + JSON.stringify(Object.fromEntries(modules)));
  }
  const client = await source('agent_client.py');
  return script.replace(/^from agent_client import .+$/mu, () => client)
    .replace('"MEMERIZ_ORIGIN"', () => JSON.stringify(origin));
}
