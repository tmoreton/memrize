import { profileSearch } from './profile-search.js';
import { profileTransfer } from './profile-transfer.js';
import { automaticHistoryTitle, historyTitle } from './history-read.js';
import { teamWorkspace } from './teams.js';
import { skillTools } from './skills.js';
import { discovery } from './discovery.js';
import { organizerDialog } from './organizer.js';
import { profileTools } from './profiles.js';
import { sourceDialog } from './sources.js';
import { skillRows } from './skill-bundle.js';
import { isSyncedHistory, sameCaption, splitSources, titleFromBody } from './memory-text.js';
import { statuses, memoryGraph } from './memory-graph.js';
import { openProjects } from './projects.js';
import { memoryMap } from './memory-map.js';
import { mapOverview, mapSources } from './map-overview.js';
import { profileOverview } from './profile-overview.js';
import { fileWorkspace, fileNodes } from './files.js';
import { agentRequest, projectRequest, pairingRequest, crewRequest, recallTestPrompt } from './setup.js';
import { profileStatus } from './automatic-memory.js';
import { agentConnections } from './connections.js';
import { $, activeDialog, button, copyField, dateLong, dateShort, dialog, downloadFile,
  element, empty, field, icon, input, options, select } from './ui.js';

const kinds = ['Note', 'Preference', 'Fact', 'Workflow'];
const app = { profiles: [], profileId: null, page: 'memories', view: 'list', items: [], skillPins: [], visibleCount: 16, nextOffset: null, hosted: false, desktop: false, remote: false };
const tools = { api, element, button, dialog, field, input, select, copyField, notice, currentProfile, downloadFile };
const { showJSON, importHistory, backupButton } = profileTransfer({ app, tools, kinds, refreshList, changeProfile, changeView });
const profiles = profileTools({ ...tools, app, changeProfile, refreshList, setMenu });
const files = fileWorkspace({ ...tools, panel: $('#files-panel'), loadMemory, open: openFile });
const agents = agentConnections({ app, api, files, notice, openConnections, startMemoryTest, changeProfile, organize, refreshAccess: renderProfileAccess });
const teams = teamWorkspace({ ...tools, panel: $('#teams-page'), filesEnabled: () => app.files });
const discover = discovery({ ...tools, loadMemory, refreshList, dateLong: value => dateLong.format(value) });
const search = profileSearch({ app, api, files, showJSON, memoriesPath, renderList, notice });
const { hasFilters, showFilters, updateFilters, resetFilters } = search;
const { skillEditor, loadSkill } = skillTools({ app, tools, refreshList, resetFilters });
const map = memoryMap($('#map'), row => {
  if (row.resource) return openFile(row.resource);
  if (row.kind === 'Skill') return void loadSkill(row.versions, row.selected);
  void loadMemory(row.id);
});
let invitation = new URLSearchParams(location.hash.slice(1)).get('invite');
function refreshList(options) { return search.refreshList(options); }
let detailRequest = 0;
let noticeTimer;
async function api(path, method = 'GET', data, signal) {
  const response = await fetch(`/api${path}`, {
    method, signal, credentials: 'same-origin',
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const body = response.status === 204 ? null : await response.json();
  if (response.status === 401 && response.headers.get('WWW-Authenticate')?.startsWith('Workspace ')) {
    location.assign('/login' + (pairingRequest(location.hash) ? location.hash : ''));
  }
  if (!response.ok) throw Object.assign(new Error(body?.error ?? 'Request failed.'), { status: response.status });
  return body;
}

function notice(message, error = false, action) {
  const output = app.page === 'approval' ? $('#connect-notice') : $('#notice');
  clearTimeout(noticeTimer);
  output.textContent = message;
  output.hidden = !message;
  output.toggleAttribute('data-error', error);
  if (action) output.append(' ', action, ' ', button('Dismiss', () => notice(''), 'text-button'));
  else if (!error && message) noticeTimer = setTimeout(() => { output.hidden = true; }, 4200);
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
  const fragment = location.hash || sessionStorage.getItem('memeriz-pair') || '';
  const setup = agentRequest(fragment) || projectRequest(fragment);
  const data = await api(setup && app.capture ? '/profiles?capture=1' : '/profiles');
  app.userId = user.id;
  app.view = sessionStorage.getItem('memrize-view-' + user.id) === 'graph' ? 'graph' : 'list';
  app.profiles = data.profiles;
  const previousProfile = sessionStorage.getItem('memrize-profile-' + user.id);
  app.profileId = app.profiles.find(p => p.id === previousProfile)?.id ?? lastChatGPTProfile(app.profiles)?.id ?? app.profiles[0]?.id;
  app.page = 'memories';
  $('#account-email').textContent = user.email;
  $('#auth').hidden = true;
  if (crewRequest(fragment) || setup || pairingRequest(fragment)) {
    // Approval needs the profile picker, never the dashboard's private content.
    app.page = 'approval';
    document.title = 'Connect an agent · memrize.ai';
    $('#connect-page').hidden = false;
    $('#connect-content').textContent = 'To try again, reopen the link from your agent.';
    return agents.checkPairing();
  }
  const target = sessionStorage.getItem('memrize-open-memory');
  sessionStorage.removeItem('memrize-open-memory');
  const connect = sessionStorage.getItem('memrize-connect');
  sessionStorage.removeItem('memrize-connect');
  const [targetProfile, targetMemory] = (target || '').split('.');
  if (targetMemory && app.profiles.some(p => p.id === targetProfile)) {
    app.profileId = targetProfile;
  }
  $('#search').value = '';
  $('#kind-filter').replaceChildren(...options([['', 'All types'], ...profileKinds().map(kind => [kind, kind])]));
  $('#status-filter').replaceChildren(...options([['', 'All statuses'], ...statuses]));
  $('#account-role').textContent = user.role === 'admin' ? 'Administrator' : 'Member';
  $('#avatar').textContent = user.email.slice(0, 2).toUpperCase();
  $('#invite-nav').hidden = user.role !== 'admin';
  $('#connections-nav').hidden = app.hosted && !app.desktop && !app.remote;
  $('#files-view').hidden = backupButton.hidden = !app.files;
  $('#workspace').hidden = false;
  notice('');
  showPage();
  if (connect && (app.directSetup || app.remote) && !targetMemory) agents.create(connect === 'kiro' ? 'kiro' : connect === 'options');
  await refreshList();
  if (targetMemory && targetProfile === app.profileId) await loadMemory(targetMemory);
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
  for (const page of ['teams', 'connections']) {
    const nav = $('#' + page + '-nav');
    if (app.page === page) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
}

function showPage() {
  const memories = app.page === 'memories';
  const helperOnly = app.desktop && !app.remote;
  const pages = {
    memories: [currentProfile()?.name ?? 'Profiles', 'Memories and skills shared with your agents.', 'New memory'],
    connections: ['Agent connections', helperOnly ? 'Share one profile with Codex or Claude Code.'
      : 'Manage access and automatic memory.', helperOnly ? 'Manage access' : 'Connect an agent'],
    teams: ['Teams', 'Share selected work and review activity.'],
  };
  const [title, description, action] = pages[app.page];
  for (const page of Object.keys(pages)) $('#' + page + '-page').hidden = app.page !== page;
  closeActionMenus();
  $('#search').setAttribute('aria-label', 'Search ' + currentProfile()?.name);
  $('#page-title').textContent = title;
  document.title = title + ' · memrize.ai';
  $('#page-description').textContent = description;
  $('#page-action').hidden = !action;
  $('#page-action-label').textContent = action ?? '';
  resetView();
  renderNavigation();
  if (memories) {
    app.connected = null;
    app.connections = [];
    app.expiredSyncAt = app.lastSharedAt = undefined;
    void renderProfileAccess();
  }
}

function resetView() {
  search.clear();
  detailRequest++;
  app.items = [];
  app.fileHits = [];
  $('#back-search').hidden = true;
  app.skillPins = [];
  app.nextOffset = null;
  app.listKey = null;
  app.graphPages = 4;
  app.graphDetail = app.overview = app.drawnOverview = null;
  $('#profile-overview').replaceChildren();
  $('#map-topic').replaceChildren();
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
  $('.list-results').hidden = $('#file-menu').hidden = $('#organizer').hidden = library;
  $('#memory-scope').hidden = !app.files || app.view !== 'list';
  $('#status-filter').options[0].textContent = app.view === 'list' ? 'Current' : 'All statuses';
  showFilters(false);
  updateFilters();
  $('#memories-page').classList.remove('empty-profile');
  // Keep pagination within reach even when the graph fills the screen.
  const more = $('#more');
  if (app.view === 'graph') $('.list-results').append(more);
  else $('#memories-page').append(more);
  more.className = app.view === 'graph' ? 'text-button' : 'button secondary load-more';
  $('#view-menu summary').textContent = json ? 'JSON' : 'List';
  for (const tab of document.querySelectorAll('#view-menu [data-view]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.view === app.view));
    if (tab.dataset.view === app.view) $('#view-menu summary').textContent = tab.textContent;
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

function openFile(resource, fromSearch = false) {
  if ($('#dialog').open) $('#dialog').close();
  app.view = 'files';
  notice('');
  resetView();
  $('#back-search').hidden = !fromSearch;
  void files.show(resource);
}

let accessRequest = 0;
setInterval(() => {
  if (!document.hidden && !$('#workspace').hidden && app.page === 'memories' && !$('#dialog').open) void renderProfileAccess();
}, 60000);

async function renderProfileAccess() {
  const request = ++accessRequest;
  const profile = currentProfile();
  if (!profile || (app.hosted && !app.remote && !app.desktop)) return;
  const heading = $('#page-description');
  try {
    const { connections, expiredSyncAt, lastSharedAt } = await api(`/profiles/${profile.id}/agent-access?health=1`);
    if (request !== accessRequest) return;
    if (app.page !== 'memories' || app.profileId !== profile.id) return;
    const changed = app.connected !== (connections.length > 0) || app.expiredSyncAt !== expiredSyncAt || app.lastSharedAt !== lastSharedAt;
    app.expiredSyncAt = expiredSyncAt;
    app.lastSharedAt = lastSharedAt;
    app.connected = connections.length > 0;
    app.connections = connections;
    const devices = connections.filter(c => c.managedCapture);
    const { state, label } = profileStatus(connections);
    const settings = () => {
      if (!app.capture) return openConnections();
      if (devices.length === 1 && !['off', 'organizer_off'].includes(state)) {
        return agents.manageCapture(profile.id, devices[0].id);
      }
      return organize(undefined, true);
    };
    const total = connections.length;
    const caption = total + (total === 1 ? ' connection' : ' connections');
    const access = expiredSyncAt || state === 'expiring'
      ? button((expiredSyncAt ? 'Sync expired' : label) + ' · Reconnect', () => agents.create('reconnect'),
        'text-button profile-sync', { 'data-state': expiredSyncAt ? 'expired' : state, 'aria-haspopup': 'dialog' })
      : total
      ? button(label + ' · ' + caption, settings, 'text-button profile-sync', {
        'data-state': state, title: 'Automatic memory settings', 'aria-haspopup': 'dialog',
        'aria-label': label + ' · ' + caption + ' for ' + profile.name + ' · Open settings' })
      : button('Connect an agent', () => agents.create(), 'text-button connect-empty', { 'aria-haspopup': 'dialog' });
    const focus = [...heading.children].indexOf(document.activeElement);
    heading.replaceChildren(access);
    if ((expiredSyncAt || state === 'expiring') && total) heading.append(button(caption, settings, 'text-button',
      { 'aria-haspopup': 'dialog', 'aria-label': caption + ' · Open settings' }));
    if (lastSharedAt) heading.append(element('a', { href: '/chatgpt', class: 'text-button' },
      'ChatGPT · Last shared ' + dateShort.format(lastSharedAt)));
    heading.hidden = false;
    const blank = $('#memory-list .empty');
    if (changed && blank && !hasFilters() && $('#memories-page').classList.contains('empty-profile')) blank.replaceWith(emptyProfile());
    if (focus >= 0) heading.children[focus]?.focus({ preventScroll: true });
  } catch {
    if (request === accessRequest && app.page === 'memories' && app.profileId === profile.id) {
      heading.replaceChildren(button('Check agent connections', openConnections, 'text-button'));
    }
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
  if (app.view === 'json') app.view = 'list';
  setMenu(false);
  resetFilters();
  notice('');
  showPage();
  $('#page-title').focus();
  void refreshList();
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

function editorName(label, user = true) {
  if (user && label === $('#account-email').textContent) return 'you';
  const suffix = ' · ' + currentProfile().name;
  return label?.endsWith(suffix) && label.length > suffix.length ? label.slice(0, -suffix.length) : label;
}

function automaticSource(memory) {
  const name = editorName(memory.sourceLabel, false)?.split(' · ')[0];
  return name && !['Agent', 'Conversation'].includes(name) ? name : '';
}

function editStamp(memory) {
  const editor = memory.lastEditor ?? (memory.version === 1 ? memory.sourceLabel : null);
  const who = editorName(editor);
  const minutes = Math.max(0, Math.floor((Date.now() - memory.updatedAt) / 60000));
  const when = minutes < 1 ? 'just now' : minutes < 60 ? minutes + ' min ago' : dateShort.format(memory.updatedAt);
  if (isSyncedHistory(memory)) return ['Saved automatically', automaticSource(memory), when].filter(Boolean).join(' · ');
  return [who ? (memory.version === 1 ? 'Saved by ' : 'Updated by ') + who : 'Updated', when].join(' · ');
}

const mapDetails = ['overview', 'highlights', 'all', 'activity'];
for (const key of mapDetails) {
  $('#map-' + key).addEventListener('click', () => {
    app.graphDetail = key;
    renderList();
  });
}

function graphDetail(memories, filtered) {
  const header = $('.map-header'), picker = $('#map-topic');
  const library = app.fileGraph;
  const count = memories.length + (library ? library.files.length + library.conversations.length : 0);
  const data = app.overview;
  const hasOverview = Boolean(data?.entities.length);
  const hasActivity = Boolean(hasOverview || data?.activity.length || data?.pending || data?.reviewCount);
  header.hidden = filtered;
  $('#map-overview').hidden = !hasOverview;
  $('#map-activity').hidden = !hasActivity;
  $('#map-highlights').hidden = $('#map-all').hidden = hasActivity && !count;
  const fallback = hasOverview ? 'overview' : !count && hasActivity ? 'activity' : 'highlights';
  const previous = app.graphDetail && !$('#map-' + app.graphDetail).hidden && app.graphDetail;
  const detail = filtered ? 'all' : previous || fallback;
  for (const key of mapDetails) $('#map-' + key).setAttribute('aria-pressed', String(detail === key));
  $('#map-all').textContent = 'All items (' + count + (app.nextOffset ? '+' : '') + ')';
  picker.hidden = detail !== 'highlights';
  return detail;
}

function graphRows(memories, query, filtered, detail) {
  const picker = $('#map-topic');
  if (detail === 'all') {
    const library = app.fileGraph;
    picker.value = '';
    return library ? fileNodes(memories, filtered ? library : mapSources(memories, library), query) : memories;
  }
  const overview = mapOverview(memories);
  const topic = picker.value;
  const choices = [...overview.choices.map(key => [key, key]), ...overview.projectChoices];
  picker.hidden = !choices.length;
  picker.replaceChildren(...options([['', 'All topics'], ...choices]));
  if (choices.some(([key]) => key === topic)) picker.value = topic;
  return overview.groups.get(picker.value) ?? overview.rows;
}

$('#map-topic').addEventListener('change', () => renderList());

function showOverview(panel, detail) {
  const data = app.overview, profileId = app.profileId;
  const activity = detail === 'activity';
  const noun = (count, singular) => count + ' ' + singular + (count === 1 ? '' : 's');
  const suggested = data.edges.filter(edge => !edge.confirmed).length;
  $('#list-label').textContent = activity
    ? noun(data.activity.length, 'recent run') + (data.pending ? ' · ' + data.pending + ' in inbox' : '')
    : [noun(data.entities.length, 'subject'), noun(data.edges.length - suggested, 'link')].join(' · ');
  $('#map-hint').textContent = activity
    ? 'Open a memory to see its details and version history.'
    : suggested ? 'Dashed lines show suggested connections. Select a connection to check its sources.'
    : 'Select a subject to see its sources. Suggestions stay out of agent recall until saved.';
  $('#map-hint').hidden = $('#map').hidden = panel.hidden = false;
  $('#more').hidden = $('#memory-list').hidden = $('#map-empty').hidden = true;
  $('.map-stage').hidden = $('#map-groups').hidden = $('.map-footer').hidden = true;
  $('#memories-page').classList.remove('empty-profile');
  map.clear();
  // Keep disclosure and focus state when the file library catches up.
  if (app.drawnOverview === data && panel.dataset.detail === detail) return;
  app.drawnOverview = data;
  panel.dataset.detail = detail;
  panel.replaceChildren(...profileOverview({ ...tools, data, activity, dateLong, loadMemory, organize,
    async updateLink(id, action) {
      if (app.profileId !== profileId) return;
      await api('/profiles/' + profileId + '/organizer', 'POST', { action, id });
      if (app.profileId === profileId) refreshOrganizer();
    },
  }));
}

function emptyProfile() {
  const setup = app.directSetup && app.connected === false && !app.expiredSyncAt && !app.lastSharedAt;
  const blank = empty(setup ? 'Connect your first agent' : 'No memories yet', setup
    ? 'Paste the prompt into your agent and approve its link. Your agent will verify the connection.'
    : 'Memories you and your agents save will appear here.');
  if (setup) blank.append(agents.prompt(), button('Other setup options', () => agents.create(true), 'text-button'));
  blank.append(button('Import history', () => importHistory.click(), 'text-button', { 'aria-haspopup': 'dialog' }));
  return blank;
}

function renderList(complete = true, loading = false) {
  const list = $('#memory-list');
  list.setAttribute('aria-busy', String(loading));
  const focusedRow = document.activeElement.closest('.memory-list button')?.id;
  const query = $('#search').value.trim();
  const filtered = hasFilters();
  const skills = skillRows(app.skillPins, query);
  let rows = [...skills, ...app.items];
  if (!query && skills.length) rows.sort((a, b) => b.updatedAt - a.updatedAt);
  const graph = app.view === 'graph';
  if (!graph && query && app.fileHits.length) rows.splice(Math.min(rows.length, 3), 0, ...app.fileHits);
  const hasItems = rows.length || (graph && !filtered && (app.fileGraph?.files.length || app.fileGraph?.conversations.length));
  const panel = $('#profile-overview');
  const detail = graph && graphDetail(rows, filtered);
  if (detail === 'overview' || detail === 'activity') return showOverview(panel, detail);
  panel.hidden = true;
  panel.replaceChildren();
  app.drawnOverview = null;
  if (graph) rows = graphRows(rows, query, filtered, detail);
  const visible = graph ? rows : rows.slice(0, app.visibleCount);
  const retiredOnly = !graph && !filtered && !hasItems && app.hasRetired;
  $('#memories-page').classList.toggle('empty-profile', complete && !loading && !filtered && !hasItems && !retiredOnly);
  const more = rows.length > visible.length || app.nextOffset !== null;
  if (app.fileHits.length === 20) list.setAttribute('aria-label', 'Showing the top 20 matching files and messages');
  else list.removeAttribute('aria-label');
  const unit = skills.length || visible.some(row => row.resource)
    ? (visible.length === 1 ? 'item' : 'items') : (visible.length === 1 ? 'memory' : 'memories');
  $('#list-label').textContent = !graph && !filtered
    ? `Recent ${unit === 'memory' || unit === 'memories' ? 'memories' : 'items'} · ${visible.length}${more ? '+' : ''}`
    : `${visible.length}${more ? '+' : ''} ${unit}`;
  $('#more').hidden = !more;
  const draw = graph && Boolean(rows.length || (!filtered && hasItems));
  $('#map').hidden = $('#map-hint').hidden = !draw;
  list.hidden = draw;
  if (draw) {
    $('#map-empty').hidden = Boolean(rows.length);
    const highlights = detail === 'highlights';
    $('.map-stage').hidden = highlights || !rows.length;
    $('#map-groups').hidden = !highlights || !rows.length;
    $('.map-footer').hidden = !rows.length;
    $('.map-tools').hidden = highlights;
    if (!rows.length) {
      map.clear();
      $('#map-hint').hidden = true;
      return;
    }
    const viewKey = JSON.stringify([app.listKey, highlights, $('#map-topic').value]);
    map.show(rows.map(row => row.kind === 'Skill' ? { ...row, id: 'skill-' + row.title } : row), viewKey, highlights);
    $('#list-label').textContent += ' · ' + map.links + (map.links === 1 ? ' link' : ' links');
    $('#map-hint').textContent = highlights
      ? $('#map-topic').value === 'Projects' || $('#map-topic').value.startsWith('project-')
        ? 'Projects include linked memories and titles that mention the project. Branches show confirmed links.'
        : 'Branches show confirmed links. Open a memory to edit it or use All items to pan and zoom.'
      : rows.length > 80
      ? 'Zoom in to see more titles. Larger points reflect pins, connections and recent edits.'
      : rows.some(row => row.resource)
      ? 'Select an item to see details and links.'
      : map.links
      ? 'Larger points reflect pins, connections and recent edits. Select a memory to view or edit it.'
      : 'Select a memory to edit it or add a link.';
    return;
  }
  map.clear();
  if (!rows.length) {
    if (loading) {
      $('#list-label').textContent = query ? 'Searching…' : 'Loading…';
      list.replaceChildren();
      return;
    }
    if (!complete) {
      $('#list-label').textContent = 'Unable to load memories';
      list.replaceChildren(button('Try again', () => void refreshList()));
      return;
    }
    const blank = more ? empty('No matches yet', 'Load more to check the remaining memories.')
      : retiredOnly ? empty('No current memories', 'Use Filters to see archived or superseded memories.')
      : filtered ? empty('No matches', 'Try a different search or clear your filters.') : emptyProfile();
    list.replaceChildren(blank);
    if (focusedRow) $('#page-action').focus();
    return;
  }
  list.replaceChildren(...visible.map(row => {
    if (row.resource) return element('div', { class: 'memory-entry' },
      element('button', { type: 'button', class: 'memory-row', click: () => openFile(row.resource, true),
        id: 'result-' + row.id + '-' + (row.messageId ?? '') },
      element('span', { class: 'row-title' }, row.title),
      ...(!sameCaption(row.title, row.preview) ? [element('span', { class: 'row-preview' }, row.preview)] : []),
      element('span', { class: 'row-meta' }, badge(row.kind), row.location ?? '')));
    const badges = element('span', { class: 'row-badges' }, badge(row.kind));
    if (row.status && row.status !== 'active') badges.append(element('span', { class: 'badge', 'data-status': row.status }, statuses.get(row.status)));
    const skill = row.kind === 'Skill';
    const item = element('button', {
      type: 'button', id: skill ? 'skill-' + row.title : 'memory-' + row.id, class: 'memory-row', 'aria-haspopup': 'dialog',
      click: () => skill ? void loadSkill(row.versions, row.selected) : void loadMemory(row.id),
    }, element('span', { class: 'row-title' }, row.title));
    if (!skill && !sameCaption(row.title, row.preview)) item.append(element('span', { class: 'row-preview' }, row.preview));
    const stamp = skill
      ? `${row.versions.length} ${row.versions.length === 1 ? 'version' : 'versions'} · ${dateShort.format(row.updatedAt)}`
      : editStamp(row);
    item.append(element('span', { class: 'row-meta' }, badges,
      element('time', { class: 'row-date', datetime: new Date(row.updatedAt).toISOString(), title: dateLong.format(row.updatedAt) }, stamp)));
    const entry = element('div', { class: 'memory-entry' }, item);
    if (!skill) {
      const shortcut = (symbol, label, open) => button(icon(symbol), () => loadMemory(row.id, open), 'icon-button', {
        id: symbol + '-' + row.id, title: label, 'aria-label': label + ' ' + row.title, 'aria-haspopup': 'dialog',
      });
      entry.append(element('div', { class: 'row-actions' },
        shortcut('edit', 'Edit', memoryEditor), shortcut('trash', 'Forget', profiles.remove)));
    }
    return entry;
  }));
  if (focusedRow) (document.getElementById(focusedRow) ?? $('#search')).focus({ preventScroll: true });
}

function profileGraph() {
  return memoryGraph({ profile: currentProfile(), api, element, field, select, button, dialog, loadMemory, showMemory,
    refresh: () => refreshList({ preserveCount: true }) });
}

function showMemory(memory, trail = []) {
  const graph = profileGraph();
  const { panel, statusControl } = graph.details(memory, trail);
  const profile = currentProfile();
  const returnToMemory = () => showMemory(memory, trail);
  const action = (symbol, label, click, style) => {
    const control = button(label, click, style);
    control.prepend(icon(symbol));
    return control;
  };
  const more = element('details', { class: 'action-menu memory-menu' },
    element('summary', { class: 'button secondary', 'aria-label': 'More actions', title: 'More actions' }, icon('more')),
    element('div', { class: 'action-options', role: 'group', 'aria-label': 'Memory actions' },
      action('link', 'Link a memory', () => graph.pick(memory)),
      action('graph', 'View graph', () => graph.graph(memory)),
      action('history', 'History', () => showHistory(memory.id)),
      ...(!app.hosted || app.remote || app.desktop ? [action('recall', 'Test recall', () => testRecall(memory))] : [])));
  const copy = action('copy', 'Copy for chat', async event => {
    const note = sameCaption(memory.title, memory.body) ? memory.body : memory.title + '\n\n' + memory.body;
    const trigger = event.currentTarget;
    try {
      await navigator.clipboard.writeText(note);
      trigger.replaceChildren(icon('check'), 'Copied');
    } catch {
      if (trigger.isConnected) dialog({ title: 'Copy this memory', controls: [copyField('Memory to share in chat', note, true, 'Copy memory')] });
    }
  }, 'quiet');
  more.querySelector('.action-options').prepend(copy);
  copy.setAttribute('aria-live', 'polite');
  const byline = element('div', { class: 'memory-byline' }, memoryProvenance(memory));
  if (memory.correction) {
    const correction = memory.correction;
    const undo = button('Undo update', async () => {
      undo.disabled = true;
      try {
        await api('/profiles/' + profile.id + '/organizer', 'POST', { action: 'undoActivity', id: correction.id });
        if (undo.isConnected) $('#dialog').close();
        if (app.profileId !== profile.id) return;
        await refreshList({ preserveCount: true });
        notice('Previous memory restored.');
      } catch (error) {
        if (undo.isConnected) {
          $('#dialog-error').textContent = error.message;
          $('#dialog-error').hidden = false;
          undo.disabled = false;
        }
      }
    }, 'text-button');
    byline.append(element('div', { class: 'previous-value' },
      element('span', {}, 'Previously “' + correction.previousTitle + '”'), undo));
  } else if (memory.autoReceipt && memory.version === 1) {
    byline.append(button('Undo save', async event => {
      const trigger = event.currentTarget;
      trigger.disabled = true;
      try {
        await api('/profiles/' + profile.id + '/auto-save/' + memory.id + '/undo', 'POST', { receipt: memory.autoReceipt });
        if (trigger.isConnected) $('#dialog').close();
        if (app.profileId !== profile.id) return;
        await refreshList();
        notice('Save undone.');
      } catch (err) { notice(err.message, true); }
      finally { trigger.disabled = false; }
    }, 'text-button'));
  }
  const meta = element('span', { class: 'memory-context' }, profile.name + ' · ' + memory.kind, statusControl);
  if (trail.length) {
    const back = graph.back(trail);
    back.className = 'button quiet';
    back.prepend(icon('back'));
    meta.prepend(back);
  }
  dialog({
    title: sameCaption(memory.title, memory.body) ? 'Memory' : memory.title, description: meta, dismiss: false,
    controls: [memoryBody(memory.body), byline, panel, ...(app.files ? [files.sources(memory.id, app.fileGraph)] : [])],
    extra: [element('div', { class: 'memory-actions' },
      action('trash', 'Forget', () => profiles.remove(memory, returnToMemory), 'quiet delete-button'),
      more, action('edit', 'Edit', () => memoryEditor(memory, returnToMemory), 'primary'))],
  });
}

function memoryProvenance(memory) {
  const source = editorName(memory.sourceLabel, memory.source === 'user');
  const stamp = (action, who, when) => element('p', {},
    who ? action + ' by ' + who + ' · ' : action + ' · ',
    element('time', { datetime: new Date(when).toISOString() }, dateLong.format(when)));
  const synced = isSyncedHistory({ ...memory, version: 1 });
  const details = element('div', { class: 'meta' }, stamp(synced ? 'Automatically saved' : 'Created',
    synced ? automaticSource(memory) : source, memory.createdAt));
  if (memory.version > 1) details.append(stamp('Updated', editorName(memory.lastEditor), memory.updatedAt));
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
            const source = activeDialog;
            await api(path, 'POST', { version: current.version, restore: version.version });
            await refreshList();
            if (activeDialog === source && $('#dialog').open) await loadMemory(id);
            notice('Version restored.');
          } });
      }));
      return entry;
    });
    dialog({ title: 'Version history', description: 'Current version and up to 10 earlier edits.', controls: entries,
      extra: [button('Back to memory', () => loadMemory(id))], dismiss: false });
  } catch (error) { notice(error.message, true); }
}

async function testRecall(memory, connection = null, sample = false) {
  const profile = app.profiles.find(p => p.id === (connection?.profileId ?? app.profileId));
  const path = `/profiles/${profile.id}/agent-access?receipt=${memory.id}`;
  const previous = activeDialog;
  try {
    const { connections } = await api(path);
    if (previous !== activeDialog || !$('#dialog').open) return;
    const recipients = connection ? connections.filter(c => c.id === connection.id) : connections;
    if (!recipients.length) {
      dialog({ title: 'Test agent recall', description: `Connect an agent to ${profile.name} to test a memory.`,
        extra: [button('Connect an agent', agents.create)] });
      return;
    }
    const agent = connection?.label ?? 'an agent connected to ' + profile.name;
    const baseline = new Map(recipients.map(c => [c.id, c]));
    const prompt = sample
      ? 'Use ' + (connection?.client === 'kiro' ? 'memory_recall' : 'Memrize search_memory') +
        ' with this exact query and report the result. ' + memory.question
      : recallTestPrompt(memory.id, profile.name);
    const status = element('p', { role: 'status', class: 'muted' }, 'Waiting for ' + agent + '…');
    const checkButton = button('Check result', () => check(true));
    checkButton.hidden = true;
    dialog({ title: sample ? 'Test memory' : 'Test agent recall',
      description: connection?.client === 'kiro'
        ? 'Paste this into a new chat with the linked Crew member outside a project. Check the Memrize source in the reply.'
        : `Paste this ${sample ? 'question' : 'prompt'} into ${agent}.${agent === 'ChatGPT' ? ' Keep the shared tab open.' : ''}`,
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
          return prior && (c.openReceipt > prior.openReceipt || (sample && c.sampleReceipt > prior.sampleReceipt)
            || (c.lastLookupId === memory.id && c.lastLookupAt > (prior.lastLookupAt ?? 0))
            || (sample && c.sampleSearchId === memory.id && c.sampleSearchAt > (prior.sampleSearchAt ?? 0)));
        });
        if (verified) {
          done = true;
          checkButton.hidden = true;
          status.textContent = sample ? `${verified.label} verified access to ${profile.name}.` : `Verified · ${verified.label} opened this memory in ${profile.name}.`;
          current.cleanup();
        } else if (manual) status.textContent = sample ? 'No matching search from this agent yet.' : 'No new lookup for this memory yet.';
      } catch (error) { if (activeDialog === current) { checkButton.hidden = false; status.textContent = error.message; } }
      finally { polling = false; }
    }
    const resume = () => void check();
    const timer = setInterval(() => {
      if (Date.now() < deadline) return resume();
      clearInterval(timer);
      if (sample && !done) {
        current.cleanup();
        status.textContent = 'This check expired. Start a new check to try again.';
        return;
      }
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
    const sample = await api(`/profiles/${connection.profileId}/recall-sample`, 'POST', { connectionId: connection.id });
    if (current !== activeDialog || !$('#dialog').open) return;
    await testRecall(sample, connection, true);
  } catch (error) {
    if (current === activeDialog && $('#dialog').open) {
      dialog({ title: 'Test memory', description: error.message, extra: [button('Try again', () => startMemoryTest(connection))] });
    }
  }
}

async function loadMemory(memoryId, open = showMemory) {
  const request = ++detailRequest;
  // Search and review results open inside the current dialog. Ignore a late
  // response if the user already dismissed it or moved to a different task.
  const source = activeDialog;
  const current = () => request === detailRequest && app.page === 'memories' && source === activeDialog
    && Boolean(source) === $('#dialog').open;
  try {
    const { memory, correction } = await api(`${memoriesPath()}/${memoryId}?actions=1`);
    if (current()) open(correction ? { ...memory, correction } : memory);
  } catch (error) {
    if (!current()) return;
    if (!source) return notice(error.message, true);
    $('#dialog-error').textContent = error.message;
    $('#dialog-error').hidden = false;
  }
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
    if (app.page === 'connections') void agents.refresh();
  }, 150);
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

function memoryEditor(memory, cancel) {
  const profileId = app.profileId;
  const textArea = element('textarea', { name: 'body', required: '', maxlength: '4000', placeholder: 'What should the agent remember?' });
  textArea.value = memory?.body ?? '';
  const available = memory ? kinds : profileKinds();
  const kind = select('kind', available.map(k => [k, k]), memory?.kind || $('#kind-filter').value);
  const memoryField = field('Memory', textArea);
  const automatic = automaticHistoryTitle(memory) || isSyncedHistory(memory);
  const title = input('title', automatic ? '' : memory.title, { maxlength: '120', autocomplete: 'off' });
  title.required = false;
  const titleField = field('Title (optional)', title);
  const generated = body => memory && memory.body === body && automatic && memory.title !== titleFromBody(memory.body)
    ? memory.title : historyTitle(body);
  function suggestTitle() { title.placeholder = generated(textArea.value) || 'Generated from your memory'; }
  suggestTitle();
  textArea.addEventListener('input', suggestTitle);
  const kindField = field('Type', kind);
  const skill = !memory && app.skills && skillEditor(profileId, update);
  const controls = () => kind.value === 'Skill'
    ? [kindField, ...skill.controls()]
    : [memoryField, element('div', { class: 'memory-fields' }, titleField, kindField)];
  function update() {
    $('#dialog-content').replaceChildren(...controls());
    $('#dialog-submit').textContent = kind.value === 'Skill' ? 'Publish skill' : 'Save memory';
    if (kind.value === 'Skill') skill.focus();
    else textArea.focus();
  }
  kind.addEventListener('change', update);
  dialog({
    title: memory ? 'Edit memory' : 'New memory', description: `Profile · ${currentProfile().name}`,
    controls: controls(), cancel,
    action: kind.value === 'Skill' ? 'Publish skill' : 'Save memory',
    submit: async values => {
      if (kind.value === 'Skill') return skill.publish();
      if (!values.body.trim()) {
        textArea.focus();
        throw new Error('Enter a memory before saving.');
      }
      values.title = values.title.trim() || generated(values.body);
      if (memory) await api(memoriesPath(profileId) + '/' + memory.id, 'PATCH', { ...values, version: memory.version });
      else await api(memoriesPath(profileId), 'POST', values);
      if (app.profileId !== profileId || app.page !== 'memories') return;
      if (!memory) resetFilters();
      await refreshList({ preserveCount: !!memory });
      if (app.profileId === profileId && app.page === 'memories') notice('Memory saved.');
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
    agents.clear();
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
const sourcesButton = $('#sync-sources');
$('#settings').addEventListener('click', () => {
  dialog({ title: 'Settings', description: currentProfile().name, controls: [element('div', { class: 'settings-list' },
    button('Automatic memory', () => organize(undefined, true)), button('Memory health', discover.health),
    ...(app.files ? [sourcesButton] : []), button('Manage profiles', profiles.manage))] });
});
for (const tab of document.querySelectorAll('#view-menu [data-view]')) {
  tab.addEventListener('click', () => changeView(tab.dataset.view));
}
// The same disclosure behavior for the workspace toolbar and memory actions.
function closeActionMenus(except) {
  for (const menu of document.querySelectorAll('.action-menu[open]')) {
    if (menu === except) continue;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus({ preventScroll: true });
    menu.open = false;
  }
}
// Return focus before a menu item opens a dialog, so closing it restores the visible trigger.
document.addEventListener('click', event => closeActionMenus(event.target.closest('.action-menu > summary')?.parentElement), true);
document.addEventListener('focusin', event => closeActionMenus(event.target.closest('.action-menu')));
for (const menu of document.querySelectorAll('.list-tools .action-menu')) {
  menu.addEventListener('toggle', () => {
    if (menu.open) menu.querySelector('.action-options').scrollIntoView({ block: 'nearest' });
  });
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const menu = document.querySelector('.action-menu[open]');
  if (!menu) return;
  event.preventDefault();
  closeActionMenus();
});
$('#new-profile').addEventListener('click', newProfile);
$('#manage-profiles').addEventListener('click', profiles.manage);
$('#trash-nav').addEventListener('click', profiles.trash);
$('#invite-nav').addEventListener('click', inviteUser);
$('#page-action').addEventListener('click', () => {
  if (app.page === 'memories' && app.view === 'files') return files.upload();
  if (app.page === 'memories') return memoryEditor();
  return agents.create();
});
function openConnections() {
  detailRequest += 1;
  app.page = 'connections';
  setMenu(false);
  notice('');
  showPage();
  $('#page-title').focus();
  agents.clear();
  void agents.refresh();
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
sourcesButton.addEventListener('click', () => {
  const cleanup = sourceDialog({ ...tools, openFile, refreshList });
  activeDialog.cleanup = cleanup;
});
$('#back-search').addEventListener('click', () => { changeView('list'); $('#search').focus(); });
$('#search-shortcut').textContent = /Mac|iPhone|iPad/u.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
function refreshOrganizer() {
  if (app.page !== 'memories') return;
  void renderProfileAccess();
  void refreshList({ preserveCount: true });
}
function organize(focusId, settingsOnly = false) {
  const profileId = app.profileId;
  const view = (expanded = false) => organizerDialog({ ...tools, dateLong, refresh: refreshOrganizer,
    focusId, settingsOnly, expanded, health: discover.health,
    title: text => { $('#dialog-title').textContent = text; },
    devices: () => app.connections.filter(c => c.managedCapture), manage: id => agents.manageCapture(profileId, id),
    access: () => { $('#dialog').close(); openConnections(); },
    trash: profiles.trash, expiredSyncAt: app.expiredSyncAt, reconnect: () => agents.create('reconnect'),
    connect: app.connected === false ? () => agents.create() : null, loadMemory: id => {
      const scroll = $('#dialog').scrollTop;
      const earlier = !!$('.organizer-recent details[open]');
      void loadMemory(id, memory => {
        showMemory(memory);
        activeDialog.returnTo = async () => {
          if (app.profileId !== profileId || app.page !== 'memories') return;
          focusId = undefined;
          settingsOnly = false;
          await view(earlier);
          if (app.profileId !== profileId || !$('.organizer-recent')) return;
          $('#dialog').scrollTop = scroll;
          $('.organizer-recent [data-note="' + id + '"]')?.focus({ preventScroll: true });
        };
      });
    } });
  return view();
}
$('#projects').addEventListener('click', () => openProjects({ ...tools, loadMemory, refreshList }));
$('#organizer').addEventListener('click', () => organize());
document.addEventListener('keydown', event => {
  if (currentProfile() && !$('#workspace').hidden && !$('#dialog').open
      && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (app.page !== 'memories') changeProfile(app.profileId);
    changeView('list');
    setMenu(false);
    $('#search').focus();
    $('#search').select();
  }
});
async function initialize() {
  if (location.pathname === '/connect') {
    // Preserve the request on our origin before any redirect to sign-in.
    if (!location.hash && document.body.hasAttribute('data-direct-setup')) return agents.start();
    if (!location.hash) sessionStorage.setItem('memrize-connect', '1');
    if (location.hash === '#kiro-crew') sessionStorage.setItem('memrize-connect', 'kiro');
    if (crewRequest(location.hash) || agentRequest(location.hash) || projectRequest(location.hash) || pairingRequest(location.hash)) sessionStorage.setItem('memeriz-pair', location.hash);
    const memory = /^#memory=([a-f0-9-]{36}\.[a-f0-9-]{36})$/u.exec(location.hash);
    if (memory) sessionStorage.setItem('memrize-open-memory', memory[1]);
    location.replace('/app');
    return;
  }
  try {
    ({ hosted: app.hosted, desktop: app.desktop, remote: app.remote, directSetup: app.directSetup,
      capture: app.capture, captureModel: app.captureModel, skills: app.skills, files: app.files } = await api('/config'));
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
  if (location.pathname === '/connect') { void initialize(); return; }
  if (crewRequest(location.hash) || agentRequest(location.hash) || projectRequest(location.hash) || (app.remote && pairingRequest(location.hash))) { void agents.checkPairing(); return; }
  const nextInvite = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (!app.hosted && nextInvite && nextInvite !== invitation) {
    invitation = nextInvite;
    void initialize();
  }
});
