export function serverName(id) {
  return 'memory-' + id.replaceAll('-', '').slice(0, 16);
}

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pairing = new RegExp('^#pair=(codex|claude)\\.(' + uuid + ')\\.(' + uuid + ')\\.([a-f0-9]{64})\\.([0-9]{10})$');

export function pairingRequest(fragment) {
  const match = pairing.exec(fragment);
  if (!match) return null;
  const [, client, owner, id, hash, until] = match;
  return { client, owner, id, hash, deadline: Number(until) * 1000 };
}

export function hostedSetup(client, id, owner, origin) {
  const command = `curl -fsS '${origin}/connect.py' | python3 - ${client} ${owner}.${id}`;
  const agent = client === 'codex' ? 'Codex' : 'Claude Code';
  const prompt = `Connect ${agent} to memrize.ai on this computer. Run this command in a local terminal:\n\n${command}\n\nShow me the approval code and let me approve it in memrize.ai. Wait for “Verified search_memory”. If this chat cannot write my user settings, give me just the same command to paste into Terminal.`;
  return { command, prompt };
}

export function localInstallPrompt(downloadUrl) {
  return `Set up memrize.ai locally on this computer. If I already have a memrize.ai installation, use its directory and existing database. Otherwise download ${downloadUrl} and extract it into a new folder.\n\nCheck that Node.js is version 22.13 or later. From the memeriz folder, run npm ci. For a new installation, ask which email I want for my local account, then run npm run invite -- with that email as the single argument. Keep the one-time invitation private and open it in my browser once the server is ready. I’ll choose my password there.\n\nStart the server with npm start if it isn’t already running, keep it running locally, and verify http://127.0.0.1:4317/health (use the configured port if different). Open the workspace in my browser. Tell me where it was installed and how to restart it.`;
}

export function privateFilePrompt(client, name, filename) {
  const config = client === 'codex'
    ? `Merge an entry named ${name} into the Codex user config. Set its url to the file’s url and its http_headers.Authorization to "Bearer " followed by the token. Preserve other settings.`
    : client === 'claude'
      ? `Configure Claude Code at user scope. In the local script, construct {type: "http", url, headers: {Authorization: "Bearer " + token}} from the file. Invoke claude with the arguments ["mcp", "add-json", "${name}", JSON.stringify(config), "--scope", "user"] using a child process with shell expansion disabled. Reuse an existing matching entry.`
      : `Configure the current MCP client with the file’s url using Streamable HTTP and a bearer token in its private credential settings. For Strands Stash, use an MCP source on the intended mount and make the token available through a private environment variable.`;
  return `Connect my agent to memrize.ai on this computer using the private file ${filename} that I just downloaded. Look in Downloads or ask me for its location. Read its JSON fields url and token within a local script, keeping the token out of chat, command output and project files. ${config} Verify that the server offers search_memory, and tell me if I need to restart the client.`;
}

// Keep the prompt visible and selectable when the browser denies clipboard access.
export function promptControl(value, { label = 'Copy setup prompt', beforeCopy } = {}) {
  const group = document.createElement('div');
  group.className = 'prompt-control';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button primary';
  button.textContent = label;
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'View prompt';
  const text = document.createElement('textarea');
  text.readOnly = true;
  text.spellcheck = false;
  text.setAttribute('aria-label', 'Setup prompt');
  text.value = value;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.className = 'muted';
  details.append(summary, text);
  button.addEventListener('click', async () => {
    if (beforeCopy) beforeCopy();
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = 'Copied. Paste it into your agent chat.';
    } catch {
      details.open = true;
      text.focus();
      text.select();
      status.textContent = 'Prompt selected. Use your device’s Copy command.';
    }
  });
  group.append(button, details, status);
  return group;
}

export function projectSetup(owner, profile, origin) {
  const command = `(p=$(mktemp) && trap 'rm -f "$p"' EXIT && curl -fsS '${origin}/project.py' -o "$p" && python3 -I "$p" setup ${owner} ${profile})`;
  const prompt = `Connect this Git project to memrize.ai. Run the following command from the project's working directory. It detects Codex and Claude Code. Show me the approval code, let me choose permissions in the browser, and report the verification result. If this chat cannot install user hooks, give me the same command for Terminal.\n\n${command}`;
  return { command, prompt };
}

export function projectRequest(fragment) {
  if (!fragment.startsWith('#project=') || fragment.length > 2500) return null;
  try {
    const request = JSON.parse(decodeURIComponent(fragment.slice(9)));
    const validId = new RegExp('^' + uuid + '$');
    if (typeof request.project !== 'string' || !request.project.trim() || request.project.length > 40 || !validId.test(request.owner) || !validId.test(request.profileId) || !Number.isSafeInteger(request.deadline)
        || !Array.isArray(request.agents) || !request.agents.length || request.agents.length > 2) return null;
    for (const agent of request.agents) {
      if (!['codex', 'claude'].includes(agent.client) || !validId.test(agent.id) || !/^[a-f0-9]{64}$/u.test(agent.hash)) return null;
    }
    if (new Set(request.agents.map(a => a.client)).size !== request.agents.length) return null;
    return request;
  } catch { return null; }
}
