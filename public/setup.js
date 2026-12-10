export function serverName(id) {
  return 'memory-' + id.replaceAll('-', '').slice(0, 16);
}

export function recallTestPrompt(id, profileName) {
  return `Use memrize.ai get_memory with ID ${id} in the ${profileName} profile. Tell me what the saved memory says.`;
}

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pairing = new RegExp('^#pair=(codex|claude)\\.(' + uuid + ')\\.(' + uuid + ')\\.([a-f0-9]{64})\\.([0-9]{10})$');

export function agentRequest(fragment) {
  if (!fragment.startsWith('#agent=') || fragment.length > 2200) return null;
  try {
    const { client, id, hash, deadline, profile, account, access, session } = JSON.parse(decodeURIComponent(fragment.slice(7)));
    if (!['codex', 'claude'].includes(client) || !new RegExp('^' + uuid + '$').test(id) ||
        !/^[a-f0-9]{64}$/u.test(hash) || !Number.isSafeInteger(deadline) || !['read', 'write', 'edit'].includes(access) ||
        (session !== undefined && typeof session !== 'boolean') ||
        (profile !== undefined && (typeof profile !== 'string' || !profile.trim() || profile.length > 40)) ||
        (account !== undefined && (typeof account !== 'string' || account.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(account)))) return null;
    return { client, id, hash, deadline, profile, account, access, session };
  } catch { return null; }
}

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
  return `Set up memrize.ai locally on this computer. If I already have a memrize.ai installation, use its directory and preserve its database and adjacent Stash folder. Otherwise download ${downloadUrl} and extract it into a new folder.\n\nUse Apple silicon macOS or glibc Linux on x64 or ARM64, with Node.js 22.13 or later. From the memeriz folder, run npm ci. For a new installation, ask which email I want for my local account, then run npm run invite -- with that email as the single argument. Keep the one-time invitation private and open it in my browser once the server is ready. I’ll choose my password there.\n\nStart the server with npm start if it isn’t already running, keep it running locally, and verify http://127.0.0.1:4317/health (use the configured port if different). Open the workspace in my browser. Tell me where it was installed and how to restart it.`;
}

export function privateFilePrompt(client, name, filename) {
  const config = client === 'codex'
    ? `Merge an entry named ${name} into the Codex user config. Set its url to the file’s url and its http_headers.Authorization to "Bearer " followed by the token. Preserve other settings.`
    : client === 'claude'
      ? `Configure Claude Code at user scope. In the local script, construct {type: "http", url, headers: {Authorization: "Bearer " + token}} from the file. Invoke claude with the arguments ["mcp", "add-json", "${name}", JSON.stringify(config), "--scope", "user"] using a child process with shell expansion disabled. Reuse an existing matching entry.`
      : `Configure the current MCP client with the file’s url using Streamable HTTP and a bearer token in its private credential settings. For Strands Stash, if the Memrize source is installed, run npm run stash:connect -- with the private file path and the selected project directory as separate arguments. This attaches the profile using Stash and verifies search_memory.`;
  return `Connect my agent to memrize.ai on this computer using the private file ${filename} that I just downloaded. Look in Downloads or ask me for its location. Read its JSON fields url and token within a local script, keeping the token out of chat, command output and project files. ${config} Verify that the server offers search_memory, and tell me if I need to restart the client.`;
}

// Keep the prompt visible and selectable when the browser denies clipboard access.
export function promptControl(value, { label = 'Copy setup prompt', beforeCopy, previewIn } = {}) {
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
      if (previewIn) {
        button.textContent = 'Copied';
        status.className = 'sr-only';
      }
      status.textContent = 'Copied. Paste it into your agent chat.';
    } catch {
      if (previewIn) previewIn.open = true;
      button.textContent = label;
      status.className = 'muted';
      details.open = true;
      text.focus();
      text.select();
      status.textContent = 'Prompt selected. Use your device’s Copy command.';
    }
  });
  group.append(button);
  (previewIn ?? group).append(details);
  group.append(status);
  return group;
}

export function chatgptPrompt(origin) {
  return `Open ${origin}/chatgpt in the ChatGPT desktop app’s built-in browser. Let me sign in and choose the memory profile and access. Then use the memrize_profile site tool to verify my connection. Once verified, report the profile and stop setup. Use the open tab when I ask about my memories. If the shared profile has auto-save enabled, use auto_save_memory for my own clear, standalone facts, preferences and project conventions. Tell me when one is saved or needs review. If this conversation has no browser tools, ask me to open a memory in memrize.ai and choose Copy for chat.`;
}

export function projectSetup(owner, profile, origin) {
  const command = `(p=$(mktemp) && trap 'rm -f "$p"' EXIT && curl -fsS '${origin}/project.py' -o "$p" && python3 -I "$p" setup ${owner} ${profile})`;
  const prompt = `Connect my Git project to memrize.ai. Check the working directory with git rev-parse --show-toplevel. If this is a local project chat, run the command below in my checkout. If you need the project folder, ask me for its path.\n\n${command}\n\nShow me the matching codes so I can choose permissions in my browser. Report the installer’s verification result. If this chat runs remotely or cannot install user hooks, give me the command above in a single copyable block for Terminal on my computer. Terminal will ask for the project folder if needed.`;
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
