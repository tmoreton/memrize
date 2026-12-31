import { connectionLifetime } from './capture-scope.js';
import { $, activeDialog, button, copyField, dateLong, dateShort, dialog, downloadJSON, element, empty, field, input, select } from './ui.js';
import { captureApproval, captureDialog, syncStatus } from './capture-ui.js';
import { bindProfileDraft, connectionStatus, syncLabels } from './automatic-memory.js';
import { crewAvailable, crewSetup } from './crew-setup.js';
import { agentClientNames, agentPrompt, agentRequest, crewRequest, chatgptPrompt, modelDisclosure, projectSetup, projectRequest, hostedSetup,
  pairingRequest, privateFilePrompt, promptControl, serverName } from './setup.js';

export function agentConnections({ app, api, files, notice, openConnections, startMemoryTest, changeProfile, organize, refreshAccess }) {
  const crew = crewSetup({ app, api, notice, openConnections, startMemoryTest });
  let generation = 0;
  function clear() {
    generation++;
    $('#connection-list').replaceChildren();
  }
  function create(options = false) {
    if (options === 'kiro' && crewAvailable(app)) return crew.connect();
    if (app.desktop && !app.remote) return manageDesktopAccess();
    if (!app.directSetup) return connectionForm();
    if (options === 'reconnect') return dialog({ title: 'Reconnect chat sync', controls: [
      element('p', {}, 'Paste this prompt into your agent on the original computer. Approve the same profile and choose which chats to sync.'),
      promptControl(agentPrompt(location.origin) + '\n\nStart a fresh native approval for chat sync on this computer. Keep the previous scope unless I choose a change.'),
      element('p', { class: 'muted' }, 'This creates a new connection. It does not extend the old one.'),
    ], dismiss: false });
    const alternatives = element('div', { class: 'setup-alternatives' },
      ...(crewAvailable(app) ? [button('Kiro Crew', crew.connect)] : []),
      element('a', { href: '/chatgpt', class: 'onboarding-link' }, 'ChatGPT desktop · share in one tab'),
      button('Coding project', () => connectionForm('project')),
      button('Other MCP client', () => connectionForm('token')),
      ...(app.remote ? [button('Background service', () => connectionForm('service'))] : []),
      element('p', { class: 'muted' }, 'For text-only chats, open a memory and choose More actions → Copy for chat.'));
    if (options === true) return dialog({ title: 'Other setup options', controls: [alternatives], dismiss: false });
    dialog({ title: 'Connect an agent', controls: [...instructions(),
      element('details', { class: 'setup-details' }, element('summary', {}, 'Other setup options'), alternatives)], dismiss: false });
  }

  const prompt = () => promptControl(agentPrompt(location.origin));
  function instructions() {
    return [
      element('p', {}, 'Paste this prompt into Codex, Claude Code or your AI assistant.'),
      prompt(),
      element('p', { class: 'muted' }, 'Open the link your agent gives you. Match the code and approve the profile and access. Your agent will verify the connection.'),
      ...(typeof (document.modelContext ?? navigator.modelContext)?.registerTool === 'function'
        ? [element('a', { href: '/chatgpt', class: 'onboarding-link' }, 'Share in this tab')] : []),
    ];
  }

  function start() {
    const options = element('a', { href: '/app', class: 'onboarding-link' }, 'Other setup options');
    options.addEventListener('click', () => sessionStorage.setItem('memrize-connect', 'options'));
    document.title = 'Connect an agent · memrize.ai';
    $('#connect-content').replaceChildren(...instructions(), options);
    $('#connect-page').hidden = false;
  }

  function approved(title, description, ...controls) {
    $('#connect-title').textContent = title;
    $('#connect-content').replaceChildren(element('p', {}, description), ...controls);
  }

  function connectionApproved(connection, title, description) {
    if (app.page === 'approval') return approved(title, description);
    dialog({ title, description, extra: [button('Test memory', () => startMemoryTest(connection))] });
  }

  const grantsPath = () => app.remote ? '/remote-connections' : '/connections';
  const permissions = { read: 'Look up memories', write: 'Look up and save memories', edit: 'Look up, save and edit memories' };
  const profileOptions = () => app.profiles.map(({ id, name }) => [id, name]);
  const modelConsent = autoSave => app.capture && autoSave ? { modelAutoSave: true } : {};

  function testButton(label, connection) {
    return button('Test memory', () => startMemoryTest(connection), 'secondary',
      { 'aria-label': 'Test memory with ' + label, 'aria-haspopup': 'dialog' });
  }

  function accessRow(label, info, connection) {
    const details = element('div', { class: 'connection-details' },
      element('strong', {}, label), element('div', { class: 'connection-info' }, info));
    const actions = element('div', { class: 'connection-actions' });
    if (connection) actions.append(testButton(label, connection));
    return { row: element('article', { class: 'connection-row' }, details, actions), details, actions };
  }

  function grantRow(connection) {
    const { id, label, profileId, expiresAt, permission = 'read' } = connection;
    const profileName = app.profiles.find(profile => profile.id === profileId)?.name ?? connection.profileName ?? 'Profile';
    const paused = !app.profiles.some(profile => profile.id === profileId) && expiresAt > Date.now();
    const lifetime = connectionLifetime(connection);
    const active = !paused && (lifetime === 'current' || lifetime === 'expiring');
    const renewable = connection.authentication === 'client_credentials';
    const info = [permissions[permission]];
    if (!label.endsWith(' · ' + profileName)) info.unshift(profileName);
    const health = connection.health;
    const captureLabel = syncLabels[health?.state];
    if (active && connection.managedCapture && health?.lastCheckAt) info.push('Last sync check ' + dateLong.format(health.lastCheckAt));
    else if (active && !connection.managedCapture && permission !== 'read') info.push(connectionStatus(connection));
    const { row, details, actions } = accessRow(label, info.join(' · '));
    row.id = 'connection-' + id;
    const used = connection.lastSearchAt || connection.lastLookupAt;
    const labelStatus = !active ? paused ? 'Profile archived' : 'Expired' :
      connection.managedCapture ? captureLabel ?? 'Sync unknown' : used ? 'Connected' : 'Awaiting first lookup';
    details.firstChild.append(element('span', { class: 'connection-status',
      'data-active': !!(active && (connection.managedCapture ? health?.state === 'active' : used)) }, labelStatus));

    if (!paused && connection.managedCapture && ['expiring', 'expired'].includes(lifetime)) {
      if (active) details.append(element('p', { class: 'muted' }, 'Sync expires ' + dateLong.format(expiresAt)));
      actions.append(button('Reconnect', () => create('reconnect'), 'secondary', { 'aria-haspopup': 'dialog' }));
    }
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

    if (active) controls.append(button('Open profile', () => changeProfile(profileId), 'secondary',
      { 'aria-label': 'Open profile ' + profileName + ' for ' + label }));
    if (active) controls.append(testButton(label, connection));
    if (active && connection.client === 'kiro') {
      panel.append(element('p', { class: 'muted' }, 'This five-minute check saves no memory.'));
      if (crewAvailable(app)) controls.append(button('Setup guide', () => crew.link(connection)));
    } else if (active && app.files) controls.append(button('File access', () => files.settings(profileId, id)));
    if (active && connection.managedCapture) {
      controls.prepend(button('Automatic memory', () => manageCapture(profileId, id), 'secondary', { 'aria-haspopup': 'dialog' }));
    } else if (active && permission !== 'read') {
      const blocked = connection.processing === 'off' || connection.processing === 'unknown';
      if (blocked) controls.append(button('Automatic memory settings', () => openProfileSettings(profileId)));
      const toggle = button(connection.autoSave ? 'Disable for this agent' : 'Enable for this agent', async () => {
        toggle.disabled = true;
        try {
          await api(grantsPath() + '/' + id, 'PATCH', { autoSave: !connection.autoSave });
          await refresh();
          notice('Automatic memory permission updated for ' + label + '.');
        } catch (error) { notice(error.message, true); }
        finally { toggle.disabled = false; }
      }, 'secondary', { 'data-setting': 'auto-save' });
      if (!blocked || connection.autoSave) controls.append(toggle);
    }
    if (active && app.remote && connection.canEnableRenewal) controls.append(button('Enable renewal', () => enableRenewal(connection, profileName)));
    if (active && app.remote && !renewable && !connection.project && connection.client !== 'agent') {
      controls.append(button('Set up', () => reopenSetup(connection)));
    }
    controls.append(button('Revoke', () => revokeConnection(connection, profileName), 'secondary delete-button',
      { 'aria-label': 'Revoke ' + label }));
    return row;
  }

  function openProfileSettings(profileId, settings = true) {
    if (app.page !== 'memories' || app.profileId !== profileId) changeProfile(profileId);
    organize(undefined, settings);
  }

  async function manageCapture(profileId, id) {
    const path = '/profiles/' + profileId;
    const endpoint = path + '/capture/' + id;
    const current = activeDialog;
    const page = app.page;
    const relevant = () => current === activeDialog && page === app.page && (page !== 'memories' || app.profileId === profileId);
    try {
      const [data, activity] = await Promise.all([api(endpoint), api(path + '/organizer')]);
      const name = app.profiles.find(p => p.id === profileId)?.name;
      if (!name || !relevant()) return;
      captureDialog({ data, activity, name, refresh: () => manageCapture(profileId, id),
        organize: () => openProfileSettings(profileId, false), settings: () => openProfileSettings(profileId),
        async update(values) {
          const source = activeDialog;
          await api(endpoint, 'PATCH', { ...values, revision: data.revision });
          if (app.page === 'connections') await refresh();
          else if (app.profileId === profileId) await refreshAccess();
          if (source === activeDialog && $('#dialog').open) await manageCapture(profileId, id);
        } });
    } catch (error) {
      if (!relevant()) return;
      if (!$('#dialog').open) return notice(error.message, true);
      $('#dialog-error').textContent = error.message;
      $('#dialog-error').hidden = false;
    }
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
        list.replaceChildren(accessRow('Local MCP', profile ? [profile.name, permissions.read, last].join(' · ') : 'Access off', connection).row,
          element('p', { class: 'muted' }, 'After sharing, sign in through the memrize.ai MCP helper in your terminal.'));
        return;
      }
      const [grants, { profiles }] = await Promise.all([api(grantsPath()), api('/profiles')]);
      if (!current()) return;
      app.profiles = profiles;
      const rows = profiles.filter(p => p.chatgptSharedAt).map(p => accessRow('ChatGPT',
        p.name + ' · Last shared ' + dateLong.format(p.chatgptSharedAt), { id: 'chatgpt', label: 'ChatGPT', profileId: p.id }).row);
      for (const grant of grants.connections) if (!grant.revokedAt) rows.push(grantRow(grant));
      if (!rows.length) rows.push(empty('No agent connections yet', 'Choose Connect an agent to share a profile.'));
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

  const agents = [['codex', 'Codex'], ['claude', 'Claude Code'], ['token', 'Other MCP client']];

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
    const profile = app.profiles.find(p => p.id === connection.profileId);
    const scope = [profile?.name ?? 'Profile unavailable', permissions[connection.permission],
      ...(connection.permission !== 'read' ? [connectionStatus(connection)] : [])];
    const filename = 'memrize-' + connection.id + '.json';
    const next = button('Connect another profile', () => connectionForm('service', connection.profileId));
    next.disabled = true;
    const save = button('Save private connection file', () => {
      downloadJSON(filename, { ...setup, credential: key });
      next.disabled = false;
    }, 'primary');
    dialog({ title: 'Connect your service',
      description: 'Import this file into your service’s secure settings. It contains a private credential and is available only here. Keep it out of chats and source control.',
      extra: app.profiles.some(p => p.id !== connection.profileId) ? [next] : [],
      controls: [element('strong', {}, connection.label), element('p', {}, scope.join(' · ')),
        element('p', { class: 'muted' }, 'Connection ending in ' + connection.id.slice(-8) + '. Check the same ending on your downloaded file.'),
        save,
        ...(profile ? [element('details', { class: 'setup-details' }, element('summary', {}, 'Profile ID for setup'),
          element('div', {}, copyField('Profile ID', profile.id)))] : []),
        element('p', { class: 'muted' },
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
    const pairing = crewRequest(fragment);
    if (pairing) {
      history.replaceState(null, '', location.pathname);
      return crew.approve(pairing, () => approved('Kiro Crew approved', 'Return to Memrize in Crew to finish linking this member.'));
    }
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
        description: 'Match this code in your agent. This adds ' + agent + ' across chats on this computer.',
        controls: [element('strong', { class: 'pairing-code' }, code),
          element('p', {}, [location.host, $('#account-email').textContent, profile, permissions[connection.permission],
            connectionStatus(connection), 'Expires ' + dateLong.format(connection.expiresAt)].join(' · '))],
        action: 'Approve connection', submit: async () => {
          await api(`/remote-connections/${id}/devices`, 'POST', { hash, deadline });
          connectionApproved(connection, 'Connection approved', 'Return to your agent to finish setup.');
        } });
    } catch (error) { notice(error.message, true); }
  }

  function approveAgent({ client, id, hash, deadline, profile, account, access, session, projects }, fragment) {
    const name = client === 'agent' ? 'your AI assistant' : agentClientNames[client];
    if (deadline <= Date.now()) return notice('The setup link expired. Run setup again in your agent.', true);
    const email = $('#account-email').textContent;
    async function switchAccount() {
      await api('/auth/logout', 'POST', {});
      location.replace('/connect' + fragment);
    }
    const switchButton = button('Switch account', async () => {
      const approve = $('#dialog-submit');
      if (approve.disabled) return;
      switchButton.disabled = approve.disabled = true;
      try { await switchAccount(); }
      catch (error) {
        $('#dialog-error').textContent = error.message;
        $('#dialog-error').hidden = false;
        switchButton.disabled = approve.disabled = false;
      }
    }, 'text-button');
    if (account && account.toLowerCase() !== email.toLowerCase()) {
      return dialog({ title: 'Choose the matching account', description: 'This request is for ' + account +
        '. You are signed in as ' + email + '.', action: 'Use another account', submit: switchAccount });
    }
    const matchesProfile = p => p.name.toLowerCase() === profile?.toLowerCase();
    const existing = app.profiles.find(matchesProfile);
    const profiles = profile ? [existing ? [existing.id, existing.name] : ['create', 'Create profile “' + profile + '”']]
      : profileOptions();
    const scope = session ? 'This chat only · 1 hour' : name + ' chats on this computer · 30 days';
    const destination = select('profileId', profiles, profile ? profiles[0][0] : app.profileId);
    const automatic = projects && app.capture ? profileField(destination, enabled => {
      const permissions = permissionInputs('Memory permissions', 'permission', 'autoSave', { initial: 'read', automatic: enabled });
      return captureApproval(projects, app.captureModel, permissions, enabled);
    }) : null;
    const identity = element('span', { class: 'account-choice' }, location.host + ' · ' + email,
      ...(account ? [] : [switchButton]));
    dialog({ title: 'Connect ' + name + '?', description: identity,
      controls: [element('div', { class: 'approval-code' }, 'Match your agent’s code',
        element('strong', { class: 'pairing-code' }, hash.slice(0, 8).toUpperCase())),
        element('strong', {}, scope),
        field('Shared profile', destination),
        ...(automatic ? [automatic.panel] : [permissionField('Access', 'permission', 'autoSave', { access, destination }),
          element('p', { class: 'muted' }, 'Includes every memory in this profile. File and conversation access and Inbox sync are off.')])],
      action: 'Approve connection', submit: async values => {
        const capture = automatic?.current().value();
        let profileId = values.profileId;
        if (profileId === 'create') {
          const current = (await api('/profiles')).profiles.find(matchesProfile);
          profileId = current?.id ?? (await api('/profiles', 'POST', { name: profile })).profile.id;
        }
        await api('/agent-setup/approve', 'POST', { client, id, hash, deadline, account, requestedProfile: profile, session,
          profileId, permission: capture ? 'edit' : values.permission, autoSave: !!capture || !!values.autoSave, capture,
          ...modelConsent(!capture && values.autoSave) });
        const status = element('div', { class: 'setup-content', role: 'status' }, 'Verifying the connection…');
        const description = 'You can close this page. Your agent will finish setup and verify access. If it paused, say “Continue setup”.';
        const controls = [element('strong', {}, scope), status];
        if (capture) controls.push(element('p', { class: 'muted' },
          'Automatic memory starts when the helper connects.'));
        if (app.page === 'approval') {
          sessionStorage.setItem('memrize-profile-' + app.userId, profileId);
          approved('Access approved', description, ...controls);
        } else {
          openConnections();
          dialog({ title: 'Access approved', description, controls });
        }
        // Only a read through this grant verifies the lookup. Another agent may share the profile.
        let timer;
        if (app.page !== 'approval') activeDialog.cleanup = () => clearTimeout(timer);
        async function check(attempt = 0) {
          try {
            const { connections } = await api('/profiles/' + profileId + '/agent-access');
            if (!status.isConnected) return;
            const grant = connections.find(c => c.id === id);
            if (grant?.lastSearchAt) {
              const shared = grant.profileName ?? app.profiles.find(p => p.id === profileId)?.name ?? profile;
              status.replaceChildren(element('p', {}, 'Lookup verified in ', element('strong', {}, shared)),
                element('p', {}, [permissions[grant.permission], connectionStatus(grant),
                  'Expires ' + dateLong.format(grant.expiresAt)].join(' · ')));
              if (app.page === 'approval') $('#connect-title').textContent = 'Connected to ' + shared;
              else $('#dialog-description').textContent = 'Return to ' + name + ' for the setup result.';
              if (capture) {
                const data = await api('/profiles/' + profileId + '/capture/' + id);
                status.append(element('p', {}, [syncStatus(data), data.files ? 'Files and conversations on' : 'Files and conversations off'].join(' · ')));
                if (!data.report && attempt < 14 && status.isConnected) timer = setTimeout(() => check(attempt + 1), 2000);
                return;
              }
              return;
            }
          } catch { /* The agent also reports the result. */ }
          if (attempt >= 14) status.textContent = 'Lookup unconfirmed. Check setup in your agent.';
          else if (status.isConnected) timer = setTimeout(() => check(attempt + 1), 2000);
        }
        void check();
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

  // Older hosted workspaces without approval receipts still pair an existing dashboard grant.
  async function connectionForm(method, previousProfile) {
    // Load only for a new writable grant, keeping routine dashboard visits
    // independent of capture settings.
    let defaults = app.profiles;
    if (app.capture && !['project', 'chatgpt'].includes(method)) {
      const current = activeDialog;
      try {
        const data = await api('/profiles?capture=1');
        if (current !== activeDialog || $('#workspace').hidden) return;
        defaults = data.profiles;
      } catch (error) {
        if (current === activeDialog) {
          if (current) dialog({ title: 'Connect an agent', description: error.message });
          else notice(error.message, true);
        }
        return;
      }
    }
    const types = [['project', 'Coding project · Codex or Claude Code'], ['chatgpt', 'ChatGPT desktop'],
      ...(app.directSetup ? agents.slice(2) : agents)];
    if (app.remote) types.push(['service', 'Background service · automatic renewal']);
    const picker = select('client', types, method);
    const profile = select('profileId', previousProfile
      ? [['', 'Choose another profile'], ...profileOptions().filter(([id]) => id !== previousProfile)]
      : profileOptions(), previousProfile ? '' : app.profileId);
    const profileField = field('Profile', profile);
    const label = input('label', '', { maxlength: '60', placeholder: 'e.g. Work laptop' });
    label.required = false;
    const name = element('details', { class: 'setup-details' }, element('summary', {}, 'Name this connection'),
      element('div', {}, field('Connection name (optional)', label)));
    const permission = permissionField('Permission', 'permission', 'autoSave', { destination: profile, defaults });
    // Each service destination starts read-only, including when reconnecting.
    let service;
    function serviceAccess() {
      service ??= permissionField('Permission', 'permission', 'autoSave', { initial: 'read', destination: profile, defaults });
      return service;
    }
    const hint = element('p', { class: 'muted', 'aria-live': 'polite' });
    const instructions = element('div', { class: 'setup-content' });
    const fields = [method ? picker : field('Agent', picker), profileField, hint, instructions];
    picker.hidden = Boolean(method);
    const byPrompt = () => picker.value === 'project' || picker.value === 'chatgpt';
    dialog({ title: method ? types.find(([key]) => key === method)[1] : 'Connect an agent', controls: fields, action: 'Create connection',
      submit: values => { if (!byPrompt()) return createConnection(values); } });
    const submit = $('#dialog-submit');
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
        instructions.replaceChildren(...controls);
      } else {
        instructions.replaceChildren(picker.value === 'service' ? serviceAccess() : permission, name);
      }
      submit.hidden = byPrompt();
      $('#dialog-cancel').textContent = byPrompt() ? 'Done' : 'Cancel';
    }
    picker.addEventListener('change', update);
    profile.addEventListener('change', () => {
      if (picker.value === 'service') label.value = '';
      if (picker.value === 'project' || picker.value === 'service') update();
    });
    update();
  }


  function approveProject({ owner, profileId, project, deadline, agents: detected }) {
    if (owner !== app.userId || deadline <= Date.now()) return notice('Run setup again from the signed-in workspace.', true);
    const destination = select('profileId', profileOptions(), profileId);
    const choices = detected.map(({ client, hash }) => permissionField(
      agentClientNames[client] + ' · ' + hash.slice(0, 8).toUpperCase(), client, client + '-auto', { allowDisconnect: true, destination }));
    const details = ['Each connected agent can read all notes in this profile for 30 days. Turn off Automatic memory to skip saving facts and preferences.'];
    if (app.capture) details.push(modelDisclosure(app.captureModel));
    if (detected.some(agent => agent.client === 'claude')) details.push('Connecting Claude Code turns off its optional usage metrics and error reporting for this checkout.');
    dialog({ title: 'Link ' + project, description: 'Match the codes shown during setup, then choose what each agent can do.',
      controls: [field('Shared profile', destination), ...choices,
        element('p', { class: 'muted' }, details.join(' '))],
      action: 'Approve project', submit: async values => {
        const agents = detected.filter(a => values[a.client] !== 'off').map(({ id, hash, client }) => ({ id, hash, client, permission: values[client], autoSave: !!values[client + '-auto'] }));
        if (!agents.length) throw new Error('Choose at least one agent to connect.');
        await api('/project-approval', 'POST', { owner, profileId: values.profileId, project, deadline, agents,
          ...modelConsent(agents.some(a => a.autoSave)) });
        if (app.page !== 'approval') openConnections();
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

  function profileField(picker, create, defaults = app.profiles) {
    const panel = element('div', { class: 'profile-draft' });
    const current = bindProfileDraft(defaults, picker, create, draft => panel.replaceChildren(draft.panel));
    return { panel, current };
  }

  function permissionField(label, name, captureName, { destination, defaults, ...options }) {
    return profileField(destination, automatic => ({
      panel: permissionInputs(label, name, captureName, { ...options, automatic }),
    }), defaults).panel;
  }

  function permissionInputs(label, name, captureName, { access, initial, allowDisconnect = false, automatic = true }) {
    const levels = Object.entries(permissions);
    const choices = access ? levels.slice(0, levels.findIndex(([value]) => value === access) + 1) : levels;
    if (allowDisconnect) choices.push(['off', 'Leave disconnected']);
    const permission = select(name, choices, initial ?? access ?? 'write');
    const capture = element('input', { name: captureName, type: 'checkbox' });
    const choice = element('label', { class: 'capture-choice' }, capture, 'Automatic memory for facts and preferences');
    const disclosure = app.capture && !allowDisconnect && element('p', { class: 'muted' }, modelDisclosure(app.captureModel));
    let preferred = automatic;
    capture.addEventListener('change', () => { preferred = capture.checked; updateCapture(); });
    function updateCapture() {
      capture.disabled = !['write', 'edit'].includes(permission.value);
      choice.hidden = capture.disabled;
      capture.checked = preferred && !capture.disabled;
      if (disclosure) disclosure.hidden = !capture.checked;
    }
    permission.addEventListener('change', updateCapture);
    updateCapture();
    return element('div', {}, field(label, permission), choice, ...(disclosure ? [disclosure] : []));
  }

  async function createConnection({ client, profileId, permission, label, autoSave }) {
    const data = { label: label?.trim() || (client === 'service' ? 'Background service' : agents.find(([id]) => id === client)[1]),
      permission, autoSave: !!autoSave, ...modelConsent(autoSave) };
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

  return { clear, refresh, checkPairing, start, prompt, create, manageCapture };
}
