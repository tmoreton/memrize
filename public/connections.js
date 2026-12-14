import { $, button, copyField, dateLong, dateShort, dialog, downloadJSON, element, empty, field, input, select } from './ui.js';
import { agentClientNames, agentRequest, chatgptPrompt, projectSetup, projectRequest, hostedSetup,
  pairingRequest, privateFilePrompt, promptControl, serverName } from './setup.js';

export function agentConnections({ app, api, files, notice, openConnections, startMemoryTest, changeProfile }) {
  let generation = 0;
  function clear() {
    generation++;
    $('#connection-list').replaceChildren();
  }
  function create() {
    return app.desktop && !app.remote ? manageDesktopAccess() : connectionForm();
  }

  function connectionApproved(connection, title, description) {
    dialog({ title, description, extra: [button('Test memory', () => startMemoryTest(connection))] });
  }

  const grantsPath = () => app.remote ? '/remote-connections' : '/connections';
  const permissions = { read: 'Read only', write: 'Read and add', edit: 'Read, add and edit' };
  const profileOptions = () => app.profiles.map(({ id, name }) => [id, name]);

  function accessRow(label, info, connection) {
    const details = element('div', { class: 'connection-details' },
      element('strong', {}, label), element('div', { class: 'connection-info' }, info));
    const actions = element('div', { class: 'connection-actions' });
    if (connection) actions.append(button('Test memory', () => startMemoryTest(connection), 'secondary',
      { 'aria-label': 'Test memory with ' + label, 'aria-haspopup': 'dialog' }));
    return { row: element('article', { class: 'connection-row' }, details, actions), details, actions };
  }

  function grantRow(connection) {
    const { id, label, profileId, expiresAt, permission = 'read' } = connection;
    const profileName = app.profiles.find(profile => profile.id === profileId)?.name ?? connection.profileName ?? 'Profile';
    const paused = !app.profiles.some(profile => profile.id === profileId) && expiresAt > Date.now();
    const active = !paused && expiresAt > Date.now();
    const renewable = connection.authentication === 'client_credentials';
    const info = [profileName, permissions[permission]];
    if (active && permission !== 'read') info.push(connection.autoSave ? 'Auto-save on' : 'Auto-save off');
    const { row, details, actions } = accessRow(label, info.join(' · '), active && connection);
    row.id = 'connection-' + id;
    details.firstChild.append(element('span', { class: 'connection-status', 'data-active': active }, active ? 'Active' : paused ? 'Profile archived' : 'Expired'));

    const dates = [
      connection.lastSearchAt ? 'Last search ' + dateLong.format(connection.lastSearchAt) : 'No recorded search',
      (expiresAt > Date.now() ? renewable ? 'Renews on use · idle limit ' : 'Expires ' : 'Expired ') + dateShort.format(expiresAt),
    ];
    if (active && connection.renewedAt) dates.push('Last renewal ' + dateLong.format(connection.renewedAt));
    if (connection.legacyExpiresAt > Date.now()) dates.push('Original token expires ' + dateShort.format(connection.legacyExpiresAt));
    const controls = element('div', { class: 'connection-actions' });
    const panel = element('div', { id: 'settings-' + id, class: 'connection-settings' },
      element('p', { class: 'muted' }, dates.join(' · ')), controls);
    const manage = button('Manage', () => expand(panel.hidden), 'secondary', {
      'aria-label': 'Manage ' + label + ' in ' + profileName, 'aria-controls': panel.id,
    });
    function expand(open) {
      panel.hidden = !open;
      manage.setAttribute('aria-expanded', String(open));
    }
    expand(document.getElementById(panel.id)?.hidden === false);
    actions.append(manage);
    row.append(panel);

    if (active && app.files) controls.append(button('File access', () => files.settings(profileId, id)));
    if (active && permission !== 'read') {
      const toggle = button(connection.autoSave ? 'Turn off auto-save' : 'Turn on auto-save', async () => {
        toggle.disabled = true;
        try {
          await api(grantsPath() + '/' + id, 'PATCH', { autoSave: !connection.autoSave });
          await refresh();
          notice(connection.autoSave ? 'Auto-save turned off.' : 'Auto-save enabled for ' + profileName + '.');
        } catch (error) { notice(error.message, true); }
        finally { toggle.disabled = false; }
      }, 'secondary', { 'data-setting': 'auto-save' });
      controls.append(toggle);
    }
    if (active && app.remote && connection.canEnableRenewal) controls.append(button('Enable renewal', () => enableRenewal(connection, profileName)));
    if (active && app.remote && !renewable && !connection.project && connection.client !== 'agent') {
      controls.append(button('Set up', () => reopenSetup(connection)));
    }
    controls.append(button('Revoke', () => revokeConnection(connection, profileName), 'secondary delete-button',
      { 'aria-label': 'Revoke ' + label }));
    return row;
  }

  async function refresh() {
    const request = ++generation;
    const current = () => request === generation && app.page === 'connections';
    const list = $('#connection-list');
    try {
      if (app.desktop && !app.remote) {
        const { profile } = await api('/desktop');
        if (!current()) return;
        const connection = profile && { id: 'desktop', profileId: profile.id, label: 'Desktop helper' };
        const last = profile?.lastSearchAt ? 'Last search ' + dateLong.format(profile.lastSearchAt) : 'No recorded search';
        list.replaceChildren(accessRow('Local MCP', profile ? [profile.name, 'Read only', last].join(' · ') : 'Access off', connection).row,
          element('p', { class: 'muted' }, 'After sharing, sign in through the memrize.ai MCP helper in your terminal.'));
        return;
      }
      const [grants, { profiles }] = await Promise.all([api(grantsPath()), api('/profiles')]);
      if (!current()) return;
      app.profiles = profiles;
      const rows = profiles.filter(p => p.chatgptSharedAt).map(p => accessRow('ChatGPT',
        p.name + ' · Last shared ' + dateLong.format(p.chatgptSharedAt), { id: 'chatgpt', label: 'ChatGPT', profileId: p.id }).row);
      for (const grant of grants.connections) if (!grant.revokedAt) rows.push(grantRow(grant));
      if (!rows.length) rows.push(empty('No agent connections yet', 'Choose New connection to share a profile with an agent.'));
      if (app.remote && app.desktop) rows.push(element('details', { class: 'setup-details helper-settings' },
        element('summary', {}, 'Desktop helper settings'), element('div', {}, button('Manage existing helper access', manageDesktopAccess))));
      const focused = document.activeElement.closest('.connection-row')?.id;
      const setting = document.activeElement.dataset.setting;
      list.replaceChildren(...rows);
      if (focused) {
        const row = document.getElementById(focused);
        (row?.querySelector(setting ? '[data-setting]' : '[aria-expanded]') ?? $('#page-action')).focus({ preventScroll: true });
      }
    } catch (error) {
      if (current()) notice(error.message, true);
    }
  }


  async function manageDesktopAccess() {
    try {
      const { profile } = await api('/desktop');
      dialog({ title: 'Local agent access', description: 'All signed-in desktop helpers can read the profile you choose here.',
        controls: [field('Shared profile', select('profileId', [['off', 'Access off'],
          ...profileOptions()], profile?.id ?? 'off'))],
        submit: async ({ profileId }) => {
          const selected = profileId === 'off' ? null : profileId;
          await api('/desktop', 'PUT', { profileId: selected });
          await refresh();
          notice(selected ? 'Profile shared with desktop agents.' : 'Desktop access turned off.');
        },
      });
    } catch (error) {
      notice(error.message, true);
    }
  }

  const agents = [['codex', 'Codex'], ['claude', 'Claude Code'], ['token', 'Other MCP client / Stash']];
  const connectionTypes = [['project', 'Coding project · Codex or Claude Code'], ['chatgpt', 'ChatGPT desktop'], ...agents.map(([id, label]) => [id, id === 'token' ? label : label + ' · device-wide'])];

  function setupMethods(prompt, ...manualControls) {
    const manual = element('div', { class: 'manual-instructions', hidden: '' }, ...manualControls);
    const buttons = element('div', { class: 'setup-methods', role: 'group', 'aria-label': 'Setup method' });
    const byPrompt = button('Use a prompt', () => choose(false), 'method');
    const byHand = button('Manual setup', () => choose(true), 'method');
    function choose(useManual) {
      byPrompt.setAttribute('aria-pressed', String(!useManual));
      byHand.setAttribute('aria-pressed', String(useManual));
      prompt.hidden = useManual;
      manual.hidden = !useManual;
    }
    buttons.append(byPrompt, byHand);
    choose(false);
    return element('div', { class: 'setup-instructions' }, buttons, prompt, manual);
  }

  function showServiceSetup({ connection, key, setup }) {
    const save = button('Save private connection file', () => {
      downloadJSON('memrize-' + connection.id + '.json', { ...setup, credential: key });
    }, 'primary');
    dialog({ title: 'Connect your service',
      description: 'Import this file into your service’s secure settings. It contains a private credential and is available only here. Keep it out of chats and source control.',
      controls: [save, element('p', { class: 'muted' },
        'The service requests one-hour access tokens. Access ends after 30 days without renewal or when you revoke this connection.')] });
  }

  function enableRenewal(connection, profileName) {
    dialog({ title: 'Enable automatic renewal?',
      description: 'Give “' + connection.label + '” a private service credential with the same access to ' + profileName
        + '. Import it into your service before the current token expires on ' + dateLong.format(connection.expiresAt)
        + '. Each exchange extends service access for 30 days. You can revoke both credentials here.',
      action: 'Enable renewal', submit: async () => {
        showServiceSetup(await api('/remote-connections/' + connection.id + '/renewal', 'POST', {}));
        await refresh();
      } });
  }

  function showFileSetup(client, connection, url, token) {
    const name = serverName(connection.id);
    const filename = `memrize-${connection.id}.json`;
    dialog({ title: 'Connect your agent',
      description: 'Use your agent’s chat or configure its MCP settings yourself. Save the private connection details before closing this window.',
      extra: [button('Test memory', () => startMemoryTest(connection))],
      controls: [setupMethods(element('div', { class: 'setup-step' },
        element('p', {}, 'Save the connection file to this computer, then paste the copied prompt into your agent. The token stays in the file.'),
        promptControl(privateFilePrompt(client, name, filename), {
        label: 'Save file & copy prompt', beforeCopy: () => downloadJSON(filename, { url, token }),
      })), element('p', {}, 'Add a Streamable HTTP MCP server to your agent. Enter this URL and the Authorization header, then check its tools for search_memory.'),
        copyField('MCP URL', url), copyField('Authorization header', `Bearer ${token}`),
        ...(!app.hosted ? [copyField('REST URL', `${location.origin}/api/agent/memories`)] : []))] });
  }

  function showChatSetup(client, { connection }) {
    const agent = agents.find(([id]) => id === client)[1];
    const { command, prompt } = hostedSetup(client, connection.id, app.userId, location.origin);
    const profile = app.profiles.find(p => p.id === connection.profileId)?.name;
    const access = permissions[connection.permission];
    dialog({ title: 'Connect ' + agent, description: [profile, access].filter(Boolean).join(' · '),
      extra: [button('Test memory', () => startMemoryTest(connection))],
      controls: promptSetupControls(prompt, copyField('Terminal command', command, true, 'Copy terminal command')) });
  }

  async function checkPairing() {
    const fragment = location.hash || sessionStorage.getItem('memeriz-pair') || '';
    const onboarding = agentRequest(fragment);
    const project = projectRequest(fragment);
    const request = pairingRequest(fragment);
    sessionStorage.removeItem('memeriz-pair');
    if (onboarding) {
      history.replaceState(null, '', location.pathname);
      return approveAgent(onboarding, fragment);
    }
    if (project) {
      history.replaceState(null, '', location.pathname);
      return approveProject(project);
    }
    if (!request) return;
    history.replaceState(null, '', location.pathname);
    const { client, owner, id, hash, deadline } = request;
    if (owner !== app.userId) return notice('This request belongs to another account. Sign in to the workspace that created the connection, then reopen the link from Terminal.', true);
    if (deadline <= Date.now()) return notice('This request expired. Run the setup command again.', true);
    try {
      const { connection } = await api(`/remote-connections/${id}/setup`);
      const agent = agentClientNames[client];
      const profile = app.profiles.find(p => p.id === connection.profileId)?.name ?? 'Profile';
      const code = hash.slice(0, 4).toUpperCase() + '-' + hash.slice(4, 8).toUpperCase();
        dialog({ title: 'Connect ' + agent + '?',
        description: 'Approve only if this code matches the one in your terminal.',
        controls: [element('strong', { class: 'pairing-code' }, code),
          element('p', { class: 'muted' }, [connection.label, profile, permissions[connection.permission], 'Expires ' + dateShort.format(connection.expiresAt)].join(' · '))],
        action: 'Approve connection', submit: async () => {
          await api(`/remote-connections/${id}/devices`, 'POST', { hash, deadline });
          connectionApproved(connection, 'Connection approved', 'Return to your agent to finish setup.');
        } });
    } catch (error) { notice(error.message, true); }
  }

  function approveAgent({ client, id, hash, deadline, profile, account, access, session }, fragment) {
    const name = client === 'agent' ? 'your AI assistant' : agentClientNames[client];
    if (deadline <= Date.now()) return notice('The setup link expired. Run setup again in your agent.', true);
    const email = $('#account-email').textContent;
    async function switchAccount() {
      await api('/auth/logout', 'POST', {});
      location.replace('/connect' + fragment);
    }
    const switchButton = button('Use another account', async () => {
      const approve = $('#dialog-submit');
      if (approve.disabled) return;
      switchButton.disabled = approve.disabled = true;
      try { await switchAccount(); }
      catch (error) {
        $('#dialog-error').textContent = error.message;
        $('#dialog-error').hidden = false;
        switchButton.disabled = approve.disabled = false;
      }
    });
    if (account && account.toLowerCase() !== email.toLowerCase()) {
      return dialog({ title: 'Choose the matching account', description: 'This request is for ' + account +
        '. You are signed in as ' + email + '.', action: 'Use another account', submit: switchAccount });
    }
    const matchesProfile = p => p.name.toLowerCase() === profile?.toLowerCase();
    const existing = app.profiles.find(matchesProfile);
    const profiles = profile ? [existing ? [existing.id, existing.name] : ['create', 'Create profile “' + profile + '”']]
      : profileOptions();
    dialog({ title: 'Connect ' + name + '?', description: 'Signed in as ' + email + '. Match this code with the one in your agent before approving.',
      controls: [element('strong', { class: 'pairing-code' }, hash.slice(0, 8).toUpperCase()),
        field('Shared profile', select('profileId', profiles, profile ? profiles[0][0] : app.profileId)),
        permissionField('Permission', 'permission', 'autoSave', { access }),
        element('p', { class: 'muted' }, 'This connection can read all notes in the selected profile. ',
          access === 'read' ? '' : 'Auto-save lets the agent save short facts and preferences. ',
          'File access is off. ',
          session ? 'Access lasts one hour.' : 'Access lasts 30 days.')],
      extra: account ? [] : [switchButton],
      action: 'Approve connection', submit: async values => {
        let profileId = values.profileId;
        if (profileId === 'create') {
          const current = (await api('/profiles')).profiles.find(matchesProfile);
          profileId = current?.id ?? (await api('/profiles', 'POST', { name: profile })).profile.id;
        }
        await api('/agent-setup/approve', 'POST', { client, id, hash, deadline, account, requestedProfile: profile, session,
          profileId, permission: values.permission, autoSave: !!values.autoSave });
        const next = values.permission === 'read'
          ? 'Paste a handoff prompt to open the saved note, then check the answer against the original.'
          : 'Ask it to save one project decision and prepare a handoff prompt for your other agent.';
        dialog({ title: 'Connection approved', description: 'Return to ' + name + ' to finish setup. ' + next });
      } });
  }

  function promptSetupControls(prompt, alternative) {
    const options = element('details', { class: 'onboarding-options' }, element('summary', {}, 'Other setup options'));
    const actions = element('div', { class: 'onboarding-actions' }, promptControl(prompt, { previewIn: options }));
    options.append(alternative);
    return [actions, options];
  }

  function projectSetupControls(profileId) {
    const { command, prompt } = projectSetup(app.userId, profileId, location.origin);
    return promptSetupControls(prompt, copyField('Terminal command for this project', command, true, 'Copy terminal command'));
  }

  // First run and New connection share the same choices, scope and approval path.
  function connectionForm(first = false) {
    const types = app.remote ? [...connectionTypes, ['service', 'Background service · automatic renewal']] : connectionTypes;
    const picker = select('client', types);
    const profile = select('profileId', profileOptions(), app.profileId);
    const profileField = field('Profile', profile);
    const label = input('label', '', { maxlength: '60', placeholder: 'e.g. Work laptop' });
    label.required = false;
    const name = element('details', { class: 'setup-details' }, element('summary', {}, 'Name this connection'),
      element('div', {}, field('Connection name (optional)', label)));
    const permission = permissionField('Permission', 'permission', 'autoSave');
    const hint = element('p', { class: 'muted', 'aria-live': 'polite' });
    const instructions = element('div', { class: 'setup-content' });
    const fields = [field('Agent', picker), profileField, hint, instructions];
    const byPrompt = () => picker.value === 'project' || picker.value === 'chatgpt';
    const skip = first && button('Skip for now', skipSetup, 'text-button');
    let submit;
    if (first) {
      const form = element('form', { class: 'setup-form' }, ...fields);
      submit = element('button', { class: 'button primary', type: 'submit' }, 'Create connection');
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (byPrompt() || submit.disabled) return;
        submit.disabled = skip.disabled = true;
        try { await createConnection(Object.fromEntries(new FormData(form))); }
        catch (error) { notice(error.message, true); }
        finally { submit.disabled = skip.disabled = false; }
      });
      $('#setup-page').replaceChildren(form);
    } else {
      dialog({ title: 'New agent connection', controls: fields, action: 'Create connection',
        submit: values => { if (!byPrompt()) return createConnection(values); } });
      submit = $('#dialog-submit');
    }
    function update() {
      const project = picker.value === 'project';
      profileField.hidden = picker.value === 'chatgpt';
      hint.textContent = project ? 'Paste the prompt into a Codex or Claude Code chat in your Git project. Confirm access in your browser.'
        : picker.value === 'chatgpt' ? 'Paste the prompt into ChatGPT desktop. Choose a profile in its browser.'
        : picker.value === 'service' ? 'Use a service that stores OAuth credentials securely. Access renews for 30 days with each use.'
        : 'Access lasts 30 days. You can revoke it in Agent connections.';
      if (byPrompt()) {
        const controls = project ? projectSetupControls(profile.value)
          : promptSetupControls(chatgptPrompt(location.origin),
            element('a', { href: '/chatgpt', class: 'onboarding-link' }, 'Open ChatGPT setup'));
        if (first) controls[0].append(skip);
        instructions.replaceChildren(...controls);
      } else {
        instructions.replaceChildren(permission, name);
        if (first) instructions.append(element('div', { class: 'onboarding-actions' }, submit, skip));
      }
      if (!first) {
        submit.hidden = byPrompt();
        $('#dialog-cancel').textContent = byPrompt() ? 'Done' : 'Cancel';
      }
    }
    picker.addEventListener('change', update);
    profile.addEventListener('change', () => { if (picker.value === 'project') update(); });
    update();
  }


  function approveProject({ owner, profileId, project, deadline, agents: detected }) {
    if (owner !== app.userId || deadline <= Date.now()) return notice('Run setup again from the signed-in workspace.', true);
    const choices = detected.map(({ client, hash }) => permissionField(
      agentClientNames[client] + ' · ' + hash.slice(0, 8).toUpperCase(), client, client + '-auto', { allowDisconnect: true }));
    const details = ['Each connected agent can read all notes in this profile for 30 days. Clear auto-save to skip automatic capture of facts and preferences.'];
    if (detected.some(agent => agent.client === 'claude')) details.push('Connecting Claude Code turns off its optional usage metrics and error reporting for this checkout.');
    dialog({ title: 'Link ' + project, description: 'Match the codes shown during setup, then choose what each agent can do.',
      controls: [field('Shared profile', select('profileId', profileOptions(), profileId)), ...choices,
        element('p', { class: 'muted' }, details.join(' '))],
      action: 'Approve project', submit: async values => {
        const agents = detected.filter(a => values[a.client] !== 'off').map(({ id, hash, client }) => ({ id, hash, client, permission: values[client], autoSave: !!values[client + '-auto'] }));
        if (!agents.length) throw new Error('Choose at least one agent to connect.');
        await api('/project-approval', 'POST', { owner, profileId: values.profileId, project, deadline, agents });
        openConnections();
        const reader = agents.find(agent => agent.permission === 'read') ?? agents[0];
        const label = agentClientNames[reader.client] + ' · ' + project;
        connectionApproved({ id: reader.id, profileId: values.profileId, label }, 'Project approved',
          'Let setup finish in your project, then open a fresh chat.' +
          (reader.client === 'codex' ? ' In Codex, open /hooks and trust the memrize.ai hook.' : ''));
      } });
  }

  async function reopenSetup(connection) {
    try {
      const details = await api(`/remote-connections/${connection.id}/setup`);
      const client = connection.client ?? (/claude/iu.test(connection.label) ? 'claude' : /codex/iu.test(connection.label) ? 'codex' : null);
      if (client === 'codex' || client === 'claude') return showChatSetup(client, details);
      const picker = select('client', agents.slice(0, 2));
      dialog({ title: 'Choose your agent', controls: [field('Agent', picker)],
        action: 'Continue', submit: () => showChatSetup(picker.value, details) });
    } catch (error) { notice(error.message, true); }
  }

  function permissionField(label, name, captureName, { access, allowDisconnect = false } = {}) {
    const levels = Object.entries(permissions);
    const choices = access ? levels.slice(0, levels.findIndex(([value]) => value === access) + 1) : levels;
    if (allowDisconnect) choices.push(['off', 'Leave disconnected']);
    const permission = select(name, choices, access ?? 'write');
    const capture = element('input', { name: captureName, type: 'checkbox' });
    let preferred = true;
    capture.addEventListener('change', () => { preferred = capture.checked; });
    function updateCapture() {
      capture.disabled = !['write', 'edit'].includes(permission.value);
      capture.checked = preferred && !capture.disabled;
    }
    permission.addEventListener('change', updateCapture);
    updateCapture();
    return element('div', {}, field(label, permission),
      element('label', { class: 'capture-choice' }, capture, 'Auto-save useful memories'));
  }

  async function createConnection({ client, profileId, permission, label, autoSave }) {
    const data = { label: label?.trim() || (client === 'service' ? 'Background service' : agents.find(([id]) => id === client)[1]), permission, autoSave: !!autoSave };
    if (app.remote) {
      const authentication = client === 'service' ? 'client_credentials' : client === 'token' ? 'token' : 'oauth';
      const result = await api('/remote-connections', 'POST', { ...data, profileId, client, authentication });
      if (client === 'service') showServiceSetup(result);
      else if (client === 'token') showFileSetup(client, result.connection, result.setup.url, result.key);
      else showChatSetup(client, result);
    } else {
      const result = await api(`/profiles/${profileId}/connections`, 'POST', data);
      showFileSetup(client, result.connection, result.mcpUrl, result.token);
    }
    openConnections();
  }

  function revokeConnection(connection, profileName) {
    dialog({ title: 'Revoke this connection?',
      description: `This removes “${connection.label}” from your connections and ends its access${profileName ? ` to ${profileName}` : ''}.`,
      action: 'Revoke connection', danger: true,
      submit: async () => {
        await api(grantsPath() + '/' + connection.id, 'DELETE');
        document.getElementById('connection-' + connection.id)?.remove();
        notice('Connection revoked.');
        await refresh();
      },
    });
  }

  async function skipSetup(event) {
    const skip = event.currentTarget;
    skip.disabled = true;
    try {
      await api('/onboarding/dismiss', 'POST', {});
      changeProfile(app.profileId);
      $('#page-title').focus();
    } catch (error) { notice(error.message, true); }
    finally { skip.disabled = false; }
  }
  return { clear, refresh, checkPairing, welcome: () => connectionForm(true), create };
}
