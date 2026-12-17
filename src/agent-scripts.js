import { readFile } from 'node:fs/promises';

const source = name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');

// Deliver one standalone Python file, even when the agent has no Memrize checkout.
export async function agentScript(name, origin) {
  const script = await source(name);
  const client = await source('agent_client.py');
  return script.replace(/^from agent_client import .+$/mu, () => client)
    .replace('"MEMERIZ_ORIGIN"', () => JSON.stringify(origin));
}
