import { validProjects } from './capture-scope.js';

export function serverName(id) {
  return 'memory-' + id.replaceAll('-', '').slice(0, 16);
}

export function recallTestPrompt(id, profileName) {
  return `Use memrize.ai get_memory with ID ${id} in the ${profileName} profile. Tell me what the saved memory says.`;
}

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pairing = new RegExp('^#pair=(codex|claude)\\.(' + uuid + ')\\.(' + uuid + ')\\.([a-f0-9]{64})\\.([0-9]{10})$');

export const agentClientNames = { codex: 'Codex', claude: 'Claude Code', agent: 'AI assistant' };
export const validSessionMode = ({ client, session }) => client !== 'agent' || session === true;

export function modelDisclosure(model) {
  const service = model === 'Amazon Bedrock' ? model : model + ' on Amazon Bedrock';
  return service + ' receives filtered messages and relevant memories to summarize and save facts. Model charges may apply.';
}

// Drafts live only for this approval. Keep even incomplete project selections
// separate, and apply the saved default only on the first visit to a profile.
export function bindProfileDraft(profiles, picker, create, show) {
  const drafts = new Map();
  function update() {
    const id = picker.value;
    if (!drafts.has(id)) {
      const enabled = profiles.find(p => p.id === id)?.captureDefault !== false;
      drafts.set(id, create(enabled));
    }
    show(drafts.get(id));
  }
  picker.addEventListener('change', update);
  update();
  return () => drafts.get(picker.value);
}

export function agentPrompt(origin, { direct = true, start = origin + '/app' } = {}) {
  const install = direct
    ? 'Run setup for this agent. In Codex or Claude Code, use the default setup with automatic memory unless I request less access. Let me choose the profile, chats and access at approval. For a private shell without install access, use a one-hour session. Show me a clickable link and matching code, wait for my approval and finish automatically.'
    : 'Use the connection options available in my workspace.';
  return `Connect this agent to ${origin}. Follow ${origin}/agents.md. ${install}

If this host only has site tools, offer tab sharing at ${origin}/chatgpt. Without live access, guide me to Copy for chat at ${start}.

Verify a lookup and report the profile, scope, access, auto-save, sync and expiry. No test note needed.`;
}

const crewPair = new RegExp('^#crew=(' + uuid + ')\\.([a-f0-9]{64})\\.([0-9]{13})$');
export function crewRequest(fragment) {
  const match = crewPair.exec(fragment);
  if (!match) return null;
  const [, id, hash, deadline] = match;
  return { id, hash, deadline: Number(deadline) };
}

export function agentRequest(fragment) {
  if (!fragment.startsWith('#agent=') || fragment.length > 96000) return null;
  try {
    const { client, id, hash, deadline, profile, account, access, session, projects } = JSON.parse(decodeURIComponent(fragment.slice(7)));
    if (typeof client !== 'string' || !Object.hasOwn(agentClientNames, client) || !validSessionMode({ client, session }) || !new RegExp('^' + uuid + '$').test(id) ||
        !/^[a-f0-9]{64}$/u.test(hash) || !Number.isSafeInteger(deadline) || !['read', 'write', 'edit'].includes(access) ||
        (session !== undefined && typeof session !== 'boolean') ||
        (projects !== undefined && (session || access !== 'edit' || !validProjects(projects))) ||
        (profile !== undefined && (typeof profile !== 'string' || !profile.trim() || profile.length > 40)) ||
        (account !== undefined && (typeof account !== 'string' || account.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(account)))) return null;
    return { client, id, hash, deadline, profile, account, access, session, ...(projects && { projects }) };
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
  const prompt = `Pair this existing memrize.ai connection with ${agent} on this computer. Run the installer locally, show me its clickable link and code for my usual browser and wait for verification. If you cannot install here, follow ${origin}/agents.md for temporary access or Copy for chat.\n\n${command}`;
  return { command, prompt };
}

export function privateFilePrompt(client, name, filename) {
  const config = client === 'codex'
    ? `Merge an entry named ${name} into the Codex user config. Set its url to the file’s url and its http_headers.Authorization to "Bearer " followed by the token. Preserve other settings.`
    : client === 'claude'
      ? `Configure Claude Code at user scope. In the local script, construct {type: "http", url, headers: {Authorization: "Bearer " + token}} from the file. Invoke claude with the arguments ["mcp", "add-json", "${name}", JSON.stringify(config), "--scope", "user"] using a child process with shell expansion disabled. Reuse an existing matching entry.`
      : `Configure the current MCP client with the file’s url using Streamable HTTP and a bearer token in its private credential settings.`;
  return `Connect my agent to memrize.ai on this computer using the private file ${filename} that I just downloaded. Look in Downloads or ask me for its location. Read its JSON fields url and token within a local script, keeping the token out of chat, command output and project files. ${config} Call search_memory with includeAccess=true to verify a lookup. Tell me the profile, where it works, access, auto-save, expiry and whether I need to restart the client.`;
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
      button.dispatchEvent(new Event('prompt-copied', { bubbles: true }));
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
  return `Open ${origin}/chatgpt in a supported tab so I can approve access. Follow ${origin}/agents.md. Verify a lookup with memrize_profile and search_memory. Report the profile, access and when sharing ends. Without site tools, help me open a saved note at ${origin}/app and use Copy for chat.`;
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
