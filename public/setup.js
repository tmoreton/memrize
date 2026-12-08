export function serverName(id) {
  return 'memory-' + id.replaceAll('-', '').slice(0, 16);
}

export function hostedSetup(client, id, setup) {
  const name = serverName(id);
  const headers = { 'X-Memory-Connection': setup.reference };
  let config;
  let instructions;
  if (client === 'claude') {
    config = JSON.stringify({ type: 'http', url: setup.url, headers,
      oauth: { clientId: setup.clientId, callbackPort: setup.claudeCallbackPort } });
    instructions = `Configure Claude Code at user scope. Run this command if the entry is missing:\nclaude mcp add-json ${name} '${config}' --scope user\nIf the entry already exists, verify its configuration before reusing it.\nRun: claude mcp login ${name}`;
  } else {
    config = [
      `[mcp_servers.${name}]`, `url = ${JSON.stringify(setup.url)}`,
      `scopes = ${JSON.stringify(["openid", setup.url + "/connect"])}`,
      `http_headers = { "X-Memory-Connection" = ${JSON.stringify(setup.reference)} }`, '',
      `[mcp_servers.${name}.oauth]`, `client_id = ${JSON.stringify(setup.clientId)}`,
      `callback_url = ${JSON.stringify(setup.codexCallback)}`,
      `callback_port = ${new URL(setup.codexCallback).port}`,
    ].join('\n');
    instructions = `Configure Codex by merging these tables into the user config (normally ~/.codex/config.toml). Preserve other settings and update the existing entry if present.\n\n${config}\n\nRun: codex mcp login ${name}`;
  }
  return { name, config, prompt: `Connect this agent to my Memeriz workspace. Apply the setup on this computer.\n\n${instructions}\n\nUse an interactive terminal for login and let me sign in to Memeriz in the browser. Verify the connection by listing its MCP tools and checking for search_memory. If this chat needs a restart to load the tools, tell me.` };
}

export function localInstallPrompt(downloadUrl) {
  return `Set up Memeriz locally on this computer. If I already have a Memeriz installation, use its directory and existing database. Otherwise download ${downloadUrl} and extract it into a new folder.\n\nCheck that Node.js is version 22.13 or later. From the memeriz folder, run npm ci. For a new installation, ask which email I want for my local account, then run npm run invite -- with that email as the single argument. Keep the one-time invitation private and open it in my browser once the server is ready. I’ll choose my password there.\n\nStart the server with npm start if it isn’t already running, keep it running locally, and verify http://127.0.0.1:4317/health (use the configured port if different). Open the workspace in my browser. Tell me where it was installed and how to restart it.`;
}

export function privateFilePrompt(client, name, filename) {
  const config = client === 'codex'
    ? `Merge an entry named ${name} into the Codex user config. Set its url to the file’s url and its http_headers.Authorization to "Bearer " followed by the token. Preserve other settings.`
    : client === 'claude'
      ? `Configure Claude Code at user scope. In the local script, construct {type: "http", url, headers: {Authorization: "Bearer " + token}} from the file. Invoke claude with the arguments ["mcp", "add-json", "${name}", JSON.stringify(config), "--scope", "user"] using a child process with shell expansion disabled. Reuse an existing matching entry.`
      : `Configure the current MCP client with the file’s url using Streamable HTTP and a bearer token in its private credential settings. For Strands Stash, use an MCP source on the intended mount and make the token available through a private environment variable.`;
  return `Connect my agent to Memeriz on this computer using the private file ${filename} that I just downloaded. Look in Downloads or ask me for its location. Read its JSON fields url and token within a local script, keeping the token out of chat, command output and project files. ${config} Verify that the server offers search_memory, and tell me if I need to restart the client.`;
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
