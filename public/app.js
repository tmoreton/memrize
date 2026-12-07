const $ = selector => document.querySelector(selector);
const kinds = ['Note', 'Preference', 'Fact', 'Workflow'];
const app = { profiles: [], profileId: null, page: 'memories', items: [], nextOffset: null, hosted: false, desktop: false, remote: false };
let invitation = new URLSearchParams(location.hash.slice(1)).get('invite');
let activeDialog;
let searchTimer;
let listRequest = 0;
let detailRequest = 0;
let connectionsRequest = 0;
let noticeTimer;
const dateShort = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dateLong = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'class') node.className = value;
    else if (key === 'click') node.addEventListener('click', value);
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

function button(label, click, style = 'secondary', attributes = {}) {
  return element('button', { type: 'button', class: `button ${style}`, click, ...attributes }, label);
}

async function api(path, method = 'GET', data) {
  const response = await fetch(`/api${path}`, {
    method, credentials: 'same-origin',
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const body = response.status === 204 ? null : await response.json();
  if (response.status === 401 && response.headers.get('WWW-Authenticate')?.startsWith('Workspace ')) {
    location.assign('/login');
  }
  if (!response.ok) throw Object.assign(new Error(body?.error ?? 'Request failed.'), { status: response.status });
  return body;
}

function notice(message, error = false) {
  const output = $('#notice');
  clearTimeout(noticeTimer);
  output.textContent = message;
  output.hidden = !message;
  output.toggleAttribute('data-error', error);
  if (!error && message) noticeTimer = setTimeout(() => { output.hidden = true; }, 4200);
}

function showAuth(error = '') {
  $('#workspace').hidden = true;
  $('#auth').hidden = false;
  $('#auth-title').textContent = invitation ? 'Set up your account' : 'Sign in';
  $('#auth-description').textContent = invitation ? 'Choose a password with at least 12 characters.' : 'Open your private memory workspace.';
  $('#auth-submit').textContent = invitation ? 'Create account' : 'Sign in';
  $('#auth-password').autocomplete = invitation ? 'new-password' : 'current-password';
  $('#auth-password').minLength = invitation ? 12 : 0;
  $('#auth-email').readOnly = Boolean(invitation);
  $('#auth-error').textContent = error;
  $('#auth-error').hidden = !error;
}

function forgetInvite() {
  invitation = null;
  history.replaceState(null, '', location.pathname);
}

async function openWorkspace(user) {
  const data = await api('/profiles');
  app.profiles = data.profiles;
  app.profileId = app.profiles[0]?.id;
  app.page = 'memories';
  app.items = [];
  $('#search').value = '';
  $('#kind-filter').value = '';
  $('#account-email').textContent = user.email;
  $('#account-role').textContent = user.role === 'admin' ? 'Administrator' : 'Member';
  $('#avatar').textContent = user.email.slice(0, 2).toUpperCase();
  $('#invite-nav').hidden = user.role !== 'admin';
  $('#connections-nav').hidden = app.hosted && !app.desktop && !app.remote;
  $('#auth').hidden = true;
  $('#workspace').hidden = false;
  notice('');
  showPage();
  await refreshList();
}

function currentProfile() {
  return app.profiles.find(profile => profile.id === app.profileId);
}

function memoriesPath(profileId = app.profileId) {
  return `/profiles/${profileId}/memories`;
}

function renderNavigation() {
  $('#profiles').replaceChildren(...app.profiles.map(profile => {
    const item = element('button', { type: 'button', class: 'nav-item', click: () => changeProfile(profile.id) }, profile.name);
    if (app.page === 'memories' && profile.id === app.profileId) item.setAttribute('aria-current', 'page');
    return item;
  }));
  if (app.page === 'connections') $('#connections-nav').setAttribute('aria-current', 'page');
  else $('#connections-nav').removeAttribute('aria-current');
}

function showPage() {
  const memories = app.page === 'memories';
  $('#page-title').textContent = memories ? currentProfile()?.name ?? 'Profiles' : 'Agent connections';
  const helperOnly = app.desktop && !app.remote;
  $('#page-description').textContent = memories ? 'Save context your agents can use.'
    : helperOnly ? 'Share one profile with Codex or Claude Code.' : 'Choose a profile for each connection.';
  $('#page-action-label').textContent = memories ? 'New memory' : helperOnly ? 'Manage access' : 'New connection';
  $('#memories-page').hidden = !memories;
  $('#connections-page').hidden = memories;
  renderNavigation();
}

function setMenu(open) {
  $('#workspace').toggleAttribute('data-menu-open', open);
  $('#menu-toggle').setAttribute('aria-expanded', String(open));
}

function changeProfile(profileId) {
  clearTimeout(searchTimer);
  app.profileId = profileId;
  app.page = 'memories';
  app.items = [];
  app.nextOffset = null;
  setMenu(false);
  detailRequest += 1;
  $('#search').value = '';
  $('#kind-filter').value = '';
  notice('');
  showPage();
  renderList(true);
  void refreshList();
}

function empty(title, text) {
  return element('div', { class: 'empty' }, element('strong', {}, title), element('p', {}, text));
}

function badge(kind) {
  return element('span', { class: 'badge', 'data-kind': kind }, kind);
}

function renderList(loading = false) {
  const list = $('#memory-list');
  const filtered = $('#search').value.trim() || $('#kind-filter').value;
  $('#list-label').textContent = loading ? 'Loading memories' : `${app.items.length}${app.nextOffset === null ? '' : '+'} ${app.items.length === 1 ? 'memory' : 'memories'}`;
  $('#more').hidden = loading || app.nextOffset === null;
  if (!app.items.length) {
    const message = filtered ? 'Try another search or change the type filter.' : 'Add a note, preference, fact, or workflow to this profile.';
    list.replaceChildren(...(loading ? [] : [empty(filtered ? 'No matches' : 'No memories yet', message)]));
    return;
  }
  list.replaceChildren(...app.items.map(memory => element('button', {
    type: 'button', class: 'memory-row', 'aria-haspopup': 'dialog',
    click: () => void loadMemory(memory.id),
  }, element('div', { class: 'row-top' }, element('span', { class: 'row-title' }, memory.title),
    element('time', { class: 'row-date', datetime: new Date(memory.updatedAt).toISOString() }, dateShort.format(memory.updatedAt))),
  element('span', { class: 'row-preview' }, memory.preview), badge(memory.kind))));
}

function showMemory(memory) {
  dialog({
    title: memory.title, description: `${currentProfile().name} · ${memory.kind}`,
    controls: [element('div', { class: 'memory-details' },
      element('p', { class: 'memory-body' }, memory.body),
      element('p', { class: 'meta' }, `Saved by ${memory.sourceLabel} · Updated ${dateLong.format(memory.updatedAt)}`))],
    extra: [button('Edit', () => memoryEditor(memory)),
      button('Delete', () => deleteMemory(memory), 'secondary delete-button')],
  });
}

async function loadMemory(memoryId) {
  const request = ++detailRequest;
  try {
    const { memory } = await api(`${memoriesPath()}/${memoryId}`);
    if (request !== detailRequest || app.page !== 'memories') return;
    if (!$('#dialog').open) showMemory(memory);
  } catch (error) {
    if (request === detailRequest) notice(error.message, true);
  }
}

async function refreshList({ append = false } = {}) {
  const request = ++listRequest;
  const params = new URLSearchParams({ limit: '16' });
  const query = $('#search').value.trim();
  if (query) params.set('q', query);
  if ($('#kind-filter').value) params.set('kind', $('#kind-filter').value);
  if (append && app.nextOffset !== null) params.set('offset', app.nextOffset);
  try {
    const { items, nextOffset } = await api(`${memoriesPath()}?${params}`);
    if (request !== listRequest || app.page !== 'memories' || query !== $('#search').value.trim()) return;
    const known = new Set(app.items.map(item => item.id));
    app.items = append ? [...app.items, ...items.filter(item => !known.has(item.id))] : items;
    app.nextOffset = nextOffset;
    renderList();
  } catch (error) {
    if (request === listRequest) notice(error.message, true);
  }
}

function options(values) {
  return values.map(([value, label]) => element('option', { value }, label));
}

function field(label, input) {
  return element('label', { class: 'dialog-field' }, label, input);
}

function input(name, value = '', attrs = {}) {
  const node = element('input', { name, type: 'text', required: '', ...attrs });
  node.value = value;
  return node;
}

function select(name, values, value) {
  const node = element('select', { name, required: '' }, ...options(values));
  if (value) node.value = value;
  return node;
}

function dialog({ title, description = '', controls = [], extra = [], action = 'Save', danger = false, submit }) {
  const modal = $('#dialog');
  activeDialog = { submit };
  $('#dialog-title').textContent = title;
  $('#dialog-description').textContent = description;
  $('#dialog-description').hidden = !description;
  $('#dialog-content').replaceChildren(...controls);
  $('#dialog-extra').replaceChildren(...extra);
  $('#dialog-error').hidden = true;
  const confirm = $('#dialog-submit');
  confirm.textContent = action;
  confirm.className = `button ${danger ? 'danger' : 'primary'}`;
  confirm.disabled = false;
  confirm.hidden = !submit;
  $('#dialog-cancel').textContent = submit ? 'Cancel' : 'Done';
  if (!modal.open) modal.showModal();
  const firstField = $('#dialog-content input:not([readonly]), #dialog-content textarea, #dialog-content select');
  if (firstField) firstField.focus();
  else $('#dialog-cancel').focus();
}

function memoryEditor(memory) {
  const profileId = app.profileId;
  const textArea = element('textarea', { name: 'body', required: '', maxlength: '4000', placeholder: 'What should the agent remember?' });
  textArea.value = memory?.body ?? '';
  dialog({
    title: memory ? 'Edit memory' : 'New memory', description: `Profile · ${currentProfile().name}`,
    controls: [field('Title', input('title', memory?.title, { maxlength: '120', placeholder: 'A short, searchable title' })),
      field('Type', select('kind', kinds.map(kind => [kind, kind]), memory?.kind)), field('Memory', textArea)],
    action: 'Save memory',
    submit: async values => {
      if (memory) await api(`${memoriesPath(profileId)}/${memory.id}`, 'PATCH', { ...values, version: memory.version });
      else await api(memoriesPath(profileId), 'POST', values);
      $('#search').value = '';
      $('#kind-filter').value = '';
      await refreshList();
      notice('Memory saved.');
    },
  });
}

function deleteMemory(memory) {
  const path = `${memoriesPath()}/${memory.id}`;
  dialog({ title: 'Delete memory?', description: `“${memory.title}” will be removed from this profile and future searches.`,
    action: 'Delete memory', danger: true,
    submit: async () => {
      await api(path, 'DELETE');
      detailRequest += 1;
      await refreshList();
      notice('Memory deleted.');
    },
  });
}

function newProfile() {
  dialog({ title: 'New profile', controls: [field('Profile name', input('name', '', { maxlength: '40', placeholder: 'e.g. Research' }))],
    action: 'Create profile', submit: async data => {
      const { profile } = await api('/profiles', 'POST', data);
      app.profiles.push(profile);
      changeProfile(profile.id);
    },
  });
}

function copyField(label, value, multiline = false) {
  const attrs = { readonly: '', autocomplete: 'off', spellcheck: 'false' };
  const text = multiline ? element('textarea', attrs) : input(label, value, attrs);
  text.value = value;
  const copy = button('Copy', async () => {
    try {
      await navigator.clipboard.writeText(value);
      copy.textContent = 'Copied';
    } catch {
      text.select();
      copy.textContent = 'Selected';
    }
  }, 'secondary', { 'aria-label': `Copy ${label}` });
  const fieldId = `copy-${label.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`;
  return element('div', { class: 'dialog-field' }, element('label', { for: fieldId }, label),
    element('div', { class: 'copy-field' }, Object.assign(text, { id: fieldId }), copy));
}

function inviteUser() {
  dialog({ title: 'Invite a user',
    description: app.hosted ? 'Email a temporary password for their own workspace.' : 'Generate a link to share with the new user.',
    controls: [field('Email address', input('email', '', { type: 'email', maxlength: '254', placeholder: 'name@example.com' }))],
    action: app.hosted ? 'Send invitation' : 'Create invitation', submit: async data => {
      if (app.hosted) {
        await api('/invitations', 'POST', data);
        notice('Invitation sent.');
        return;
      }
      const { url, expiresAt } = await api('/invitations', 'POST', data);
      dialog({ title: 'Invitation ready', description: `Share this link with the invited user. It expires ${dateLong.format(expiresAt)}.`,
        controls: [copyField('Invitation link', url)] });
    },
  });
}

async function refreshConnections() {
  const request = ++connectionsRequest;
  try {
    if (app.desktop && !app.remote) {
      const { profile } = await api('/desktop');
      if (request !== connectionsRequest || app.page !== 'connections') return;
      $('#connection-list').replaceChildren(
        element('article', { class: 'connection-row' },
          element('div', { class: 'connection-details' }, element('strong', {}, 'Local MCP'),
            element('div', { class: 'connection-info' },
              element('span', {}, profile ? profile.name : 'Access off'),
              ...(profile ? [element('span', { class: 'connection-status' }, 'Read only')] : [])))),
        element('p', { class: 'muted' }, 'After sharing, sign in through the Memory Workspace MCP helper in your terminal.'));
      return;
    }
    const { connections } = await api(app.remote ? '/remote-connections' : '/connections');
    if (request !== connectionsRequest || app.page !== 'connections') return;
    $('#connection-list').replaceChildren(...(connections.length ? connections.map(connection => {
      const profileName = app.remote ? app.profiles.find(profile => profile.id === connection.profileId)?.name : connection.profileName;
      const permission = connection.permission ?? 'read';
      const active = !connection.revokedAt && connection.expiresAt > Date.now();
      const status = connection.revokedAt ? 'Revoked' : active ? 'Active' : 'Expired';
      return element('article', { class: 'connection-row' }, element('div', { class: 'connection-details' },
        element('strong', {}, connection.label), element('div', { class: 'connection-info' },
          element('span', {}, profileName ?? 'Profile'), element('span', {}, permission === 'edit' ? 'Read, add and edit' : permission === 'write' ? 'Read and add' : 'Read only'),
          element('span', { class: active ? 'connection-status' : '' }, status),
          ...(active ? [element('span', {}, `Expires ${dateShort.format(connection.expiresAt)}`)] : []))),
      ...(active ? [button('Revoke', () => revokeConnection(connection, profileName), 'secondary delete-button', { 'aria-label': `Revoke ${connection.label}` })] : []));
    }) : [empty('No agent connections yet', 'Create a connection to give an agent access to one profile.')]));
    if (app.remote && app.desktop) {
      $('#connection-list').append(button('Manage existing helper access', manageDesktopAccess));
    }
  } catch (error) {
    if (request === connectionsRequest) notice(error.message, true);
  }
}

async function manageDesktopAccess() {
  try {
    const { profile } = await api('/desktop');
    dialog({ title: 'Local agent access', description: 'All signed-in desktop helpers can read the profile you choose here.',
      controls: [field('Shared profile', select('profileId', [['off', 'Access off'],
        ...app.profiles.map(({ id, name }) => [id, name])], profile?.id ?? 'off'))],
      submit: async ({ profileId }) => {
        const selected = profileId === 'off' ? null : profileId;
        await api('/desktop', 'PUT', { profileId: selected });
        await refreshConnections();
        notice(selected ? 'Profile shared with desktop agents.' : 'Desktop access turned off.');
      },
    });
  } catch (error) {
    notice(error.message, true);
  }
}

function newConnection() {
  dialog({ title: 'New agent connection', description: 'Give one agent access to one profile for 30 days.',
    controls: [field('Connection name', input('label', '', { maxlength: '60', placeholder: 'e.g. Laptop agent' })),
      field('Profile', select('profileId', app.profiles.map(profile => [profile.id, profile.name]), app.profileId)),
      field('Permission', select('permission', [['read', 'Read only'], ['write', 'Read and add'], ['edit', 'Read, add and edit']]))],
    action: 'Create connection', submit: async ({ profileId, ...data }) => {
      const { mcpUrl, token } = await api(`/profiles/${profileId}/connections`, 'POST', data);
      dialog({ title: 'Connect your agent', description: 'Use Streamable HTTP for MCP. Copy the authorization header now.',
        controls: [copyField('MCP URL', mcpUrl), copyField('REST URL', `${location.origin}/api/agent/memories`),
          copyField('Authorization header', `Bearer ${token}`)] });
      await refreshConnections();
    },
  });
}

function showRemoteSetup(client, { connection, key, setup }) {
  const name = `memory-${connection.id.replaceAll('-', '').slice(0, 16)}`;
  const headers = { 'X-Memory-Connection': key };
  if (client === 'token') {
    return dialog({ title: 'Connect an MCP agent', description: 'Save the token now. Set it as MEMERIZ_TOKEN in your agent’s environment.',
      controls: [copyField('MCP URL', setup.url), copyField('Token', key),
        copyField('Codex', `codex mcp add ${name} --url ${setup.url} --bearer-token-env-var MEMERIZ_TOKEN`),
        copyField('Claude Code', `claude mcp add --transport http --scope user ${name} ${setup.url} --header "Authorization: Bearer \${MEMERIZ_TOKEN}"`),
        copyField('Other clients', 'Streamable HTTP with Authorization: Bearer <your token>')] });
  }
  if (client === 'claude') {
    const config = JSON.stringify({
      type: 'http', url: setup.url, headers,
      oauth: { clientId: setup.clientId, callbackPort: setup.claudeCallbackPort },
    });
    return dialog({ title: 'Connect Claude Code',
      description: 'Run the setup command and paste the configuration. Press Enter, then Control+D. Run the sign-in command. Keep the configuration private.',
      controls: [copyField('Setup command', `claude mcp add-json ${name} - --scope user`),
        copyField('Connection configuration', config, true), copyField('Sign-in command', `claude mcp login ${name}`)] });
  }
  const config = [
    `[mcp_servers.${name}]`,
    `url = ${JSON.stringify(setup.url)}`,
    `oauth_resource = ${JSON.stringify(setup.url)}`,
    'scopes = ["openid"]',
    `http_headers = { "X-Memory-Connection" = ${JSON.stringify(key)} }`,
    '',
    `[mcp_servers.${name}.oauth]`,
    `client_id = ${JSON.stringify(setup.clientId)}`,
    `callback_url = ${JSON.stringify(setup.codexCallback)}`,
    `callback_port = ${new URL(setup.codexCallback).port}`,
  ].join('\n');
  return dialog({ title: 'Connect Codex',
    description: 'Add this to your user config at ~/.codex/config.toml, then run the sign-in command. Keep the configuration private.',
    controls: [copyField('Connection configuration', config, true), copyField('Sign-in command', `codex mcp login ${name}`)] });
}

function newRemoteConnection() {
  dialog({ title: 'New agent connection', description: 'Choose what one agent can do in this profile for 30 days.',
    controls: [field('Connection name', input('label', '', { maxlength: '60', placeholder: 'e.g. Work laptop' })),
      field('Profile', select('profileId', app.profiles.map(({ id, name }) => [id, name]), app.profileId)),
      field('Permission', select('permission', [['read', 'Read only'], ['write', 'Read and add'], ['edit', 'Read, add and edit']])),
      field('Sign-in method', select('client', [['token', 'Agent token · Codex, Claude Code, Stash or other'], ['codex', 'Codex OAuth'], ['claude', 'Claude Code OAuth']]))],
    action: 'Create connection', submit: async ({ client, ...data }) => {
      showRemoteSetup(client, await api('/remote-connections', 'POST', { ...data, authentication: client === 'token' ? 'token' : 'oauth' }));
      await refreshConnections();
    },
  });
}

function revokeConnection(connection, profileName) {
  dialog({ title: 'Revoke this connection?',
    description: `“${connection.label}” will lose access${profileName ? ` to ${profileName}` : ''}.`,
    action: 'Revoke connection', danger: true,
    submit: async () => {
      const path = app.remote ? '/remote-connections' : '/connections';
      await api(`${path}/${connection.id}`, 'DELETE');
      await refreshConnections();
      notice('Connection revoked.');
    },
  });
}

$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const password = $('#auth-password').value;
  const email = $('#auth-email').value;
  $('#auth-submit').disabled = true;
  try {
    const { user } = invitation
      ? await api('/invitations/accept', 'POST', { token: invitation, password })
      : await api('/auth/login', 'POST', { email, password });
    if (invitation) forgetInvite();
    $('#auth-password').value = '';
    await openWorkspace(user);
  } catch (error) {
    showAuth(error.message);
  } finally {
    $('#auth-submit').disabled = false;
  }
});
$('#logout').addEventListener('click', async () => {
  try {
    const result = await api('/auth/logout', 'POST', {});
    if (app.hosted) return location.assign(result.logoutUrl);
    app.items = [];
    listRequest += 1;
    detailRequest += 1;
    connectionsRequest += 1;
    $('#memory-list').replaceChildren();
    $('#connection-list').replaceChildren();
    $('#profiles').replaceChildren();
    setMenu(false);
    showAuth();
    $('#auth-email').focus();
  } catch (error) { notice(error.message, true); }
});
$('#menu-toggle').addEventListener('click', () => setMenu(!$('#workspace').hasAttribute('data-menu-open')));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#workspace').hasAttribute('data-menu-open') && !$('#dialog').open) {
    setMenu(false);
    $('#menu-toggle').focus();
  }
});
$('#export').addEventListener('click', async () => {
  const profile = currentProfile();
  const control = $('#export');
  control.disabled = true;
  try {
    const memories = [];
    let after = null;
    do {
      const page = await api(`/profiles/${profile.id}/export${after ? '?after=' + encodeURIComponent(after) : ''}`);
      memories.push(...page.items);
      after = page.next;
    } while (after);
    const file = new Blob([JSON.stringify({ format: 'memeriz.v1', profile, memories }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(file);
    const link = element('a', { href: url, download: `memeriz-${profile.name.replace(/[^\p{L}\p{N}_-]/gu, '-')}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    notice(`Downloaded ${memories.length} ${memories.length === 1 ? 'memory' : 'memories'} from ${profile.name}.`);
  } catch (error) { notice(error.message, true); }
  finally { control.disabled = false; }
});
$('#new-profile').addEventListener('click', newProfile);
$('#invite-nav').addEventListener('click', inviteUser);
$('#page-action').addEventListener('click', () => {
  if (app.page === 'memories') return memoryEditor();
  if (app.remote) return newRemoteConnection();
  return app.desktop ? manageDesktopAccess() : newConnection();
});
$('#connections-nav').addEventListener('click', () => {
  detailRequest += 1;
  app.page = 'connections';
  setMenu(false);
  notice('');
  showPage();
  void refreshConnections();
});
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void refreshList(), 170);
});
$('#kind-filter').addEventListener('change', () => void refreshList());
$('#more').addEventListener('click', async () => {
  $('#more').disabled = true;
  await refreshList({ append: true });
  $('#more').disabled = false;
});
for (const key of ['#dialog-close', '#dialog-cancel']) $(key).addEventListener('click', () => $('#dialog').close());
$('#dialog').addEventListener('close', () => {
  if ($('#dialog').open) return;
  activeDialog = null;
  $('#dialog-content').replaceChildren();
  $('#dialog-extra').replaceChildren();
});
$('#dialog-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = activeDialog;
  if (!form?.submit || $('#dialog-submit').disabled) return;
  $('#dialog-submit').disabled = true;
  $('#dialog-error').hidden = true;
  try {
    await form.submit(Object.fromEntries(new FormData(event.currentTarget)));
    if (activeDialog === form) $('#dialog').close();
  } catch (error) {
    if (activeDialog === form) {
      $('#dialog-error').textContent = error.message;
      $('#dialog-error').hidden = false;
    }
  } finally {
    $('#dialog-submit').disabled = false;
  }
});

async function initialize() {
  try {
    ({ hosted: app.hosted, desktop: app.desktop, remote: app.remote } = await api('/config'));
    if (!app.hosted && invitation) {
      const { email } = await api('/invitations/lookup', 'POST', { token: invitation });
      $('#auth-email').value = email;
      showAuth();
      $('#auth-password').focus();
      return;
    }
    const { user } = await api('/session');
    await openWorkspace(user);
  } catch (error) {
    if (invitation) forgetInvite();
    if (app.hosted) {
      if (error.status !== 401) {
        $('#auth').hidden = false;
        $('#auth-title').textContent = 'Could not open the workspace';
        $('#auth-description').textContent = 'Reload the page to try again.';
        $('#auth-form').hidden = true;
      }
      return;
    }
    showAuth(error.status === 401 ? '' : error.message);
  }
}

void initialize();
