import { historyDialog } from './history-ui.js';
import { teamWorkspace } from './teams.js';
import { backupDialog } from './backup.js';
import { discovery } from './discovery.js';
import { sourceDialog } from './sources.js';
import { skillRows, skillFromText, skillFromFolder, encodeSkillText, decodeSkillFile } from './skill-bundle.js';
import { sameCaption, splitSources, titleFromBody } from './memory-text.js';
import { statuses, memoryGraph, profileExport, planImport, importRelationships } from './memory-graph.js';
import { memoryMap } from './memory-map.js';
import { fileWorkspace, fileNodes } from './files.js';
import { agentClientNames, agentRequest, chatgptPrompt, projectSetup, projectRequest, hostedSetup, pairingRequest, privateFilePrompt, promptControl, recallTestPrompt, serverName } from './setup.js';

const $ = selector => document.querySelector(selector);
const kinds = ['Note', 'Preference', 'Fact', 'Workflow'];
const app = { profiles: [], profileId: null, page: 'memories', view: 'graph', items: [], skillPins: [], visibleCount: 16, nextOffset: null, hosted: false, desktop: false, remote: false };
const files = fileWorkspace({ panel: $('#files-panel'), api, element, button, dialog, field, select, input, copyField,
  currentProfile, notice, downloadFile, loadMemory, open: openFile });
const tools = { api, element, button, dialog, field, input, select, copyField, notice, currentProfile, downloadFile };
const teams = teamWorkspace({ ...tools, panel: $('#teams-page'), filesEnabled: () => app.files });
const discover = discovery({ ...tools, loadMemory, openFile, refreshList, dateLong: value => dateLong.format(value) });
const map = memoryMap($('#map'), row => {
  if (row.resource) return openFile(row.resource);
  if (row.kind === 'Skill') return void loadSkill(row.versions, row.selected);
  void loadMemory(row.id);
});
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
    location.assign('/login' + (pairingRequest(location.hash) ? location.hash : ''));
  }
  if (!response.ok) throw Object.assign(new Error(body?.error ?? 'Request failed.'), { status: response.status });
  return body;
}

function notice(message, error = false) {
  const output = $('#notice');
  clearTimeout(noticeTimer);
  delete output.dataset.saved;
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
  if (sessionStorage.getItem('memrize-open-chatgpt') && !location.hash && !sessionStorage.getItem('memeriz-pair')) {
    sessionStorage.removeItem('memrize-open-chatgpt');
    location.replace('/chatgpt');
    return;
  }
  const data = await api('/profiles');
  app.userId = user.id;
  app.view = sessionStorage.getItem('memrize-view-' + user.id) === 'list' ? 'list' : 'graph';
  app.profiles = data.profiles;
  const previousProfile = sessionStorage.getItem('memrize-profile-' + user.id);
  app.profileId = app.profiles.find(p => p.id === previousProfile)?.id ?? lastChatGPTProfile(app.profiles)?.id ?? app.profiles[0]?.id;
  app.page = data.agentSetupPending && (!app.hosted || app.remote) ? 'setup' : 'memories';
  const target = sessionStorage.getItem('memrize-open-memory');
  sessionStorage.removeItem('memrize-open-memory');
  const [targetProfile, targetMemory] = (target || '').split('.');
  if (targetMemory && app.profiles.some(p => p.id === targetProfile)) {
    app.profileId = targetProfile;
    app.page = 'memories';
  }
  $('#search').value = '';
  $('#kind-filter').replaceChildren(...options([['', 'All types'], ...profileKinds().map(kind => [kind, kind])]));
  $('#status-filter').replaceChildren(...options([['', 'All statuses'], ...statuses]));
  $('#account-email').textContent = user.email;
  $('#account-role').textContent = user.role === 'admin' ? 'Administrator' : 'Member';
  $('#avatar').textContent = user.email.slice(0, 2).toUpperCase();
  $('#invite-nav').hidden = user.role !== 'admin';
  $('#connections-nav').hidden = app.hosted && !app.desktop && !app.remote;
  $('#files-view').hidden = $('#workspace-search').hidden = $('#transfer-tools').hidden = !app.files;
  $('#auth').hidden = true;
  $('#workspace').hidden = false;
  notice('');
  showPage();
  if (app.page === 'setup') {
    renderFirstSetup();
    $('#page-title').focus();
  } else await refreshList();
  if (targetMemory && targetProfile === app.profileId) await loadMemory(targetMemory);
  else await checkPairing();
}

function lastChatGPTProfile(profiles) {
  return profiles.filter(p => p.chatgptSharedAt).sort((a, b) => b.chatgptSharedAt - a.chatgptSharedAt)[0];
}

function currentProfile() {
  return app.profiles.find(profile => profile.id === app.profileId);
}

function memoriesPath(profileId = app.profileId) {
  return `/profiles/${profileId}/memories`;
}

function profileKinds() {
  return app.skills ? [...kinds, 'Skill'] : kinds;
}

function renderNavigation() {
  $('#profiles').replaceChildren(...app.profiles.map(profile => {
    const item = element('button', { type: 'button', class: 'nav-item', click: () => changeProfile(profile.id) }, profile.name);
    if (app.page === 'memories' && profile.id === app.profileId) item.setAttribute('aria-current', 'page');
    return item;
  }));
  if (app.page === 'teams') $('#teams-nav').setAttribute('aria-current', 'page');
  else $('#teams-nav').removeAttribute('aria-current');
  if (app.page === 'connections') $('#connections-nav').setAttribute('aria-current', 'page');
  else $('#connections-nav').removeAttribute('aria-current');
}

function showPage() {
  const memories = app.page === 'memories';
  const setup = app.page === 'setup';
  $('#file-menu').open = false;
  $('#setup-page').hidden = !setup;
  const team = app.page === 'teams';
  $('#teams-page').hidden = !team;
  $('#page-action').hidden = setup || team;
  $('#page-title').textContent = team ? 'Teams' : setup ? 'Connect your agent' : memories ? currentProfile()?.name ?? 'Profiles' : 'Agent connections';
  document.title = $('#page-title').textContent + ' · memrize.ai';
  const helperOnly = app.desktop && !app.remote;
  $('#page-description').textContent = team ? 'Share selected work and review activity.' : setup ? 'Choose where to use your memories.' : memories ? 'Memories and skills shared with your agents.'
    : helperOnly ? 'Share one profile with Codex or Claude Code.' : 'Choose a profile for each connection.';
  $('#page-action-label').textContent = memories ? 'New memory' : helperOnly ? 'Manage access' : 'New connection';
  $('#memories-page').hidden = !memories;
  $('#connections-page').hidden = app.page !== 'connections';
  resetView();
  renderNavigation();
  if (memories) {
    void renderProfileAccess();
    void discover.check();
  }
}

function resetView() {
  listRequest++;
  detailRequest++;
  clearTimeout(searchTimer);
  app.items = [];
  app.skillPins = [];
  app.nextOffset = null;
  app.listKey = null;
  app.graphPages = 4;
  app.statusEnd = 0;
  app.fileGraph = null;
  files.clear();
  teams.clear();
  discover.clear();
  map.clear();
  $('#map').hidden = $('#map-hint').hidden = $('#memory-list').hidden = $('#more').hidden = true;
  $('#memory-list').replaceChildren();
  $('#json-data').textContent = '';
  const json = app.view === 'json';
  const library = app.view === 'files';
  if (app.page === 'memories') $('#page-action-label').textContent = library ? 'Upload file' : 'New memory';
  $('#files-panel').hidden = !library;
  $('#json-panel').hidden = $('.json-actions').hidden = !json;
  $('#copy-json').disabled = $('#download-json').disabled = true;
  $('.view-bar .toolbar').hidden = json || library;
  $('.list-meta').hidden = library;
  $('#clear-filters').hidden = true;
  $('#memories-page').classList.remove('empty-profile');
  // Keep pagination within reach even when the graph fills the screen.
  const more = $('#more');
  if (app.view === 'graph') $('.list-results').append(more);
  else $('#memories-page').append(more);
  more.className = app.view === 'graph' ? 'text-button' : 'button secondary load-more';
  for (const tab of document.querySelectorAll('.view-switch button')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.view === app.view));
  }
  $('#list-label').textContent = 'Loading…';
}

function changeView(view) {
  if (app.view === view) return;
  app.view = view;
  // Show full JSON only after an explicit choice, never on a new visit.
  if (view === 'graph' || view === 'list') sessionStorage.setItem('memrize-view-' + app.userId, view);
  notice('');
  resetView();
  void refreshList();
}

function openFile(resource) {
  if ($('#dialog').open) $('#dialog').close();
  app.view = 'files';
  notice('');
  resetView();
  void files.show(resource);
}

async function renderProfileAccess() {
  const profile = currentProfile();
  if (!profile || (app.hosted && !app.remote && !app.desktop)) return;
  const heading = $('#page-description');
  try {
    const { connections } = await api(`/profiles/${profile.id}/agent-access`);
    if (app.page !== 'memories' || app.profileId !== profile.id) return;
    const labels = [...new Set(connections.map(c => c.id === 'chatgpt' ? 'ChatGPT · last shared ' + dateLong.format(c.sharedAt) : c.label))];
    const connect = element('button', { type: 'button', class: 'text-button', click: app.desktop && !app.remote ? manageDesktopAccess : newConnection }, 'Connect an agent');
    const restoreFocus = heading.contains(document.activeElement);
    heading.replaceChildren(element('span', {}, labels.length ? 'Agent access · ' + labels.join(', ') : 'No agents connected'), connect);
    if (restoreFocus) connect.focus({ preventScroll: true });
  } catch {
    if (app.page === 'memories' && app.profileId === profile.id) heading.textContent = 'Agent access could not be loaded.';
  }
}

function setMenu(open) {
  $('#workspace').toggleAttribute('data-menu-open', open);
  $('#menu-toggle').setAttribute('aria-expanded', String(open));
}

function changeProfile(profileId) {
  app.profileId = profileId;
  sessionStorage.setItem('memrize-profile-' + app.userId, profileId);
  app.page = 'memories';
  if (app.view === 'json') app.view = 'graph';
  setMenu(false);
  $('#search').value = '';
  $('#kind-filter').value = '';
  $('#status-filter').value = '';
  notice('');
  showPage();
  $('#page-title').focus();
  void refreshList();
}

function empty(title, text) {
  return element('div', { class: 'empty' }, element('strong', {}, title), element('p', {}, text));
}

function badge(kind) {
  return element('span', { class: 'badge', 'data-kind': kind }, kind);
}

function memoryBody(body) {
  const parsed = splitSources(body);
  if (!parsed) return element('p', { class: 'memory-body' }, body);
  const items = parsed.sources.map(({ detail, url, title }) => element('li', {},
    element('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: url }, title),
    ...(detail ? [element('span', { class: 'meta' }, detail)] : [])));
  return element('div', { class: 'memory-details' },
    ...(parsed.text ? [element('p', { class: 'memory-body' }, parsed.text)] : []),
    element('section', { class: 'memory-sources' }, element('h3', {}, 'Sources'), element('ul', {}, ...items)));
}

function editStamp(memory) {
  const editor = memory.lastEditor ?? (memory.version === 1 ? memory.sourceLabel : null);
  const who = editor === $('#account-email').textContent ? 'you' : editor;
  const minutes = Math.max(0, Math.floor((Date.now() - memory.updatedAt) / 60000));
  const when = minutes < 1 ? 'just now' : minutes < 60 ? minutes + ' min ago' : dateShort.format(memory.updatedAt);
  return [who ? (memory.version === 1 ? 'Saved by ' : 'Updated by ') + who : 'Updated', when].join(' · ');
}

function renderList(complete = true) {
  const list = $('#memory-list');
  const focusedRow = document.activeElement.closest('.memory-row')?.id;
  const query = $('#search').value.trim();
  const filtered = query || $('#kind-filter').value || $('#status-filter').value;
  const skills = skillRows(app.skillPins, query);
  let rows = [...skills, ...app.items];
  if (!query && skills.length) rows.sort((a, b) => b.updatedAt - a.updatedAt);
  const graph = app.view === 'graph';
  if (graph && app.fileGraph) rows = fileNodes(rows, app.fileGraph, query);
  const visible = graph ? rows : rows.slice(0, app.visibleCount);
  $('#memories-page').classList.toggle('empty-profile', complete && !filtered && !rows.length);
  const more = rows.length > visible.length || app.nextOffset !== null;
  const unit = skills.length || visible.some(row => row.resource)
    ? (visible.length === 1 ? 'item' : 'items') : (visible.length === 1 ? 'memory' : 'memories');
  $('#list-label').textContent = `${visible.length}${more ? '+' : ''} ${unit}`;
  $('#more').hidden = !more;
  const draw = graph && rows.length > 0;
  $('#map').hidden = $('#map-hint').hidden = !draw;
  list.hidden = draw;
  if (draw) {
    map.show(rows.map(row => row.kind === 'Skill' ? { ...row, id: 'skill-' + row.title } : row), app.listKey);
    $('#list-label').textContent += ' · ' + map.links + (map.links === 1 ? ' link' : ' links');
    $('#map-hint').textContent = rows.length > 80
      ? 'Zoom in to see more titles. Larger points reflect pins, connections and recent edits.'
      : rows.some(row => row.resource)
      ? 'Select a memory, file or conversation to see its details and links.'
      : map.links
      ? 'Larger points reflect pins, connections and recent edits. Select a memory to view or edit it.'
      : 'Select a memory to review suggested links or connect it to another memory.';
    return;
  }
  map.clear();
  if (!rows.length) {
    if (!complete) {
      $('#list-label').textContent = 'Unable to load memories';
      list.replaceChildren(button('Try again', () => void refreshList()));
      return;
    }
    const blank = more ? empty('No matches yet', 'Load more to check the remaining memories.')
      : empty(filtered ? 'No matches' : 'No memories yet',
        filtered ? 'Try a different search or clear your filters.' : 'Start with something your agent should remember, like how to run your project’s tests.');
    list.replaceChildren(blank);
    if (focusedRow) $('#page-action').focus();
    return;
  }
  list.replaceChildren(...visible.map(row => {
    const badges = element('span', { class: 'row-badges' }, badge(row.kind));
    if (row.status && row.status !== 'active') badges.append(element('span', { class: 'badge', 'data-status': row.status }, statuses.get(row.status)));
    const top = element('div', { class: 'row-top' }, element('span', { class: 'row-title' }, row.title), badges);
    const skill = row.kind === 'Skill';
    const item = element('button', {
      type: 'button', id: skill ? 'skill-' + row.title : 'memory-' + row.id, class: 'memory-row', 'aria-haspopup': 'dialog',
      click: () => skill ? void loadSkill(row.versions, row.selected) : void loadMemory(row.id),
    }, top);
    if (!skill && !sameCaption(row.title, row.preview)) item.append(element('span', { class: 'row-preview' }, row.preview));
    const stamp = skill
      ? `${row.versions.length} ${row.versions.length === 1 ? 'version' : 'versions'} · ${dateShort.format(row.updatedAt)}`
      : editStamp(row);
    item.append(element('time', { class: 'row-date', datetime: new Date(row.updatedAt).toISOString(), title: dateLong.format(row.updatedAt) }, stamp));
    return item;
  }));
  if (focusedRow) (document.getElementById(focusedRow) ?? $('#search')).focus({ preventScroll: true });
}

function profileGraph() {
  return memoryGraph({ profile: currentProfile(), api, element, field, select, button, dialog, showMemory,
    refresh: () => refreshList({ preserveCount: true }) });
}

function showMemory(memory, trail = [], reviewSuggestions = false) {
  const graph = profileGraph();
  dialog({
    title: sameCaption(memory.title, memory.body) ? 'Memory' : memory.title, description: `${currentProfile().name} · ${memory.kind}`,
    controls: [memoryBody(memory.body), graph.details(memory, trail, reviewSuggestions),
      ...(app.files ? [files.sources(memory.id, app.fileGraph)] : []),
      element('details', { class: 'memory-metadata' }, element('summary', {}, 'Details and actions'),
        memoryProvenance(memory),
        element('div', { class: 'memory-admin' }, button('History', () => showHistory(memory.id)),
          button('Delete', () => deleteMemory(memory), 'secondary delete-button')))],
    extra: [...(trail.length ? [graph.back(trail)] : []), button('Copy for chat', async event => {
      const note = sameCaption(memory.title, memory.body) ? memory.body : memory.title + '\n\n' + memory.body;
      const trigger = event.currentTarget;
      try {
        await navigator.clipboard.writeText(note);
        trigger.textContent = 'Copied for chat';
      } catch {
        dialog({ title: 'Copy this memory', controls: [copyField('Memory to share in chat', note, true, 'Copy memory')] });
      }
    }, 'primary'),
      ...(memory.autoReceipt && memory.version === 1 ? [button('Undo auto-save', async event => {
        const trigger = event.currentTarget;
        trigger.disabled = true;
        try {
          await api('/profiles/' + app.profileId + '/auto-save/' + memory.id + '/undo', 'POST', { receipt: memory.autoReceipt });
          $('#dialog').close();
          await refreshList();
          notice('Auto-save undone.');
        } catch (err) { notice(err.message, true); }
        finally { trigger.disabled = false; }
      })] : []),
      button('Edit', () => memoryEditor(memory)),
      ...(!app.hosted || app.remote || app.desktop ? [button('Test recall', () => testRecall(memory))] : [])],
  });
}

function memoryProvenance(memory) {
  const accountEmail = $('#account-email').textContent;
  const source = memory.source === 'user' && memory.sourceLabel === accountEmail ? 'you' : memory.sourceLabel;
  const stamp = (action, who, when) => element('p', {},
    who ? action + ' by ' + who + ' · ' : action + ' · ',
    element('time', { datetime: new Date(when).toISOString() }, dateLong.format(when)));
  const details = element('div', { class: 'meta' }, stamp('Created', source, memory.createdAt));
  if (memory.version > 1) {
    const editor = memory.lastEditor === accountEmail ? 'you' : memory.lastEditor;
    details.append(stamp('Updated', editor, memory.updatedAt));
  }
  return details;
}

async function showHistory(id) {
  const path = `${memoriesPath()}/${id}/history`;
  const dialogAtStart = activeDialog;
  try {
    const { versions } = await api(path);
    if (activeDialog !== dialogAtStart || !$('#dialog').open) return;
    const current = versions[0];
    const entries = versions.map((version, index) => {
      const older = versions[index + 1];
      const changes = older && ['title', 'body', 'kind'].filter(key => version[key] !== older[key])
        .map(key => ({ title: 'title', body: 'text', kind: 'type' })[key]);
      const entry = element('details', { class: 'version-entry' },
        element('summary', {}, `Version ${version.version}${index === 0 ? ' · Current' : ''}`,
          element('span', { class: 'meta' }, [version.editor ?? 'Earlier editor unknown', dateLong.format(version.updatedAt)].join(' · '))),
        element('div', { class: 'version-body' },
          element('p', { class: 'meta' }, version.kind + (changes?.length ? ' · Changed ' + changes.join(', ') : '')),
          element('strong', {}, version.title), memoryBody(version.body)));
      if (index > 0) entry.lastElementChild.append(button('Restore this version', () => {
        dialog({ title: `Restore version ${version.version}?`, description: 'Your current version will stay in history.',
          controls: [memoryBody(version.body)], action: 'Restore',
          submit: async () => {
            const { memory } = await api(path, 'POST', { version: current.version, restore: version.version });
            await refreshList();
            showMemory({ ...memory, lastEditor: $('#account-email').textContent });
            notice('Version restored.');
          } });
      }));
      return entry;
    });
    dialog({ title: 'Version history', description: 'Current version and up to 10 earlier edits.', controls: entries });
  } catch (error) { notice(error.message, true); }
}

async function testRecall(memory, connection = null, sample = false) {
  const profile = app.profiles.find(p => p.id === (connection?.profileId ?? app.profileId));
  const path = `/profiles/${profile.id}/agent-access`;
  const previous = activeDialog;
  try {
    const { connections } = await api(path);
    if (previous !== activeDialog || !$('#dialog').open) return;
    const recipients = connection ? connections.filter(c => c.id === connection.id) : connections;
    if (!recipients.length) {
      dialog({ title: 'Test agent recall', description: `Connect an agent to ${profile.name} to test a memory.`,
        extra: [button('Connect an agent', app.desktop && !app.remote ? manageDesktopAccess : newConnection)] });
      return;
    }
    const agent = connection?.label ?? 'an agent connected to ' + profile.name;
    const baseline = new Map(recipients.map(c => [c.id, c]));
    const prompt = sample ? 'Use memrize.ai to answer this question. ' + memory.question
      : recallTestPrompt(memory.id, profile.name);
    const status = element('p', { role: 'status', class: 'muted' }, 'Waiting for ' + agent + '…');
    const checkButton = button('Check result', () => check(true));
    checkButton.hidden = true;
    dialog({ title: sample ? 'Test memory' : 'Test agent recall',
      description: `Paste this ${sample ? 'question' : 'prompt'} into ${agent}.${agent === 'ChatGPT' ? ' Keep the shared tab open.' : ''}`,
      controls: [copyField(sample ? 'Test question' : 'Test prompt', prompt, true, sample ? 'Copy test question' : 'Copy test prompt'), status],
      extra: [checkButton] });
    const current = activeDialog;
    let polling = false;
    let done = false;
    const deadline = Date.now() + 5 * 60_000;
    async function check(manual = false) {
      if (done || polling || activeDialog !== current || !$('#dialog').open || document.hidden) return;
      polling = true;
      try {
        const result = await api(path);
        if (activeDialog !== current || !$('#dialog').open) return;
        const verified = result.connections.find(c => {
          const prior = baseline.get(c.id);
          return prior && ((c.lastLookupId === memory.id && c.lastLookupAt > (prior.lastLookupAt ?? 0))
            || (sample && c.sampleSearchId === memory.id && c.sampleSearchAt > (prior.sampleSearchAt ?? 0)));
        });
        if (verified) {
          done = true;
          checkButton.hidden = true;
          status.textContent = sample ? `${verified.label} found the test memory in ${profile.name}.` : `Verified · ${verified.label} opened this memory in ${profile.name}.`;
          current.cleanup();
        } else if (manual) status.textContent = sample ? 'No matching search from this agent yet.' : 'No new lookup for this memory yet.';
      } catch (error) { if (activeDialog === current) { checkButton.hidden = false; status.textContent = error.message; } }
      finally { polling = false; }
    }
    const resume = () => void check();
    const timer = setInterval(() => {
      if (Date.now() < deadline) return resume();
      clearInterval(timer);
      if (!done) { checkButton.hidden = false; status.textContent = 'Still waiting. After your agent answers, choose Check result.'; }
    }, 3000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    current.cleanup = () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    };
  } catch (error) {
    if (previous === activeDialog && $('#dialog').open) {
      dialog({ title: 'Test memory', description: error.message, extra: [button('Try again', () => testRecall(memory, connection, sample))] });
    }
  }
}

async function startMemoryTest(connection) {
  dialog({ title: 'Test memory', description: 'Preparing your test question…' });
  const current = activeDialog;
  try {
    const sample = await api(`/profiles/${connection.profileId}/recall-sample`, 'POST', {});
    if (current !== activeDialog || !$('#dialog').open) return;
    await testRecall(sample, connection, true);
    if (app.page === 'memories' && app.profileId === connection.profileId) void refreshList();
  } catch (error) {
    if (current === activeDialog && $('#dialog').open) {
      dialog({ title: 'Test memory', description: error.message, extra: [button('Try again', () => startMemoryTest(connection))] });
    }
  }
}

function connectionApproved(connection, title, description) {
  dialog({ title, description, extra: [button('Test memory', () => startMemoryTest(connection))] });
}

async function loadMemory(memoryId, reviewSuggestions = false) {
  const request = ++detailRequest;
  try {
    const { memory } = await api(`${memoriesPath()}/${memoryId}`);
    if (request !== detailRequest || app.page !== 'memories') return;
    if (!$('#dialog').open) showMemory(memory, [], reviewSuggestions);
  } catch (error) {
    if (request === detailRequest) notice(error.message, true);
  }
}

async function refreshList({ append = false, preserveCount = false } = {}) {
  const request = ++listRequest;
  if (app.view === 'files') return files.refresh(preserveCount);
  const graph = app.view === 'graph';
  const target = Math.max(graph ? 50 : 16, preserveCount ? app.items.length : 0);
  const params = new URLSearchParams();
  const profileId = app.profileId;
  if (app.view === 'json') return showJSON(() => request === listRequest && app.page === 'memories' && app.profileId === profileId);
  const query = $('#search').value.trim();
  const kind = $('#kind-filter').value;
  const status = $('#status-filter').value;
  const historical = status === 'archived' || status === 'superseded';
  $('#search').placeholder = historical ? 'Find by title or preview' : 'Find memories';
  $('#clear-filters').hidden = !(query || kind || status);
  if (query && !historical) params.set('q', query);
  if (kind) params.set('kind', kind);
  if (graph) params.set('links', '1');
  const listKey = JSON.stringify([profileId, query, kind, status]);
  append = append && listKey === app.listKey;
  const isCurrent = () => request === listRequest && app.page === 'memories' && app.profileId === profileId
    && query === $('#search').value.trim() && kind === $('#kind-filter').value && status === $('#status-filter').value;
  async function memoryPage() {
    const items = [];
    if (kind === 'Skill') return { items, offset: null };
    let offset = append ? app.nextOffset : 0;
    if (offset === null) return { items, offset };
    if (graph && !query) {
      // Browse metadata in bounded pages. Filter matches across the whole
      // loaded range, including archived and superseded notes.
      const stop = append ? 4 : app.graphPages;
      const matches = row => (!kind || row.kind === kind) && (!status || (row.status ?? 'active') === status);
      let pages = 0;
      do {
        const page = await api(`/profiles/${profileId}/graph${offset ? '?after=' + offset : ''}`);
        items.push(...page.items.filter(matches));
        offset = page.next;
        pages++;
      } while (isCurrent() && offset && pages < stop);
      // Metadata pages use ID order. Keep recent additions and edits in
      // view even if their IDs fall beyond the last loaded page.
      if (offset && isCurrent()) {
        const recent = await api(memoriesPath(profileId) + '?limit=16&links=1');
        items.push(...recent.items.filter(matches));
      }
      return { items, offset, graphPages: pages + (append ? app.graphPages : 0) };
    }
    // Sparse status filters should never read an entire large profile in one interaction.
    const stop = Math.max(offset + 250, preserveCount && listKey === app.listKey ? app.statusEnd ?? 0 : 0);
    do {
      params.set('limit', status ? 50 : Math.min(50, target - items.length));
      params.set('offset', offset);
      const page = await api(`${memoriesPath(profileId)}?${params}`);
      for (const item of page.items) {
        if (status && (item.status ?? 'active') !== status) continue;
        if (historical && query && !(item.title + ' ' + item.preview).toLowerCase().includes(query.toLowerCase())) continue;
        items.push(item);
      }
      offset = page.nextOffset;
    } while (isCurrent() && items.length < target && offset !== null && (!status || offset < stop));
    return { items, offset, stop };
  }
  const wantSkills = app.skills && !status && (!kind || kind === 'Skill');
  // File metadata is supplemental. A slow or unavailable library cannot
  // prevent the memory map from opening or block a memory save.
  const includeFiles = graph && app.files && !kind && !status;
  const resources = includeFiles && api(`/profiles/${profileId}/file-graph`)
    .then(data => ({ data }), error => ({ error }));
  const [memories, pins] = await Promise.allSettled([
    memoryPage(),
    wantSkills ? api(`/profiles/${profileId}/skills?details=1`) : Promise.resolve({ skills: [] }),
  ]);
  if (!isCurrent()) return;
  const sameList = listKey === app.listKey;
  app.listKey = listKey;
  if (append) app.visibleCount += 16;
  else if (!sameList || !preserveCount) app.visibleCount = 16;
  if (memories.status === 'fulfilled') {
    const { items, offset } = memories.value;
    const rows = append ? [...app.items, ...items] : items;
    app.items = [...new Map(rows.map(row => [row.id, row])).values()];
    app.nextOffset = offset;
    if (memories.value.graphPages) app.graphPages = Math.max(app.graphPages, memories.value.graphPages);
    app.statusEnd = memories.value.stop ?? 0;
  } else if (!sameList) {
    app.items = [];
    app.nextOffset = null;
  }
  if (pins.status === 'fulfilled') app.skillPins = pins.value.skills;
  else if (!sameList) app.skillPins = [];
  if (!includeFiles || !sameList) app.fileGraph = null;
  const errors = [memories.status === 'rejected' && 'Memories: ' + memories.reason.message,
    pins.status === 'rejected' && 'Skills: ' + pins.reason.message].filter(Boolean);
  renderList(!errors.length && !includeFiles);
  if (errors.length) notice(errors.join(' '), true);
  if (resources) void resources.then(({ data, error }) => {
    if (!isCurrent()) return;
    if (error) {
      notice([...errors, 'Files: ' + error.message].join(' '), true);
      return;
    }
    app.fileGraph = data;
    renderList(!errors.length);
  });
}

let refreshTimer;
let lastForegroundCheck = 0;
function refreshOnReturn() {
  clearTimeout(refreshTimer);
  if (document.hidden || $('#workspace').hidden) return;
  refreshTimer = setTimeout(() => {
    lastForegroundCheck = Date.now();
    if (app.page === 'memories') {
      void renderProfileAccess();
      if (!$('#more').disabled) void refreshList({ preserveCount: true });
    }
    if (app.page === 'setup') void syncOnboarding();
    if (app.page === 'connections') void refreshConnections();
  }, 150);
}

async function syncOnboarding() {
  try {
    const data = await api('/profiles');
    if (app.page !== 'setup' || data.agentSetupPending || $('#dialog').open) return;
    app.profiles = data.profiles;
    changeProfile(lastChatGPTProfile(app.profiles)?.id ?? app.profileId);
  } catch { /* Retry when the workspace returns to the foreground. */ }
}

window.addEventListener('pageshow', refreshOnReturn);
window.addEventListener('focus', refreshOnReturn);
// Some embedded browsers resume without a window focus event.
function refreshOnInteraction() {
  if (Date.now() - lastForegroundCheck > 30_000) refreshOnReturn();
}
$('#workspace').addEventListener('pointerdown', refreshOnInteraction);
$('#workspace').addEventListener('focusin', refreshOnInteraction);
document.addEventListener('visibilitychange', refreshOnReturn);

function options(values) {
  return values.map(([value, label]) => element('option', { value }, label));
}

function field(label, input) {
  const id = input.id || 'field-' + crypto.randomUUID();
  input.id = id;
  return element('div', { class: 'dialog-field' }, element('label', { for: id }, label), input);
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
  activeDialog?.cleanup?.();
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
  if (!modal.open) {
    modal.dataset.returnRow = document.activeElement.closest('.memory-row, .map-node')?.id ?? '';
    modal.showModal();
  }
  const firstField = $('#dialog-content .prompt-control button') ?? $('#dialog-content input:not([readonly]), #dialog-content textarea, #dialog-content select');
  modal.scrollTop = 0;
  (firstField ?? $('#dialog-title')).focus();
}

function memoryEditor(memory) {
  const profileId = app.profileId;
  const textArea = element('textarea', { name: 'body', required: '', maxlength: '4000', placeholder: 'What should the agent remember?' });
  textArea.value = memory?.body ?? '';
  const available = memory ? kinds : profileKinds();
  const kind = select('kind', available.map(k => [k, k]), memory?.kind || $('#kind-filter').value);
  const memoryField = field('Memory', textArea);
  const mode = select('skillMode', [['write', 'Write instructions'], ['folder', 'Upload a folder']]);
  const name = input('skillName', '', { maxlength: '64', pattern: '[a-z0-9]+(-[a-z0-9]+)*', placeholder: 'e.g. release-check' });
  const description = input('skillDescription', '', { maxlength: '1024', placeholder: 'When should the agent use this skill?' });
  const instructions = element('textarea', { name: 'instructions', required: '', placeholder: 'What steps should the agent follow?' });
  const folder = element('input', { type: 'file', webkitdirectory: '', multiple: '', required: '' });
  const kindField = field('Type', kind);
  const modeField = field('Create skill', mode);
  const writeFields = [field('Skill name', name), field('Description', description), field('Instructions', instructions)];
  const folderField = field('Skill folder containing SKILL.md', folder);
  const controls = () => kind.value === 'Skill'
    ? [kindField, modeField, ...(mode.value === 'folder' ? [folderField] : writeFields)]
    : [memoryField, kindField];
  function update() {
    $('#dialog-content').replaceChildren(...controls());
    $('#dialog-submit').textContent = kind.value === 'Skill' ? 'Publish skill' : 'Save memory';
    (kind.value === 'Skill' ? (mode.value === 'folder' ? folder : name) : textArea).focus();
  }
  kind.addEventListener('change', update);
  mode.addEventListener('change', update);
  dialog({
    title: memory ? 'Edit memory' : 'New memory', description: `Profile · ${currentProfile().name}`,
    controls: controls(),
    action: kind.value === 'Skill' ? 'Publish skill' : 'Save memory',
    submit: async values => {
      if (kind.value === 'Skill') {
        const bundle = mode.value === 'folder' ? await skillFromFolder(folder.files)
          : skillFromText(name.value, description.value, instructions.value);
        return publishSkill(profileId, bundle);
      }
      if (!values.body.trim()) {
        textArea.focus();
        throw new Error('Enter a memory before saving.');
      }
      const keepTitle = memory && (memory.body === values.body || !sameCaption(memory.title, titleFromBody(memory.body)));
      values.title = keepTitle ? memory.title : titleFromBody(values.body);
      const { memory: saved } = memory
        ? await api(`${memoriesPath(profileId)}/${memory.id}`, 'PATCH', { ...values, version: memory.version })
        : await api(memoriesPath(profileId), 'POST', values);
      if (app.profileId !== profileId) return;
      $('#search').value = '';
      $('#kind-filter').value = '';
      $('#status-filter').value = '';
      await refreshList();
      if (app.profileId !== profileId || app.page !== 'memories') return;
      notice('Memory saved.');
      // A slow or unavailable suggestion index cannot turn a successful save into an error.
      const output = $('#notice');
      output.dataset.saved = saved.id;
      void api(`${memoriesPath(profileId)}/${saved.id}/related`).then(({ suggestions }) => {
        if (output.dataset.saved !== saved.id || app.profileId !== profileId || !suggestions.length) return;
        clearTimeout(noticeTimer);
        output.hidden = false;
        const label = suggestions.some(s => s.type === 'contradicts') ? 'Review possible conflict'
          : `Review ${suggestions.length} suggested link${suggestions.length > 1 ? 's' : ''}`;
        output.append(' ', button(label, () => { notice(''); void loadMemory(saved.id, true); }, 'secondary'));
      }).catch(() => { /* Suggestions are also available when the memory is opened. */ });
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
      $('#dialog').close();
      changeProfile(profile.id);
    },
  });
}

function copyField(label, value, multiline = false, action = 'Copy') {
  const attrs = { readonly: '', autocomplete: 'off', spellcheck: 'false' };
  const text = multiline ? element('textarea', attrs) : input(label, value, attrs);
  text.value = value;
  const copy = button(action, async () => {
    try {
      await navigator.clipboard.writeText(value);
      copy.textContent = 'Copied';
    } catch {
      text.focus();
      text.select();
      copy.textContent = 'Use your device’s Copy command';
    }
  }, action === 'Copy' ? 'secondary' : 'primary', { 'aria-label': action === 'Copy' ? `Copy ${label}` : action });
  const fieldId = `copy-${crypto.randomUUID()}`;
  return element('div', { class: 'dialog-field' }, element('label', { for: fieldId }, label),
    element('div', { class: 'copy-field' }, Object.assign(text, { id: fieldId }), copy));
}

function inviteUser() {
  dialog({ title: 'Invite a user',
    description: app.hosted ? 'Email an invitation to their own workspace.' : 'Generate a link to share with the new user.',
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
              ...(profile ? [element('span', { class: 'connection-status' }, 'Read only'), element('span', {}, profile.lastSearchAt ? 'Last search ' + dateLong.format(profile.lastSearchAt) : 'No recorded search')] : []))),
          ...(profile ? [button('Test memory', () => startMemoryTest({ id: 'desktop', profileId: profile.id, label: 'Desktop helper' }))] : [])),
        element('p', { class: 'muted' }, 'After sharing, sign in through the memrize.ai MCP helper in your terminal.'));
      return;
    }
    const [grants, { profiles }] = await Promise.all([api(app.remote ? '/remote-connections' : '/connections'), api('/profiles')]);
    if (request !== connectionsRequest || app.page !== 'connections') return;
    app.profiles = profiles;
    const connections = grants.connections.filter(connection => connection.revokedAt == null);
    const shares = profiles.filter(p => p.chatgptSharedAt).map(p => {
      const connection = { id: 'chatgpt', label: 'ChatGPT', profileId: p.id };
      return element('article', { class: 'connection-row' }, element('div', { class: 'connection-details' },
        element('strong', {}, 'ChatGPT'), element('div', { class: 'connection-info' }, p.name + ' · Last shared ' + dateLong.format(p.chatgptSharedAt))),
        button('Test memory', () => startMemoryTest(connection)));
    });
    $('#connection-list').replaceChildren(...shares, ...(connections.length ? connections.map(connection => {
      const profileName = app.remote ? app.profiles.find(profile => profile.id === connection.profileId)?.name : connection.profileName;
      const permission = connection.permission ?? 'read';
      const active = connection.expiresAt > Date.now();
      const renewable = connection.authentication === 'client_credentials';
      const status = active ? 'Active' : 'Expired';
      return element('article', { class: 'connection-row', id: 'connection-' + connection.id }, element('div', { class: 'connection-details' },
        element('strong', {}, connection.label), element('div', { class: 'connection-info' },
          element('span', {}, profileName ?? 'Profile'), element('span', {}, permission === 'edit' ? 'Read, add and edit' : permission === 'write' ? 'Read and add' : 'Read only'),
          element('span', { class: active ? 'connection-status' : '' }, status),
          element('span', {}, connection.lastSearchAt ? 'Last search ' + dateLong.format(connection.lastSearchAt) : 'No recorded search'),
          ...(active ? [element('span', {}, (renewable ? 'Renews on use · idle limit ' : 'Expires ') + dateShort.format(connection.expiresAt))] : []),
          ...(active && connection.renewedAt ? [element('span', {}, 'Last renewal ' + dateLong.format(connection.renewedAt))] : []),
          ...(connection.legacyExpiresAt > Date.now() ? [element('span', {}, 'Original token expires ' + dateShort.format(connection.legacyExpiresAt))] : []))),
      element('div', { class: 'connection-actions' },
        ...(active && app.files ? [button('File access', () => files.settings(connection.profileId, connection.id),
          'secondary', { 'aria-label': 'File access for ' + connection.label })] : []),
        ...(active && permission !== 'read' ? [button('Auto-save ' + (connection.autoSave ? 'on' : 'off'), async event => {
          const trigger = event.currentTarget;
          trigger.disabled = true;
          try {
            await api((app.remote ? '/remote-connections/' : '/connections/') + connection.id, 'PATCH', { autoSave: !connection.autoSave });
            await refreshConnections();
            notice(connection.autoSave ? 'Auto-save turned off.' : 'Auto-save enabled for ' + profileName + '.');
          } catch (err) { notice(err.message, true); }
          finally { trigger.disabled = false; }
        }, 'secondary', { 'aria-pressed': String(!!connection.autoSave), 'aria-label': 'Auto-save useful memories for ' + connection.label })] : []),
        ...(active && app.remote && connection.canEnableRenewal ? [button('Enable renewal', () => enableRenewal(connection, profileName))] : []),
        ...(active && app.remote && !renewable && !connection.project && connection.client !== 'agent' ? [button('Set up', () => reopenSetup(connection))] : []),
        ...(active ? [button('Test memory', () => startMemoryTest(connection))] : []),
        button('Revoke', () => revokeConnection(connection, profileName), 'secondary delete-button', { 'aria-label': `Revoke ${connection.label}` })));
    }) : shares.length ? [] : [empty('No agent connections yet', 'Create a connection to give an agent access to one profile.')]));
    if (app.remote && app.desktop) {
      const helper = element('details', { class: 'setup-details helper-settings' }, element('summary', {}, 'Desktop helper settings'),
        element('div', {}, button('Manage existing helper access', manageDesktopAccess)));
      $('#connection-list').append(helper);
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

function downloadJSON(filename, data) {
  downloadFile(filename, JSON.stringify(data, null, 2), 'application/json');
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
      await refreshConnections();
    } });
}

function downloadFile(filename, content, type) {
  const file = new Blob([content], { type });
  const url = URL.createObjectURL(file);
  const link = element('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
  const access = { read: 'Read only', write: 'Read and add', edit: 'Read, add and edit' }[connection.permission];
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
    const agent = client === 'codex' ? 'Codex' : 'Claude Code';
    const profile = app.profiles.find(p => p.id === connection.profileId)?.name ?? 'Profile';
    const code = hash.slice(0, 4).toUpperCase() + '-' + hash.slice(4, 8).toUpperCase();
    const permissions = { read: 'Read only', write: 'Read and add', edit: 'Read, add and edit' };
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
    : app.profiles.map(p => [p.id, p.name]);
  const permissions = [['read', 'Read only'], ['write', 'Read and add'], ['edit', 'Read, add and edit']];
  const choices = permissions.slice(0, permissions.findIndex(([value]) => value === access) + 1);
  dialog({ title: 'Connect ' + name + '?', description: 'Signed in as ' + email + '. Match this code with the one in your agent before approving.',
    controls: [element('strong', { class: 'pairing-code' }, hash.slice(0, 8).toUpperCase()),
      field('Shared profile', select('profileId', profiles, profile ? profiles[0][0] : app.profileId)),
      field('Permission', select('permission', choices, access)),
      element('p', { class: 'muted' }, session ? 'This temporary session can access the profile for one hour.' : 'This connection lasts 30 days.')],
    extra: account ? [] : [switchButton],
    action: 'Approve connection', submit: async values => {
      let profileId = values.profileId;
      if (profileId === 'create') {
        const current = (await api('/profiles')).profiles.find(matchesProfile);
        profileId = current?.id ?? (await api('/profiles', 'POST', { name: profile })).profile.id;
      }
      await api('/agent-setup/approve', 'POST', { client, id, hash, deadline, account, requestedProfile: profile, session,
        profileId, permission: values.permission });
      dialog({ title: 'Connection approved', description: 'Return to ' + name + ' to finish verification and use your memories.' });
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

function renderFirstSetup() {
  const picker = select('client', connectionTypes);
  const content = element('div', {});
  const skip = button('Skip for now', skipSetup, 'text-button');
  function update() {
    $('#page-description').textContent = {
      project: 'Connect the coding agents you use in this project.',
      chatgpt: 'Copy the setup prompt and paste it into ChatGPT desktop.',
      codex: 'Choose which memories Codex can access on this computer.',
      claude: 'Choose which memories Claude Code can access on this computer.',
      token: 'Choose a memory profile for your remote MCP client.',
    }[picker.value];
    let controls;
    if (picker.value === 'project') {
      controls = projectSetupControls(app.profileId);
    } else if (picker.value === 'chatgpt') {
      controls = promptSetupControls(chatgptPrompt(location.origin),
        element('a', { href: '/chatgpt', class: 'onboarding-link' }, 'Open ChatGPT setup'));
    } else {
      controls = [element('div', { class: 'onboarding-actions' },
        button('Choose access', () => newConnection({ client: picker.value }), 'primary'))];
    }
    controls[0].append(skip);
    content.replaceChildren(...controls);
  }
  picker.addEventListener('change', update);
  update();
  $('#setup-page').replaceChildren(field('Agent', picker), content);
}

function showProjectSetup(profileId = app.profileId) {
  dialog({ title: 'Connect a Git project', description: 'Paste the setup prompt into your project chat.', controls: projectSetupControls(profileId) });
}

function approveProject({ owner, profileId, project, deadline, agents: detected }) {
  if (owner !== app.userId || deadline <= Date.now()) return notice('Run setup again from the signed-in workspace.', true);
  const choices = detected.map(({ client, hash }) => permissionField(
    (client === 'codex' ? 'Codex' : 'Claude Code') + ' · ' + hash.slice(0, 8).toUpperCase(), client, client + '-auto', true));
  const details = ['Access lasts 30 days.'];
  if (detected.some(agent => agent.client === 'claude')) details.push('Connecting Claude Code turns off its optional usage metrics and error reporting for this checkout.');
  dialog({ title: 'Link ' + project, description: 'Match the codes shown during setup, then choose what each agent can do.',
    controls: [field('Shared profile', select('profileId', app.profiles.map(p => [p.id, p.name]), profileId)), ...choices,
      element('p', { class: 'muted' }, details.join(' '))],
    action: 'Approve project', submit: async values => {
      const agents = detected.filter(a => values[a.client] !== 'off').map(({ id, hash, client }) => ({ id, hash, client, permission: values[client], autoSave: !!values[client + '-auto'] }));
      if (!agents.length) throw new Error('Choose at least one agent to connect.');
      await api('/project-approval', 'POST', { owner, profileId: values.profileId, project, deadline, agents });
      openConnections();
      const reader = agents.find(agent => agent.permission === 'read') ?? agents[0];
      const label = (reader.client === 'codex' ? 'Codex' : 'Claude Code') + ' · ' + project;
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

function permissionField(label, name, captureName, allowDisconnect = false) {
  const permissions = [['write', 'Read and add'], ['read', 'Read only'], ['edit', 'Read, add and edit']];
  if (allowDisconnect) permissions.push(['off', 'Leave disconnected']);
  const permission = select(name, permissions);
  const capture = element('input', { name: captureName, type: 'checkbox', checked: '' });
  let preferred = true;
  capture.addEventListener('change', () => { preferred = capture.checked; });
  permission.addEventListener('change', () => {
    capture.disabled = !['write', 'edit'].includes(permission.value);
    capture.checked = preferred && !capture.disabled;
  });
  return element('div', {}, field(label, permission),
    element('label', { class: 'capture-choice' }, capture, 'Auto-save useful memories'));
}

function accessFields() {
  return [field('Profile', select('profileId', app.profiles.map(({ id, name }) => [id, name]), app.profileId)),
    permissionField('Permission', 'permission', 'autoSave')];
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

function newConnection({ client } = {}) {
  const types = app.remote ? [...connectionTypes, ['service', 'Background service · automatic renewal']] : connectionTypes;
  const picker = select('client', types, client);
  const label = input('label', '', { maxlength: '60', placeholder: 'e.g. Work laptop' });
  label.required = false;
  const [profile, permission] = accessFields();
  const nameGroup = element('div', {});
  const lifetime = element('p', { class: 'muted' });
  const toggle = () => {
    lifetime.textContent = picker.value === 'service'
      ? 'For services that store secrets securely and support OAuth client credentials. Access renews for 30 days with each exchange. Revoke it here anytime.'
      : 'Access lasts 30 days. You can revoke it in Agent connections.';
    profile.hidden = picker.value === 'chatgpt';
    permission.hidden = nameGroup.hidden = profile.hidden || picker.value === 'project';
  };
  picker.addEventListener('change', toggle);
  toggle();
  nameGroup.append(lifetime,
      element('details', { class: 'setup-details' }, element('summary', {}, 'Name this connection'),
        element('div', {}, field('Connection name (optional)', label))));
  dialog({ title: client ? 'Connect ' + agents.find(([id]) => id === client)[1] : 'New agent connection',
    controls: [...(client ? [] : [field('Agent', picker)]), profile, permission, nameGroup],
    action: 'Continue', submit: values => {
      values.client = picker.value;
      if (values.client === 'project') return showProjectSetup(values.profileId);
      if (values.client === 'chatgpt') return dialog({ title: 'Connect ChatGPT', description: 'Paste the prompt in ChatGPT desktop and choose a profile in its browser.',
        controls: [promptControl(chatgptPrompt(location.origin)), element('a', { href: '/chatgpt' }, 'Open ChatGPT setup')] });
      return createConnection(values);
    },
  });
}

function revokeConnection(connection, profileName) {
  dialog({ title: 'Revoke this connection?',
    description: `This removes “${connection.label}” from your connections and ends its access${profileName ? ` to ${profileName}` : ''}.`,
    action: 'Revoke connection', danger: true,
    submit: async () => {
      const path = app.remote ? '/remote-connections' : '/connections';
      await api(`${path}/${connection.id}`, 'DELETE');
      document.getElementById('connection-' + connection.id)?.remove();
      notice('Connection revoked.');
      await refreshConnections();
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
    resetView();
    connectionsRequest += 1;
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
let importDestination;
$('#import').addEventListener('click', () => {
  $('#file-menu').open = false;
  importDestination = currentProfile();
  $('#import-file').value = '';
  $('#import-file').click();
});

$('#import-history').addEventListener('click', () => {
  $('#file-menu').open = false;
  const profile = currentProfile();
  const cleanup = historyDialog({ ...tools, profile, profileRecords, hosted: app.hosted, filesEnabled: app.files,
    refresh: () => { if (profile.id === app.profileId) return refreshList(); } });
  activeDialog.cleanup = cleanup;
});
$('#import-stash').addEventListener('click', () => {
  $('#file-menu').open = false;
  const profile = currentProfile();
  const folder = element('input', { type: 'file', webkitdirectory: '', multiple: '', required: '' });
  const mount = input('mount', '', { maxlength: '120', placeholder: 'e.g. work-laptop' });
  let notes = [];
  const status = element('p', { role: 'status' });
  folder.addEventListener('change', () => {
    notes = Array.from(folder.files, file => {
      const [root, local, memories, ...parts] = file.webkitRelativePath.split('/');
      const path = parts.join('/');
      return local === 'local' && memories === 'memories' && /^(?:[\w-][\w.-]*\/)?[\w-][\w.-]*\.md$/u.test(path) &&
        !/^memrize-[\da-f-]{36}\.md$/u.test(path) ? { file, path, root } : null;
    }).filter(Boolean);
    if (!mount.value && notes.length) mount.value = notes[0].root;
    status.textContent = notes.length ? notes.length + ' Stash notes found.' : 'Choose the mount folder containing local/memories.';
  });
  dialog({ title: 'Import Stash notes', description: 'Choose a Stash mount for ' + profile.name + '. Reuse its source name to pick up edits later.',
    controls: [field('Mount folder', folder), field('Source name', mount), status], action: 'Import',
    submit: async () => {
      if (!notes.length || !mount.value.trim()) throw new Error('Choose a mount containing notes and give it a source name.');
      const counts = { added: 0, updated: 0, unchanged: 0, preserved: 0 };
      const failures = [];
      for (const { file, path } of notes) {
        if (file.size > 16000) { failures.push(path); continue; }
        const body = await file.text();
        if (!body.trim() || body.trim().length > 4000) { failures.push(path); continue; }
        const result = await api('/profiles/' + profile.id + '/import-stash', 'POST', { mount: mount.value.trim(), path, body });
        counts[result.status]++;
      }
      if (app.profileId === profile.id) await refreshList();
      const message = counts.added + ' added · ' + counts.updated + ' updated · ' + counts.unchanged + ' unchanged · ' + counts.preserved + ' workspace edits or deletions kept.';
      if (failures.length) throw new Error(message + ' Empty or over 4,000 characters: ' + failures.join(', '));
      notice(message);
    } });
});

$('#import-file').addEventListener('change', async event => {
  const profile = importDestination;
  const file = event.target.files[0];
  if (!file || !profile) return;
  try {
    const data = JSON.parse(await file.text());
    const plan = planImport(data, kinds);
    const { items, links, flags } = plan;
    const hasGraph = Boolean(links.length || flags.size || plan.skipped);
    const path = `/profiles/${profile.id}/import`;
    async function run(preview, progress, ids) {
      let added = 0;
      for (let start = 0; start < items.length; start += 25) {
        const result = await api(path, 'POST', { preview, memories: items.slice(start, start + 25), ...(ids && { mapping: true }) });
        if (ids) ids.push(...result.ids);
        added += result.added;
        if (progress && !progress(added, Math.min(start + 25, items.length))) break;
      }
      return added;
    }
    notice('Checking import…');
    const expected = await run(true);
    if (app.profileId !== profile.id || app.page !== 'memories') return;
    notice('');
    const progress = element('p', { class: 'muted', role: 'status' },
      `${expected} to add · ${data.memories.length - expected} duplicates to skip`);
    const controls = [progress];
    if (plan.skipped) controls.push(element('p', { class: 'muted' },
      `Skipping ${plan.skipped} replacement link(s) to keep current copies of duplicate memories searchable.`));
    const withLinks = element('input', { type: 'checkbox', checked: '' });
    if (hasGraph) controls.push(element('label', { class: 'capture-choice' }, withLinks,
      `Restore links (${links.length}) and pinned or archived statuses (${flags.size}), including on matching existing memories.`));
    dialog({ title: 'Import memories', description: `Destination · ${profile.name}`, controls,
      action: 'Import', submit: expected || hasGraph ? async () => {
        let completed = 0;
        const report = (added, processed) => {
          completed = processed;
          progress.textContent = `Checked ${processed} of ${items.length} · ${added} added`;
          return progress.isConnected;
        };
        try {
          const ids = hasGraph && withLinks.checked ? [] : null;
          withLinks.disabled = true;
          const added = await run(false, report, ids);
          let summary = '';
          if (ids && completed === items.length && progress.isConnected) {
            progress.textContent = 'Restoring links and statuses…';
            const result = await importRelationships(plan, ids,
              batch => api(`/profiles/${profile.id}/relationships/import`, 'POST', batch), () => progress.isConnected);
            if (result) summary = ` Links and statuses · ${result.applied} applied · ${result.skipped} skipped.`;
          }
          if (app.profileId === profile.id) await refreshList();
          notice(completed === items.length && progress.isConnected ? `Imported ${added} into ${profile.name}. Skipped ${data.memories.length - added} duplicates.` + summary
            : `Import stopped. ${added} added. Reopen the file to finish.`);
        } catch (error) {
          withLinks.disabled = false;
          if (app.profileId === profile.id) await refreshList();
          throw new Error(`${error.message} Retry the import to continue. Saved copies will be skipped.`);
        }
      } : undefined });
  } catch (error) {
    notice(error instanceof SyntaxError ? 'The file could not be read as JSON.' : error.message, true);
  }
});
async function profileRecords(profile, current = () => true) {
  const memories = [];
  let after = null;
  do {
    const page = await api(`/profiles/${profile.id}/export${after ? '?after=' + after : ''}`);
    if (!current()) return null;
    memories.push(...page.items);
    after = page.next;
  } while (after);
  return memories;
}

const exportName = profile => 'memrize-' + profile.name.replace(/[^\p{L}\p{N}_-]/gu, '-');

async function showJSON(current) {
  const profile = currentProfile();
  try {
    const memories = await profileRecords(profile, current);
    if (!memories || !current()) return;
    const data = JSON.stringify(profileExport(profile, memories), null, 2);
    if ($('#json-data').textContent !== data) $('#json-data').textContent = data;
    $('#list-label').textContent = `Full profile · ${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`;
    $('#copy-json').disabled = $('#download-json').disabled = false;
  } catch (error) {
    if (!current()) return;
    $('#list-label').textContent = 'Could not load profile JSON';
    $('#json-data').textContent = '';
    $('#copy-json').disabled = $('#download-json').disabled = true;
    notice(error.message, true);
  }
}

$('#copy-json').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#json-data').textContent);
    notice('Profile JSON copied.');
  } catch {
    $('#json-data').focus();
    getSelection().selectAllChildren($('#json-data'));
    notice('JSON selected. Use your browser’s Copy command.');
  }
});
$('#download-json').addEventListener('click', () => {
  downloadFile(exportName(currentProfile()) + '.json', $('#json-data').textContent, 'application/json;charset=utf-8');
});

async function exportProfile(format) {
  const profile = currentProfile();
  $('#file-menu').open = false;
  if (app.exporting) return;
  app.exporting = true;
  try {
    const memories = await profileRecords(profile);
    const filename = exportName(profile);
    if (format === 'markdown') {
      const heading = value => value.replace(/\s+/gu, ' ').trim().replace(/[\\`*_#[\]<>]/gu, '\\$&');
      const sections = memories.map(m => `## ${heading(m.title)}\n\n${m.body}`);
      downloadFile(filename + '.md', ['# ' + heading(profile.name), ...sections].join('\n\n') + '\n', 'text/markdown;charset=utf-8');
    } else downloadJSON(filename + '.json', profileExport(profile, memories));
    notice(`Downloaded ${memories.length} ${memories.length === 1 ? 'memory' : 'memories'} from ${profile.name}.`);
  } catch (error) { notice(error.message, true); }
  finally { app.exporting = false; }
}
async function publishSkill(profileId, bundle) {
  const saved = await api(`/profiles/${profileId}/skills`, 'POST', bundle);
  if (app.page === 'memories' && app.profileId === profileId) {
    $('#search').value = '';
    $('#kind-filter').value = 'Skill';
    $('#status-filter').value = '';
    await refreshList();
    notice(`Published ${saved.name} · ${saved.version.slice(0, 8)}.`);
  }
}

async function loadSkill(versions, pin) {
  const profile = currentProfile();
  const request = ++detailRequest;
  dialog({ title: pin.name, description: 'Loading skill…' });
  const current = activeDialog;
  try {
    const bundle = await api(`/profiles/${profile.id}/skills/${pin.name}/${pin.version}`);
    if (request !== detailRequest || activeDialog !== current || !$('#dialog').open) return;
    const sortedFiles = bundle.files.toSorted((a, b) => a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path));
    const filePicker = select('file', sortedFiles.map(f => [f.path, f.path]));
    const preview = element('div', { class: 'skill-files' });
    const showFile = () => {
      const file = sortedFiles.find(f => f.path === filePicker.value);
      const { bytes, text } = decodeSkillFile(file);
      preview.replaceChildren(text === null ? element('p', { class: 'muted' }, `Binary file · ${bytes.length.toLocaleString()} bytes`)
        : element('pre', { class: 'skill-preview' }, text || '(empty file)'),
        button('Download file', () => downloadFile(file.path.split('/').at(-1), bytes, 'application/octet-stream')));
    };
    filePicker.addEventListener('change', showFile);
    showFile();
    const version = select('version', versions.map(v => [v.version, dateLong.format(v.updatedAt) + ' · ' + v.version.slice(0, 8)]), pin.version);
    version.addEventListener('change', () => void loadSkill(versions, versions.find(v => v.version === version.value)));
    dialog({ title: pin.name, description: profile.name + ' · Skill',
      controls: [field('Version', version), field('File', filePicker), preview],
      extra: [button('Edit instructions', () => {
        const md = sortedFiles.find(f => f.path === 'SKILL.md');
        const content = element('textarea', { required: '', name: 'markdown', spellcheck: 'false' });
        content.value = decodeSkillFile(md).text ?? '';
        dialog({ title: 'Edit ' + pin.name, description: 'Publish a version with updated SKILL.md instructions and the same supporting files.',
          controls: [field('SKILL.md', content)], action: 'Publish version', submit: async () => {
            const files = bundle.files.map(f => f.path === md.path ? { path: md.path, data: encodeSkillText(content.value) } : f);
            await publishSkill(profile.id, { name: pin.name, files });
          } });
      }), button('Install', () => showSkillInstall(profile, pin)),
      button('Download JSON', () => downloadJSON(pin.name + '-' + pin.version.slice(0, 8) + '.json', bundle))] });
  } catch (error) {
    if (request === detailRequest && activeDialog === current && $('#dialog').open) {
      dialog({ title: pin.name, description: error.message, extra: [button('Try again', () => loadSkill(versions, pin))] });
    }
  }
}

function showSkillInstall(profile, { name, version }) {
  const target = select('client', [['all', 'Installed coding agents'], ['codex', 'Codex'], ['claude', 'Claude Code'], ['strands', 'Strands']]);
  const command = element('div', {});
  const showCommand = () => {
    const args = target.value === 'strands' ? 'strands ./skills' : target.value;
    const line = `curl -fsS '${location.origin}/skill.py' | python3 -I - pull ${name} ${version} ${profile.id} ${args}`;
    command.replaceChildren(copyField('Run on the connected device', line, true, 'Copy install command'));
  };
  target.addEventListener('change', showCommand);
  showCommand();
  dialog({ title: 'Install ' + name, description: profile.name + ' · ' + version.slice(0, 8),
    controls: [field('Install for', target), command] });
}
$('#export-json').addEventListener('click', () => exportProfile('json'));
$('#export-markdown').addEventListener('click', () => exportProfile('markdown'));
for (const tab of document.querySelectorAll('.view-switch button')) {
  tab.addEventListener('click', () => changeView(tab.dataset.view));
}
document.addEventListener('click', event => {
  if (!event.target.closest('#file-menu')) $('#file-menu').open = false;
});
$('#file-menu').addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#file-menu').open) {
    event.stopPropagation();
    $('#file-menu').open = false;
    $('#file-menu summary').focus();
  }
});
$('#new-profile').addEventListener('click', newProfile);
$('#invite-nav').addEventListener('click', inviteUser);
$('#page-action').addEventListener('click', () => {
  if (app.page === 'memories' && app.view === 'files') return files.upload();
  if (app.page === 'memories') return memoryEditor();
  return app.desktop && !app.remote ? manageDesktopAccess() : newConnection();
});
function openConnections() {
  detailRequest += 1;
  app.page = 'connections';
  setMenu(false);
  notice('');
  showPage();
  $('#page-title').focus();
  $('#connection-list').replaceChildren();
  void refreshConnections();
}
$('#connections-nav').addEventListener('click', openConnections);
$('#teams-nav').addEventListener('click', () => {
  app.page = 'teams';
  setMenu(false);
  notice('');
  showPage();
  $('#page-title').focus();
  void teams.show();
});
$('#backup').addEventListener('click', () => {
  $('#file-menu').open = false;
  backupDialog({ ...tools, profile: currentProfile(), restored(profile) {
    app.profiles.push(profile);
    $('#dialog').close();
    changeProfile(profile.id);
  } });
});
$('#sync-sources').addEventListener('click', () => {
  $('#file-menu').open = false;
  const cleanup = sourceDialog({ ...tools, openFile, refreshList });
  activeDialog.cleanup = cleanup;
});
$('#workspace-search').addEventListener('click', () => discover.search($('#search').value));
$('#review-links').addEventListener('click', () => discover.review());
document.addEventListener('keydown', event => {
  if (app.page === 'memories' && app.files && !$('#workspace').hidden && !$('#dialog').open
      && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    discover.search($('#search').value);
  }
});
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
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  $('#clear-filters').hidden = !($('#search').value.trim() || $('#kind-filter').value || $('#status-filter').value);
  searchTimer = setTimeout(() => void refreshList(), 170);
});
$('#kind-filter').addEventListener('change', () => {
  if ($('#kind-filter').value === 'Skill') $('#status-filter').value = '';
  void refreshList();
});
$('#status-filter').addEventListener('change', () => {
  if ($('#kind-filter').value === 'Skill') $('#kind-filter').value = '';
  void refreshList();
});
$('#clear-filters').addEventListener('click', () => {
  clearTimeout(searchTimer);
  $('#search').value = $('#kind-filter').value = $('#status-filter').value = '';
  $('#search').focus();
  void refreshList();
});
$('#more').addEventListener('click', async () => {
  if (app.view === 'list' && app.items.length >= app.visibleCount + 16) {
    app.visibleCount += 16;
    renderList();
    return;
  }
  $('#more').disabled = true;
  await refreshList({ append: true });
  $('#more').disabled = false;
});
for (const key of ['#dialog-close', '#dialog-cancel']) $(key).addEventListener('click', () => $('#dialog').close());
$('#dialog').addEventListener('close', () => {
  if ($('#dialog').open) return;
  activeDialog?.cleanup?.();
  activeDialog = null;
  $('#dialog-content').replaceChildren();
  $('#dialog-extra').replaceChildren();
  if (document.activeElement === document.body && !$('#workspace').hidden) {
    (document.getElementById($('#dialog').dataset.returnRow) ?? $('#page-title')).focus({ preventScroll: true });
  }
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
  if (location.pathname === '/connect') {
    // Preserve the request on our origin before any redirect to sign-in.
    if (agentRequest(location.hash) || projectRequest(location.hash) || pairingRequest(location.hash)) sessionStorage.setItem('memeriz-pair', location.hash);
    const memory = /^#memory=([a-f0-9-]{36}\.[a-f0-9-]{36})$/u.exec(location.hash);
    if (memory) sessionStorage.setItem('memrize-open-memory', memory[1]);
    location.replace('/app');
    return;
  }
  try {
    ({ hosted: app.hosted, desktop: app.desktop, remote: app.remote, skills: app.skills, files: app.files } = await api('/config'));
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

window.addEventListener('hashchange', () => {
  if (agentRequest(location.hash) || projectRequest(location.hash) || (app.remote && pairingRequest(location.hash))) { void checkPairing(); return; }
  const nextInvite = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (!app.hosted && nextInvite && nextInvite !== invitation) {
    invitation = nextInvite;
    void initialize();
  }
});
