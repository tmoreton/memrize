import { button, dateLong, dialog, element as el, select } from './ui.js';
import { allThreads, hasThreads, providers, validSelection } from './capture-scope.js';
import { modelDisclosure } from './setup.js';

const hint = text => el('p', { class: 'muted' }, text);
function check(label, checked, attrs = {}) {
  const input = el('input', { type: 'checkbox', ...attrs });
  input.checked = checked;
  return { input, label: el('label', { class: 'capture-choice' }, input, label) };
}

export function captureScope(projects, scope = allThreads()) {
  const panel = el('div', { class: 'capture-grid' });
  const readers = {};
  for (const provider of providers) {
    const current = scope[provider];
    const list = projects.filter(p => p.provider === provider).sort((a, b) => a.name.localeCompare(b.name));
    const enabled = check(provider, hasThreads(current));
    const mode = select('', [['all', 'All projects'], ['selected', 'Selected projects'], ['none', 'No projects']],
      current.projects === 'all' ? 'all' : current.projects.length ? 'selected' : 'none');
    mode.setAttribute('aria-label', provider + ' projects');
    const projectless = check('Projectless chats', current.projectless, { 'aria-label': provider + ' projectless chats' });
    const choices = list.map(({ id, name }) => {
      const duplicate = list.some(p => p.id !== id && p.name === name);
      return check(duplicate ? name + ' · ' + id.slice(0, 6) : name,
        Array.isArray(current.projects) && current.projects.includes(id), { value: id });
    });
    const items = el('div', { class: 'capture-projects', role: 'group', 'aria-label': provider + ' project list' },
      ...(choices.length ? choices.map(c => c.label) : [hint('No projects detected yet.')]));
    const options = el('div', {}, el('div', { class: 'dialog-field' }, mode), items, projectless.label);
    function update() {
      options.hidden = !enabled.input.checked;
      items.hidden = mode.value !== 'selected';
    }
    enabled.input.addEventListener('change', update);
    mode.addEventListener('change', update);
    update();
    panel.append(el('section', { class: 'capture-provider' }, enabled.label, options));
    readers[provider] = () => {
      if (!enabled.input.checked) return { projects: [], projectless: false };
      const selected = mode.value === 'selected' ? choices.filter(c => c.input.checked).map(c => c.input.value) : [];
      if (mode.value === 'selected' && !selected.length) throw new Error('Select a ' + provider + ' project or choose No projects.');
      return { projects: mode.value === 'all' ? 'all' : selected, projectless: projectless.input.checked };
    };
  }
  function value() {
    const next = Object.fromEntries(providers.map(p => [p, readers[p]()]));
    if (!validSelection(next, projects)) throw new Error('Choose at least one project or projectless chats.');
    return next;
  }
  return { panel, value };
}

export function captureApproval(projects, model, lowerAccess) {
  const full = el('input', { type: 'radio', name: 'level', value: 'full', checked: '' });
  const lower = el('input', { type: 'radio', name: 'level', value: 'lower' });
  const scope = captureScope(projects);
  const history = check('Include older messages', true, { name: 'includeExisting' });
  const details = el('div', { class: 'capture-options' },
    el('strong', {}, 'Capture on the agent’s computer'), scope.panel, history.label,
    hint('All projects includes future projects. Inbox sync sends filtered user messages and project labels. It skips replies, tool output and attachments. Filters can miss private information.'),
    hint(modelDisclosure(model)));
  const option = (input, title, description) => el('label', { class: 'capture-access' }, input,
    el('span', {}, el('strong', {}, title), el('span', { class: 'muted' }, description)));
  const panel = el('div', { class: 'capture-approval' },
    option(full, 'Full access + automatic capture', 'Look up, save and edit memories. Read and write files and conversations across this profile.'),
    option(lower, 'Lower access', 'Choose memory permissions. No file access or history sync.'),
    details, lowerAccess);
  function update() {
    lowerAccess.hidden = full.checked;
    details.hidden = !full.checked;
  }
  full.addEventListener('change', update);
  lower.addEventListener('change', update);
  update();
  return { panel, value: () => full.checked ? {
    projects, scope: scope.value(), includeExisting: history.input.checked, files: true, organizer: true, model: true,
  } : undefined };
}

export function syncStatus(data) {
  if (data.paused) return 'Capture paused';
  if (!data.files) return 'Capture stopped · File access is off';
  if (!data.organizer) return 'Capture stopped · Organizer is off';
  if (!data.report || data.report.revision !== data.revision) return 'Waiting for the Inbox sync helper';
  if (Date.now() - data.report.at > 10 * 60000) return 'No recent sync · Rerun the installer continuation on the agent’s computer';
  if (data.report.issue) return { model: 'Model unavailable · Inbox messages will retry',
    review: 'Review pending suggestions to make room in the Inbox', sync: 'Sync interrupted · Retrying' }[data.report.issue];
  return 'Inbox sync active';
}

export function captureDialog({ data, activity, name, update, refresh, organize }) {
  const { report, paused } = data;
  const { recent, suggestions, pending, lastRun } = activity;
  const status = el('div', { class: 'capture-status' }, el('strong', {}, syncStatus(data)),
    ...(report ? [hint('Last check · ' + dateLong.format(report.at))] : []));
  if (report && (paused || report.revision === data.revision)) status.append(hint([
    report.queued + ' sent to Inbox', report.withheld + ' withheld for privacy or length',
    report.duplicates + ' already seen', report.baseline + ' older messages skipped',
    report.excluded + ' sessions outside scope', report.ignored + ' unreadable or unsupported sessions',
  ].join(' · ')));
  const results = el('section', { class: 'capture-status' }, el('strong', {}, 'Profile activity'),
    hint(pending + ' waiting in Inbox · ' + suggestions.length + ' queued for review'),
    ...(lastRun ? [hint('Last run · ' + [lastRun.added + ' saved', lastRun.skipped + ' skipped',
      lastRun.duplicates + ' duplicates', (lastRun.proposed ?? 0) + ' queued for review'].join(' · '))] : []),
    ...(lastRun?.skipped ? [hint('Skipped messages were filtered or had no lasting fact to save.')] : []),
    ...(recent.length ? [el('div', {}, 'Recently saved · ' + recent.slice(0, 3).map(m => m.title).join(', '))] : []),
    ...(suggestions.length ? [el('div', {}, 'Review · ' + suggestions.slice(0, 3).map(s => s.title).join(', '))] : []),
    el('div', { class: 'connection-actions' }, button('Open Organizer', organize), button('Refresh', refresh, 'text-button')));
  const scope = captureScope(data.projects, data.scope);
  const history = check('Include older messages in this scope', false);
  const change = button('Change scope', () => {
    dialog({ title: 'Change capture scope', description: name,
      controls: [scope.panel, history.label, hint('By default, changes apply to new messages. Saved memories and queued items stay in this profile.')],
      action: 'Save scope', submit: () => update({ paused, scope: scope.value(), includeExisting: history.input.checked }) });
  });
  const scopeSummary = providers.filter(p => hasThreads(data.scope[p])).map(p => {
    const choice = data.scope[p];
    const names = choice.projects === 'all' ? ['All projects'] : data.projects.filter(item =>
      item.provider === p && choice.projects.includes(item.id)).map(item => item.name);
    if (choice.projectless) names.push('Projectless chats');
    return hint(p + ' · ' + names.join(', '));
  });
  dialog({ title: 'Automatic capture', description: name,
    controls: [status, el('section', { class: 'capture-status' }, el('strong', {}, 'Capture scope'), ...scopeSummary,
      hint(paused && !data.since ? 'Resuming will include older messages in this scope.'
        : 'Pausing stops new captures. The Organizer can still process queued messages. Resume starts with new messages.')), results],
    extra: [change], action: paused ? 'Resume capture' : 'Pause capture',
    submit: () => update({ paused: !paused, scope: data.scope }) });
}
