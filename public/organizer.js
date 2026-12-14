// A suggestion identifies a server-side snapshot. Approval sends only its ID,
// never editable text or relationship endpoints supplied by the browser.
const actions = {
  save: ['New memory', 'Save memory'],
  duplicate: ['Possible duplicate', 'Save separately', 'Already saved'],
  archive: ['Possible clutter', 'Archive memory'],
  supersedes: ['Proposed correction', 'Replace earlier memory', 'Replaces this earlier memory'],
  contradicts: ['Possible conflict', 'Flag conflict', 'Conflicts with'],
  related_to: ['Possible connection', 'Link memories', 'Related to'],
  part_of: ['Project connection', 'Link to project', 'Part of'],
};

const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
const schedule = data => data.scheduled ? 'Runs nightly' : 'Run manually';

export function organizerDialog({ api, element: el, button, field, select, dialog, currentProfile, dateLong, refresh, loadMemory }) {
  const { id, name } = currentProfile();
  const path = '/profiles/' + id + '/organizer';
  const status = el('div', { role: 'status', tabindex: '-1', class: 'organizer-status' });
  const panel = el('fieldset', { class: 'organizer', 'aria-label': 'Memory organizer' });
  const active = () => currentProfile()?.id === id && panel.closest('dialog')?.open;
  const hint = text => el('p', { class: 'muted' }, text);
  const group = (...children) => el('div', { class: 'review-actions' }, ...children);
  const heading = text => el('strong', {}, text);
  dialog({ title: 'Memory organizer', description: name, controls: [status, panel] });

  async function request(input) {
    if (!active() || panel.disabled) return;
    panel.disabled = true;
    status.replaceChildren(input?.action === 'run' ? 'Organizing memories…' : input ? 'Saving…' : 'Loading…');
    if (input) status.focus();
    try {
      const data = await (input ? api(path, 'POST', input) : api(path));
      if (['run', 'accept', 'undo'].includes(input?.action) && currentProfile()?.id === id) refresh();
      if (!active()) return;
      panel.disabled = false;
      if (data.available === false) {
        status.replaceChildren();
        panel.replaceChildren(hint('The organizer is unavailable in this workspace. Your existing memories and sync settings are unchanged.'));
        return;
      }
      const message = { settings: data.enabled ? 'Settings saved.' : 'Organizer off. Inbox and suggestions cleared.',
        run: 'Run complete.', accept: 'Suggestion applied.', dismiss: 'Suggestion dismissed.', undo: 'Memory archived.' };
      status.replaceChildren(message[input?.action] ?? '');
      if (!data.enabled && !data.recent.length && !data.lastRun && !input) settings(data);
      else overview(data);
    } catch (error) {
      panel.disabled = false;
      if (active()) status.replaceChildren(error.message, button('Refresh', () => request(), 'text-button'));
    }
  }

  function settings(data) {
    const enabled = el('input', { type: 'checkbox', name: 'enabled' });
    const model = el('input', { type: 'checkbox', name: 'model' });
    const retention = select('retentionDays', [['1', '1 day'], ['7', '7 days'], ['30', '30 days']], String(data.retentionDays));
    enabled.checked = data.enabled;
    model.checked = data.model && data.modelAvailable;
    const warning = hint('Turning this off clears all pending messages and suggestions. Saved memories, conversations and files stay in place.');
    const save = button('Save settings', () => request({ action: 'settings', enabled: enabled.checked,
      model: enabled.checked && model.checked && data.modelAvailable, retentionDays: Number(retention.value) }), 'primary');
    function change() {
      retention.disabled = !enabled.checked;
      model.disabled = !enabled.checked || !data.modelAvailable;
      warning.hidden = enabled.checked || !data.enabled;
      save.disabled = !enabled.checked && !data.enabled;
      save.textContent = warning.hidden ? 'Save settings' : 'Turn off and clear inbox';
    }
    enabled.addEventListener('change', change);
    change();
    const choice = (input, title, text) => el('label', { class: 'organizer-choice' }, input,
      el('span', {}, heading(title), el('span', { class: 'muted' }, text)));
    const back = button('Back', () => overview(data));
    status.replaceChildren();
    panel.replaceChildren(
      choice(enabled, 'Enable for ' + name, schedule(data) + '. Memrize keeps lasting facts, skips duplicates and suggests changes to your graph.'),
      hint('New automatic captures and user messages from synced or agent-saved conversations go into a temporary inbox. Use --mode inbox to sync without saving transcripts. This requires file access.'),
      field('Keep pending messages for up to', retention),
      choice(model, 'Use Amazon Bedrock', data.modelAvailable
        ? 'Each run sends filtered inbox text and relevant memories to the model. Leave off to use rules only.'
        : 'This workspace uses rules only. No extraction model is configured.'),
      warning, group(save, ...((data.enabled || data.lastRun || data.recent.length) ? [back] : [])));
    enabled.focus();
  }

  function suggestion(item) {
    const [title, apply, relation] = actions[item.action];
    const decide = action => request({ action, id: item.id });
    const note = (label, text) => el('div', { class: 'organizer-note' }, heading(label), ...(label === text ? [] : [hint(text)]));
    return el('section', { class: 'review-pair' }, heading(title), note(item.title, item.body),
      ...(relation ? [hint(relation), note(item.targetTitle, item.targetBody)] : []),
      group(button(apply, () => decide('accept')),
        button(item.action === 'duplicate' ? 'Keep existing' : 'Dismiss', () => decide('dismiss'), 'text-button')));
  }

  function overview(data) {
    const { enabled, lastRun, recent, suggestions } = data;
    const mode = data.model ? 'Amazon Bedrock' : 'Rules only';
    const setup = button(enabled ? 'Settings' : 'Set up', () => settings(data));
    const run = button('Run now', () => request({ action: 'run' }), 'primary');
    const summary = enabled ? count(data.pending, 'message') + ' waiting' : 'Organizer off';
    const description = enabled ? schedule(data) + ' · ' + mode : 'Enable this profile to collect new messages.';
    panel.replaceChildren(el('div', { class: 'health-heading' }, el('div', {}, heading(summary), hint(description)), setup));
    if (enabled) panel.append(el('div', { class: 'organizer-run' }, run,
      hint('Process one batch and check earlier synced notes for clutter and missing links.')));
    function batch({ at, processed, added, duplicates, linked, skipped }, label = '') {
      return el('div', { class: 'organizer-note' }, heading(label + dateLong.format(at)), hint([
        processed + ' processed', added + ' added', count(duplicates, 'duplicate'), count(linked, 'link'), skipped + ' skipped',
      ].join(' · ')));
    }
    if (lastRun) panel.append(batch(lastRun, 'Last run · '));
    if (data.previousRuns?.length) {
      panel.append(el('details', {}, el('summary', {}, 'Earlier runs'), ...data.previousRuns.map(row => batch(row))));
    }
    if (suggestions.length) panel.append(el('div', {}, heading('Review suggestions · ' + suggestions.length),
      ...suggestions.map(suggestion)));
    if (recent.length) panel.append(el('section', { class: 'discovery-list' }, heading('Recently added'),
      hint('Archive a memory to remove it from normal recall. You can restore it in List view.'),
      ...recent.map(item => el('div', { class: 'health-heading' },
        button(item.title, () => loadMemory(item.id), 'text-button'),
        button('Archive', () => request({ action: 'undo', id: item.id }), 'secondary', { 'aria-label': 'Archive ' + item.title })))));
  }

  return request();
}
