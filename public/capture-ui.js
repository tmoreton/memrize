import { button, dateLong, dialog, element as el, select } from './ui.js';
import { allThreads, captureHealth, hasThreads, providers, validSelection } from './capture-scope.js';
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
  const files = check('Also share all profile files and conversations for reading and editing', false, { name: 'shareFiles' });
  const login = check('Resume capture at computer sign-in on supported systems', true, { name: 'resumeAtLogin' });
  const summary = el('summary', {});
  const customize = el('details', { class: 'capture-customize' }, summary, scope.panel);
  function summarize() {
    try {
      const selected = scope.value();
      summary.textContent = providers.filter(p => hasThreads(selected[p])).map(p => {
        const { projects, projectless } = selected[p];
        const label = projects === 'all' ? 'all current and future projects'
          : projects.length ? projects.length + ' selected project' + (projects.length > 1 ? 's' : '') : '';
        return p + ' · ' + [label, projectless && 'projectless chats'].filter(Boolean).join(' and ');
      }).join(' / ');
      if (providers.every(p => selected[p].projects === 'all' && selected[p].projectless)) {
        summary.textContent = 'Codex and Claude Code · All current and future projects and projectless chats';
      }
    } catch { summary.textContent = 'Choose chats to capture'; }
  }
  scope.panel.addEventListener('change', summarize);
  summarize();
  const details = el('div', { class: 'capture-options' },
    customize, history.label, login.label, files.label,
    hint('Sync sends your filtered messages and project labels. It skips agent replies, tool output and attachments. Filters can miss private details.'),
    hint(modelDisclosure(model)));
  const option = (input, title, description) => el('label', { class: 'capture-access' }, input,
    el('span', {}, el('strong', {}, title), el('span', { class: 'muted' }, description)));
  const panel = el('div', { class: 'capture-approval' },
    option(full, 'Memories + automatic capture', 'Read, save and edit memories in this profile. Extract facts from selected chats. Clear corrections can replace an earlier automatic note. You can undo these changes.'),
    option(lower, 'Lower access', 'Choose memory permissions. No files or history sync.'),
    details, lowerAccess);
  function update() {
    lowerAccess.hidden = full.checked;
    details.hidden = !full.checked;
  }
  full.addEventListener('change', update);
  lower.addEventListener('change', update);
  update();
  return { panel, value() {
    if (!full.checked) return;
    try {
      return { projects, scope: scope.value(), includeExisting: history.input.checked, files: files.input.checked,
        resumeAtLogin: login.input.checked, organizer: true, model: true };
    } catch (error) {
      customize.open = true;
      throw error;
    }
  } };
}

export function syncStatus(data) {
  const health = captureHealth(data);
  return { paused: 'Capture paused', files_off: 'Capture stopped · File access is off',
    organizer_off: 'Capture stopped · Organizer is off', starting: 'Waiting for the Inbox sync helper',
    stale: 'No recent sync · Ask the agent to resume capture on its computer',
    model_retry: 'Model unavailable · Inbox messages will retry', retrying: 'Sync interrupted · Retrying',
    active: 'Inbox sync active' }[health.state];
}

export function captureDialog({ data, activity, name, update, refresh, organize }) {
  const { report, paused } = data;
  const { recent, pending, lastRun } = activity;
  const status = el('div', { class: 'capture-status' }, el('strong', {}, syncStatus(data)),
    ...(report ? [hint('Last check · ' + dateLong.format(report.at))] : []));
  const health = captureHealth(data);
  if (health.updateAvailable) status.append(hint('A newer helper is available. Ask your agent to update capture.'));
  else if (health.resumeAtLogin && health.lastCheckAt) status.append(hint(health.loginInstalled
    ? 'Resumes at computer sign-in.' : 'Sign-in startup unavailable. Ask your agent to resume capture after a restart.'));
  if (report && (paused || report.revision === data.revision)) status.append(el('details', { class: 'detail-help' },
    el('summary', {}, 'Sync details'), hint([
    report.queued + ' sent to Inbox', report.withheld + ' withheld for privacy or length',
    report.duplicates + ' already seen', report.baseline + ' older messages skipped',
    report.excluded + ' sessions outside scope', report.ignored + ' unreadable or unsupported sessions',
  ].join(' · '))));
  const results = el('section', { class: 'capture-status' }, el('strong', {}, 'Profile activity'),
    ...(pending ? [hint(pending + ' in the inbox for automatic processing')] : []),
    ...(lastRun ? [hint('Last run · ' + lastRun.added + ' saved from ' + lastRun.processed + ' messages')] : []),
    ...(recent.length ? [el('div', {}, 'Recently saved · ' + recent.slice(0, 3).map(m => m.title).join(', '))] : []),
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
