const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const roleOptions = [['viewer', 'Viewer'], ['editor', 'Editor']];
const aliasHelp = 'Members see your display name in activity. The owner also sees your account email.';
const actions = {
  'team.created': 'created the team', 'member.joined': 'joined', 'member.left': 'left',
  'member.role': 'changed access for', 'member.removed': 'removed', 'invite.created': 'created an invitation',
  'invite.revoked': 'canceled an invitation', 'note.created': 'added a note', 'note.edited': 'edited a note',
  'note.deleted': 'deleted a note', 'file.shared': 'shared a file', 'file.deleted': 'removed a file',
};
const privateActions = {
  'memory.created': 'created a memory', 'memory.saved': 'saved a memory', 'memory.edited': 'edited a memory',
  'memory.deleted': 'deleted a memory', 'memory.relationship': 'updated a memory relationship',
  'file.saved': 'saved a file', 'file.linked': 'updated file links', 'file.deleted': 'deleted a file', 'file.indexed': 'indexed a file',
  'file.synced': 'synced a file', 'review.archive': 'archived a memory', 'review.related_to': 'linked related memories',
  'review.contradicts': 'marked conflicting memories', 'review.supersedes': 'marked a superseded memory',
  'conversation.saved': 'saved a conversation', 'conversation.deleted': 'deleted a conversation',
};

export function teamWorkspace({ panel, api, element: el, button, dialog, field, input, select, copyField,
  currentProfile, notice, downloadFile, filesEnabled }) {
  const hint = text => el('p', { class: 'muted' }, text);
  const bar = (...children) => el('div', { class: 'team-bar' }, ...children);
  const row = (...children) => el('div', { class: 'team-row' }, ...children);
  const label = (title, description) => el('div', { class: 'team-label' }, el('strong', {}, title), hint(description));
  const errorMessage = error => el('p', { role: 'alert' }, error.message);
  const action = (text, click) => button(text, click, 'text-button');
  const path = () => '/teams/' + team.id;
  const owner = () => team.role === 'owner';
  const canEdit = () => team.role !== 'viewer';
  const alias = () => field('Your display name', input('alias', '', { maxlength: 40, autocomplete: 'off' }));
  const role = value => field('Access', select('role', roleOptions, value));
  let generation = 0, team, teams = [], view = 'Notes';

  function clear() {
    generation++;
    team = null;
    teams = [];
    view = 'Notes';
    panel.replaceChildren();
  }

  async function show(id) {
    const ticket = ++generation;
    panel.replaceChildren(hint('Loading teams…'));
    try {
      const index = await api('/teams');
      if (ticket !== generation) return;
      const selected = id ?? index.teams[0]?.id;
      const result = selected && await api('/teams/' + selected);
      if (ticket !== generation) return;
      teams = index.teams;
      team = result?.team;
      render();
    } catch (error) {
      if (ticket === generation) panel.replaceChildren(errorMessage(error), button('Refresh teams', () => show()));
    }
  }

  async function change(method, route, data) {
    const ticket = generation;
    const result = await api(route, method, data);
    if (ticket !== generation) return;
    generation++;
    if (!result.team) {
      view = 'Notes';
      await show();
      return;
    }
    team = result.team;
    if (!teams.some(item => item.id === team.id)) {
      teams.unshift({ id: team.id, name: team.name });
      view = 'Notes';
    }
    render();
    if (result.code) {
      dialog({ title: 'Share this invitation privately', description: 'Only the invited email can use this code. It expires in 48 hours and appears here once.',
        controls: [copyField('Invitation code', result.code)] });
    }
  }

  function confirm(title, description, text, route) {
    dialog({ title, description, danger: true, action: text, submit: () => change('DELETE', route) });
  }

  function createTeam() {
    dialog({ title: 'Create a team', description: 'Start with an empty workspace. ' + aliasHelp,
      controls: [field('Team name', input('name', '', { maxlength: 40 })), alias()],
      action: 'Create team', submit: data => change('POST', '/teams', data) });
  }

  function joinTeam() {
    dialog({ title: 'Join a team', description: 'Use the code sent to your account email by the team owner. ' + aliasHelp,
      controls: [field('Invitation code', input('code', '', { autocomplete: 'off', spellcheck: 'false' })), alias()],
      action: 'Join team', submit: data => change('POST', '/teams/join', data) });
  }

  function invite() {
    const route = path() + '/invites';
    dialog({ title: 'Invite to ' + team.name, description: 'Viewers can read notes and download files. Editors can also add, change and remove shared content. A new code replaces the previous invitation for this email.',
      controls: [field('Account email', input('email', '', { type: 'email', maxlength: 254 })), role('viewer')],
      action: 'Create invitation', submit: data => change('POST', route, data) });
  }

  function members() {
    const rows = team.members.map(member => {
      const mine = member.id === team.memberId;
      const controls = bar();
      const route = path() + '/members/' + member.id;
      if (owner() && !mine) {
        controls.append(action('Change access', () => dialog({ title: 'Access for ' + member.alias, controls: [role(member.role)],
          submit: data => change('PATCH', route, data) })),
        action('Remove', () => confirm('Remove ' + member.alias + '?', 'They will lose access to the team. Shared copies will remain.', 'Remove', route)));
      } else if (mine && !owner()) {
        controls.append(action('Leave team', () => confirm('Leave ' + team.name + '?', 'Your shared content and activity will remain.', 'Leave team', route)));
      }
      return row(label(member.alias + (mine ? ' (you)' : ''), [member.role, member.email].filter(Boolean).join(' · ')), controls);
    });
    if (owner()) {
      rows.unshift(bar(button('Invite member', invite, 'primary'), hint('Invitations are single-use and valid for 48 hours.')));
      for (const item of team.invites) {
        rows.push(row(label(item.email, 'Pending · ' + item.role + ' · expires ' + date.format(item.expiresAt)),
          action('Cancel invitation', () => confirm('Cancel invitation?', 'The code for ' + item.email + ' will stop working.',
            'Cancel invitation', path() + '/invites/' + item.id))));
      }
      rows.push(bar(action('Delete team', () => {
        const { name } = team, route = path();
        dialog({ title: 'Delete ' + name + '?', description: 'All members will lose access. This permanently deletes shared notes, files and team activity.',
          controls: [field('Enter the team name to confirm', input('name', '', { autocomplete: 'off' }))],
          danger: true, action: 'Delete team', submit: data => {
            if (data.name !== name) throw new Error('Enter the exact team name.');
            return change('DELETE', route);
          } });
      })));
    }
    return rows;
  }

  function editNote(entry, copy) {
    const text = el('textarea', { name: 'body', required: '', maxlength: 4000, rows: 7 });
    text.value = entry?.body ?? copy?.body ?? '';
    const route = path() + '/notes' + (entry ? '/' + entry.id : '');
    dialog({ title: entry ? 'Edit shared note' : copy ? 'Review memory copy' : 'New shared note',
      description: 'Everyone in ' + team.name + ' can read this text. Editors can change or remove it.' +
        (copy ? ' Only the title, type and text below will be copied. Later changes stay separate.' : ''),
      controls: [field('Type', select('kind', [['Note', 'Note'], ['Decision', 'Decision']], entry?.kind)),
        field('Title', input('title', entry?.title ?? copy?.title ?? '', { maxlength: 120 })), field('Text', text)],
      action: entry ? 'Save changes' : 'Share note', submit: data => change(entry ? 'PATCH' : 'POST', route,
        entry ? { ...data, version: entry.version } : data) });
  }

  function copyMemory() {
    const profile = currentProfile(), ticket = generation;
    const search = input('search', '', { type: 'search', maxlength: 200, autocomplete: 'off' });
    const list = el('div', { class: 'team-picker', 'aria-live': 'polite' });
    dialog({ title: 'Copy from ' + profile.name, description: 'Select a memory to review its text before sharing.',
      controls: [field('Search your memories', search), list] });
    let serial = 0, timer;
    const base = '/profiles/' + profile.id + '/memories';
    const active = key => list.isConnected && ticket === generation && key === serial;
    async function load(offset) {
      const key = ++serial;
      const query = search.value.trim();
      const params = new URLSearchParams({ offset, limit: 15, ...(query && { q: query }) });
      list.replaceChildren(hint('Looking up memories…'));
      try {
        const { items, nextOffset } = await api(base + '?' + params);
        if (!active(key)) return;
        list.replaceChildren(...items.map(item => el('button', { type: 'button', click: async () => {
          try {
            const { memory } = await api(base + '/' + item.id);
            if (active(key)) editNote(null, memory);
          } catch (error) { if (active(key)) list.replaceChildren(errorMessage(error)); }
        } }, item.title, el('span', { class: 'muted' }, item.preview))));
        if (!items.length) list.append(hint('No matching memories.'));
        const navigation = bar();
        if (offset) navigation.append(action('Previous', () => load(offset - 15)));
        if (nextOffset != null) navigation.append(action('Next', () => load(nextOffset)));
        list.append(navigation);
        list.scrollTop = 0;
      } catch (error) { if (active(key)) list.replaceChildren(errorMessage(error)); }
    }
    search.addEventListener('input', () => {
      serial++;
      clearTimeout(timer);
      timer = setTimeout(() => { if (list.isConnected) void load(0); }, 240);
    });
    void load(0);
  }

  function notes() {
    const rows = [];
    if (canEdit()) rows.push(bar(button('New note', () => editNote(), 'primary'), button('Copy memory', copyMemory)));
    if (!team.notes.length) rows.push(hint('No shared notes or decisions yet.'));
    for (const item of team.notes) {
      const line = bar(hint(item.kind + ' · ' + item.editor + ' · ' + date.format(item.updatedAt)));
      if (canEdit()) line.append(action('Edit', () => editNote(item)), action('Delete', () =>
        confirm('Delete “' + item.title + '”?', 'This removes the shared note for everyone.', 'Delete note',
          path() + '/notes/' + item.id + '/' + item.version)));
      rows.push(el('article', { class: 'team-note' }, line, el('h3', {}, item.title), el('p', {}, item.body)));
    }
    return rows;
  }

  async function shareFile() {
    const profile = currentProfile(), ticket = generation, route = path() + '/files';
    try {
      const result = await api('/profiles/' + profile.id + '/files');
      if (ticket !== generation) return;
      const options = result.files.filter(file => file.size <= 192 * 1024);
      if (!options.length) return notice('Choose a profile containing a file up to 192 KiB.', true);
      dialog({ title: 'Share a file with ' + team.name,
        description: 'Members can download this copy. It stays in the team if the original changes, expires or is deleted. Remove the shared copy separately.',
        controls: [field('File from ' + profile.name, select('fileId', options.map(file =>
          [file.id, file.name + ' · v' + file.version + ' · ' + date.format(file.updatedAt)])))],
        action: 'Share a copy', submit: ({ fileId }) => change('POST', route,
          { profileId: profile.id, fileId, version: options.find(file => file.id === fileId).version }) });
    } catch (error) { if (ticket === generation) notice(error.message, true); }
  }

  async function download(file) {
    const ticket = generation;
    try {
      const { data } = await api(path() + '/files/' + file.id);
      if (ticket === generation) downloadFile(file.name, Uint8Array.from(atob(data), c => c.charCodeAt(0)), 'application/octet-stream');
    } catch (error) { if (ticket === generation) notice(error.message, true); }
  }

  function files() {
    const rows = [hint('Only open downloads from people you trust. Each team can hold 12 copies of up to 192 KiB each.')];
    if (canEdit() && filesEnabled()) rows.unshift(bar(button('Share a file', shareFile, 'primary')));
    if (!team.files.length) rows.push(hint('No shared files yet.'));
    for (const item of team.files) {
      const controls = bar(button('Download', () => download(item)));
      if (canEdit()) controls.append(action('Remove', () => confirm('Remove “' + item.name + '”?',
        'The original will stay in its profile.', 'Remove copy', path() + '/files/' + item.id)));
      rows.push(row(label(item.name, ['v' + item.version, Math.ceil(item.size / 1024) + ' KiB', item.sharedBy, date.format(item.sharedAt)].join(' · ')), controls));
    }
    return rows;
  }

  function activity(events, shared) {
    const list = el('ol', { class: 'team-log' });
    for (const event of events) {
      const item = shared && [...team.notes, ...team.files].find(entry => entry.id === event.resourceId);
      const who = shared ? event.actor : event.connectionId ? 'Agent ' + event.connectionId.slice(0, 8) : 'Workspace';
      const action = (shared ? actions : privateActions)[event.action] ?? event.action.replace(/[._-]/gu, ' ');
      const detail = item ? '“' + (item.title ?? item.name) + '”' : event.subject ?? (!shared && event.resourceId?.slice(0, 8));
      const description = item?.kind === 'Decision' ? action.replace('a note', 'a decision') : action;
      const summary = [who, description, detail].filter(Boolean).join(' ') + (event.role ? ' · ' + event.role : '');
      list.append(el('li', {}, el('span', {}, summary), el('time', { datetime: new Date(event.at).toISOString() }, date.format(event.at))));
    }
    return events.length ? list : hint('No activity recorded yet.');
  }

  function privateLog() {
    const profile = currentProfile();
    const details = el('details', { class: 'team-private' }, el('summary', {}, 'Private activity · ' + profile.name));
    const log = el('div');
    details.append(hint('Only you can see recent workspace and agent actions for this profile.'), log);
    details.addEventListener('toggle', async () => {
      if (!details.open) return;
      log.replaceChildren(hint('Loading activity…'));
      try {
        const result = await api('/teams/activity/' + profile.id);
        if (details.isConnected) log.replaceChildren(activity(result.events, false));
      } catch (error) { if (details.isConnected) log.replaceChildren(errorMessage(error)); }
    });
    return details;
  }

  function render() {
    const header = bar();
    if (team) {
      const picker = select('team', teams.map(item => [item.id, item.name]), team.id);
      picker.setAttribute('aria-label', 'Team workspace');
      picker.addEventListener('change', () => { view = 'Notes'; void show(picker.value); });
      header.append(picker);
    }
    header.append(button('Create team', createTeam, team ? 'secondary' : 'primary'), button('Join with code', joinTeam),
      action('Refresh', () => show(team?.id)));
    panel.replaceChildren(header);
    if (team) {
      const views = { Notes: notes, Files: files, Members: members, Activity: () => [hint('Latest 100 team changes.'), activity(team.events, true)] };
      const content = el('div', { class: 'team-content' });
      const tabs = el('div', { class: 'team-tabs', role: 'group', 'aria-label': 'Team views' });
      const switchTo = key => {
        view = key;
        for (const item of tabs.children) item.setAttribute('aria-pressed', String(item.textContent === view));
        content.replaceChildren(...views[key]());
      };
      for (const key of Object.keys(views)) tabs.append(action(key, () => switchTo(key)));
      switchTo(view);
      panel.append(bar(tabs, hint('Your role · ' + team.role)), content);
    } else panel.append(el('div', { class: 'team-empty' }, el('h2', {}, 'A separate space for shared work'),
      hint('Create a team or join one with an invitation. Choose which notes, decisions and files to share. Your profiles stay private.')));
    if (currentProfile()) panel.append(privateLog());
  }

  return { show, clear };
}
