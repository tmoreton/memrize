import { readFile } from 'node:fs/promises';

const source = name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');

// Deliver one standalone Python file, even when the agent has no Memrize checkout.
export async function agentScript(name, origin) {
  let script = await source(name);
  if (name === 'project.py') {
    const stash = await source('stash-client.py');
    script = script.replace('# INCLUDE_STASH_CLIENT', () => stash.replace(/^from agent_client import .+$/mu, '').split('if __name__ == "__main__":')[0]);
  }
  const client = await source('agent_client.py');
  return script.replace(/^from agent_client import .+$/mu, () => client)
    .replace('"MEMERIZ_ORIGIN"', () => JSON.stringify(origin));
}
