import { processingLabels, processingState } from './automatic-memory.js';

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
const schedule = data => data.scheduled ? 'Runs nightly' : data.modelOnly ? 'Runs when new messages arrive or on demand' : 'Run manually';

export function organizerDialog({ api, element: el, button, field, select, dialog, currentProfile, dateLong, refresh, loadMemory, focusId, health,
  devices = () => [], manage, connect, access, trash, expiredSyncAt, reconnect, title, settingsOnly = false, expanded = false }) {
  const { id, name } = currentProfile();
  const path = '/profiles/' + id + '/organizer';
  const status = el('div', { role: 'status', tabindex: '-1', class: 'organizer-status' });
  const panel = el('fieldset', { class: 'organizer', 'aria-label': 'Automatic memory' });
  const active = () => currentProfile()?.id === id && panel.closest('dialog')?.open;
  const hint = text => el('p', { class: 'muted' }, text);
  const group = (...children) => el('div', { class: 'review-actions' }, ...children);
  const heading = text => el('strong', {}, text);
  dialog({ title: settingsOnly ? 'Automatic memory' : 'Activity', description: name, controls: [status, panel], dismiss: false });
  let optional;

  async function request(input) {
    if (!active() || panel.disabled) return;
    panel.disabled = true;
    const loading = { run: 'Organizing memories…', reflect: 'Connecting topics across this profile…',
      history: input?.preview ? 'Adding messages…' : 'Checking eligible messages…' };
    status.replaceChildren(loading[input?.action] ?? (input ? 'Saving…' : 'Loading…'));
    if (input) status.focus();
    try {
      let data = await (input ? api(path, 'POST', input) : api(path));
      let added;
      if (input?.action === 'history' && input.preview) {
        added = data.added;
        data = await api(path);
      }
      const changed = ['run', 'accept', 'undo', 'undoActivity', 'settings', 'reflect'].includes(input?.action) || added ||
        input?.action === 'dismiss' && !data.suggestions.some(item => item.id === input.id);
      if (changed && currentProfile()?.id === id) refresh();
      if (!active()) return;
      panel.disabled = false;
      if (input?.action === 'history' && !input.preview) return preview(data);
      if (data.available === false) {
        status.replaceChildren();
        panel.replaceChildren(hint('Automatic memory is unavailable in this workspace. Your existing memories and sync settings are unchanged.'));
        return;
      }
      const message = { settings: data.enabled ? 'Settings saved.' : 'Automatic memory off. Inbox and suggestions cleared.',
        run: 'Run complete.', accept: 'Suggestion applied.', dismiss: 'Suggestion dismissed.', undo: 'Memory archived.', undoActivity: 'Change undone.',
        reflect: 'Overview updated.', history: added && count(added, 'message') + ' added to the inbox.' };
      status.replaceChildren(message[input?.action] ?? '');
      if (!input && settingsOnly) settings(data);
      else overview(data);
    } catch (error) {
      panel.disabled = false;
      if (active()) status.replaceChildren(error.message, button('Refresh', () => request(), 'text-button'));
    }
  }

  function preview({ source, sources, unsupported, eligible, excluded, duplicates, remaining, model, preview: token }) {
    status.replaceChildren('History preview');
    const archive = source === 'archives';
    const back = button('Back', () => request());
    const queue = button('Queue ' + count(eligible, 'message'), () => request({ action: 'history', source, preview: token }), 'primary');
    panel.replaceChildren(heading(count(eligible, 'message') + ' ready for ' + name),
      hint([count(sources, archive ? 'history file' : 'conversation'), excluded + ' withheld', duplicates + ' already seen',
        ...(unsupported ? [count(unsupported, 'unsupported file')] : [])].join(' · ')),
      hint('Only filtered user messages qualify. Assistant replies, tool output and attachments are excluded. No messages have been queued yet.'),
      ...(archive ? [hint('Only role-labeled transcripts and supported JSON exports up to 512 KiB qualify. Queuing copies filtered text into the temporary inbox.')] : []),
      ...(remaining ? [hint(count(remaining, 'message') + ' remaining. Preview again after this batch to queue more.')] : []),
      ...(eligible ? [hint(model ? 'Amazon Bedrock receives eligible text and relevant memories during processing. Privacy filters can miss personal information.'
        : 'The inbox currently uses rules. Enabling Bedrock extraction before the next run will also apply to these messages.'),
        hint('If profile analysis is on, Bedrock can receive filtered saved memories and suggestions from this batch.')] : []),
      group(...(eligible ? [queue] : []), back));
    back.focus();
  }

  function settings(data) {
    title?.('Automatic memory');
    const profileAvailable = data.profileModelAvailable ?? data.modelAvailable;
    const profileName = data.profileModelName ?? 'Amazon Bedrock';
    const analysis = data.scheduled ? 'Runs nightly on new or changed evidence, or on demand.' : 'Runs on demand.';
    const enabled = el('input', { type: 'checkbox', name: 'enabled' });
    const model = el('input', { type: 'checkbox', name: 'model' });
    const reflect = el('input', { type: 'checkbox', name: 'reflect' });
    const autoPromote = el('input', { type: 'checkbox', name: 'autoPromote' });
    const retention = select('retentionDays', [['1', '1 day'], ['7', '7 days'], ['30', '30 days']], String(data.retentionDays));
    enabled.checked = data.captureDefault ?? data.enabled;
    model.checked = (data.model || !!data.modelOnly) && data.modelAvailable;
    reflect.checked = !!data.reflect;
    autoPromote.checked = !!data.autoPromote;
    const warning = hint('Turning this off clears all pending messages and suggestions. Saved memories, conversations and files stay in place.');
    const save = button('Save settings', () => request({ action: 'settings', enabled: enabled.checked,
      model: enabled.checked && model.checked && data.modelAvailable, retentionDays: Number(retention.value),
      ...(data.modelOnly && { modelOnly: true }),
      ...(!reflect.disabled && reflect.checked && { reflect: true }),
      ...(!autoPromote.disabled && autoPromote.checked && { autoPromote: true }) }), 'primary');
    function change() {
      retention.disabled = !enabled.checked;
      model.disabled = !enabled.checked || !data.modelAvailable || !!data.modelOnly;
      reflect.disabled = !enabled.checked || !profileAvailable;
      autoPromote.disabled = !enabled.checked || !model.checked;
      warning.hidden = enabled.checked || !data.enabled;
      save.disabled = !enabled.checked && !data.enabled && !data.captureDefault;
      save.textContent = warning.hidden ? 'Save settings' : 'Turn off and clear inbox';
    }
    enabled.addEventListener('change', change);
    model.addEventListener('change', change);
    change();
    const choice = (input, title, text) => el('label', { class: 'organizer-choice' }, input,
      el('span', {}, heading(title), el('span', { class: 'muted' }, text)));
    const back = button('Activity', () => overview(data));
    status.replaceChildren();
    const options = el('details', { class: 'organizer-options' }, el('summary', {}, 'Advanced'),
      ...(!data.modelOnly ? [choice(model, 'Use Amazon Bedrock', data.modelAvailable
        ? (data.modelName ?? 'Bedrock') + ' receives filtered inbox text and relevant memories. Charges may apply. Leave off for rules only.'
        : 'No extraction model is configured.')] : []),
      field('Keep pending messages for', retention),
      ...(profileAvailable ? [
        choice(reflect, 'Connect topics across this profile', profileName + ' groups filtered saved memories and pending suggestions for Overview.' +
          (data.profileModelUS ? ' Bedrock can process this data across US Regions.' : '') +
          ' ' + analysis + ' Model charges apply.'),
      ] : []),
      ...(data.modelAvailable ? [
        choice(autoPromote, 'Save corroborated facts', 'Automatically save matching first-person statements from two different saved conversations. Conflicts stay out of recall.'),
      ] : []),
      ...(access ? [button('Manage agent access', access, 'text-button')] : []),
      el('details', { class: 'detail-help' }, el('summary', {}, 'Sync without saving transcripts'),
        hint('Use the --mode inbox option when running history sync.')));
    options.open = false;
    const sync = devices().map(device => button(device.label + (device.health?.state === 'paused' ? ' · Paused' : ' · Sync settings'),
      () => manage(device.id), 'secondary', { 'aria-haspopup': 'dialog' }));
    panel.replaceChildren(
      choice(enabled, 'Save memories automatically', data.captureDefault && !data.enabled
        ? 'On by default for new connections. Chat sync starts after you approve an agent.'
        : schedule(data) + '. Saves lasting facts and skips duplicates.'),
      ...(data.modelOnly ? [hint((data.modelName === 'Amazon Bedrock' ? data.modelName : data.modelName + ' on Amazon Bedrock')
        + ' receives filtered messages and relevant memories. Model charges may apply.')] : []),
      hint('You can undo automatic saves, corrections and archives in Activity.'),
      ...(sync.length ? [el('div', { class: 'settings-list' }, ...sync)] : []),
      options,
      warning, el('div', { class: 'review-actions settings-actions' }, ...((data.enabled || data.lastRun || data.recent.length) ? [back] : []), save));
    enabled.focus();
  }

  function suggestion(item) {
    const [title, apply, relation] = actions[item.action];
    const decide = action => request({ action, id: item.id });
    const note = (label, text) => el('div', { class: 'organizer-note' }, heading(label), ...(label === text ? [] : [hint(text)]));
    return el('section', { class: 'review-pair', tabindex: '-1' }, heading(title), note(item.title, item.body),
      ...(relation ? [hint(relation), note(item.targetTitle, item.targetBody)] : []),
      group(button(apply, () => decide('accept')),
        button(item.action === 'duplicate' ? 'Keep existing' : 'Dismiss', () => decide('dismiss'), 'text-button')));
  }

  function overview(data) {
    title?.('Activity');
    const { enabled, lastRun, recent, suggestions } = data;
    const inbox = data.model ? data.modelName ?? 'Amazon Bedrock' : 'Rules only';
    const mode = data.reflect ? inbox + ' for inbox · ' + (data.profileModelName ?? 'Bedrock') + ' for Overview' : inbox;
    const state = processingState(data);
    const setup = button('Settings', () => settings(data));
    const automatic = state === 'automatic';
    const watchers = devices();
    const paused = watchers.length > 0 && watchers.every(device => device.health?.state === 'paused');
    const expired = expiredSyncAt && !watchers.length;
    const description = expired ? 'Reconnect your agent to sync new chats.' + (enabled ? '' : ' Automatic memory is off.')
      : state === 'ready' ? 'Approve a connection to start saving memories.'
      : !enabled ? 'Turn on automatic memory in Settings to process new messages.'
      : paused ? 'Chat sync is paused. Queued messages can still be processed.' : schedule(data) + '.';
    panel.replaceChildren(el('div', { class: 'health-heading' },
      el('div', {}, heading(expired ? 'Sync expired' : processingLabels[state]), hint(description)), setup));
    if (expired) panel.append(button('Reconnect', reconnect));
    else if (state === 'ready' && connect) panel.append(button('Connect an agent', connect));
    if (enabled && data.modelIssue) panel.append(hint('Check Bedrock access or retry before the messages expire.'));
    if (enabled && data.pending) panel.append(hint(count(data.pending, 'message') +
      (automatic && !data.modelIssue ? ' queued for automatic processing.' : ' in the inbox.')));
    if (data.activity?.length) {
      // A corrected value and its original save are one change for readers.
      const replaced = new Set(data.activity.filter(e => e.action === 'updated' && !e.undone).map(e => e.previousId).filter(Boolean));
      const rows = data.activity.filter(e => e.action !== 'saved' || !replaced.has(e.memoryId)).map(event => {
        const label = { saved: 'Saved', archived: 'Archived', updated: 'Updated' }[event.action];
        const meta = [event.undone ? 'Undone' : label, dateLong.format(event.at)].join(' · ');
        const action = event.canUndo ? button('Undo', () => request({ action: 'undoActivity', id: event.id }),
          'secondary', { 'aria-label': 'Undo ' + label.toLowerCase() + ' · ' + event.title }) : null;
        return el('div', { class: 'health-heading' }, el('div', { class: 'activity-entry' }, hint(meta),
          button(event.title, () => loadMemory(event.memoryId), 'text-button', { 'data-note': event.memoryId }),
          ...(event.previousTitle ? [hint('Replaced “' + event.previousTitle + '”')] : [])), ...(action ? [action] : []));
      });
      panel.append(el('section', { class: 'discovery-list organizer-recent' }, heading('Recent activity'),
        ...rows.slice(0, 5), ...(rows.length > 5 ? [el('details', expanded ? { open: '' } : {}, el('summary', {}, 'Show earlier changes'), ...rows.slice(5))] : [])));
    } else if (recent.length) {
      const rows = recent.map(item => el('div', { class: 'health-heading' },
        button(item.title, () => loadMemory(item.id), 'text-button'),
        button('Archive', () => request({ action: 'undo', id: item.id }), 'secondary', { 'aria-label': 'Archive ' + item.title })));
      panel.append(el('section', { class: 'discovery-list organizer-recent' }, heading('Recently saved'),
        hint('Open a memory to edit or forget it. Archive hides it from agents.'),
        ...rows.slice(0, 4), ...(rows.length > 4 ? [el('details', {}, el('summary', {}, 'Show more'), ...rows.slice(4))] : [])));
    }
    if (enabled && !data.activity?.length && !recent.length && !data.pending) {
      panel.append(hint('New saves, corrections and archives will appear here.'));
    }
    if (suggestions.length) {
      const expanded = optional?.open;
      let selected;
      optional = el('details', { class: 'organizer-suggestions' },
        el('summary', {}, 'Optional suggestions'),
        hint('Nothing here blocks new saves. Unsaved suggestions expire automatically. Existing memories stay as they are unless you change them.'),
        ...suggestions.map(item => {
          const node = suggestion(item);
          if (item.id === focusId) selected = node;
          return node;
        }));
      optional.open = !!selected || !!expanded;
      panel.append(optional);
      if (selected) {
        focusId = undefined;
        selected.focus();
        selected.scrollIntoView?.({ block: 'center' });
      }
    } else optional = null;
    if (trash) panel.append(button('Restore from Trash', trash, 'text-button'));
    const activity = el('details', { class: 'organizer-activity' }, el('summary', {}, 'Advanced'));
    if (enabled) activity.append(hint(mode));
    if (health) activity.append(button('Memory health', health, 'text-button'));
    if (enabled) {
      const run = button('Run now', () => request({ action: 'run' }), 'secondary');
      const where = automatic && !data.modelIssue ? activity : panel;
      where.append(el('div', { class: 'organizer-run' }, run, hint('Process one batch and check earlier synced notes.')));
    }
    if (enabled && data.reflect) {
      const prior = data.lastReflection;
      const sources = prior && (prior.total > prior.entries
        ? prior.entries + ' of ' + count(prior.total, 'source') : count(prior.entries, 'source'));
      activity.append(el('div', { class: 'organizer-run' },
        button('Update overview', () => request({ action: 'reflect' })),
        hint(prior ? [dateLong.format(prior.at), sources, count(prior.groups, 'group'), count(prior.links, 'link')].join(' · ')
          : 'Group saved memories and pending suggestions, even when the inbox is empty.')));
    }
    if (enabled) activity.append(el('details', {}, el('summary', {}, 'Revisit saved history'),
      hint('Preview earlier Codex and Claude conversations or matching history files in this profile. A preview never sends text to a model.'),
      group(button('Preview conversations', () => request({ action: 'history', source: 'conversations' })),
        button('Preview history files', () => request({ action: 'history', source: 'archives' })))));
    function batch({ at, processed, added, duplicates, linked, skipped, proposed, promoted, rotated, archived }) {
      return el('div', { class: 'organizer-note' }, heading(dateLong.format(at)), hint([
        processed + ' processed', added + ' saved' + (promoted ? ' (' + promoted + ' corroborated)' : ''),
        ...(archived ? [archived + ' archived'] : []),
        ...(proposed ? [count(proposed, 'suggestion')] : []), ...(rotated ? [rotated + ' older suggestions expired'] : []), count(duplicates, 'duplicate'), count(linked, 'link'), skipped + ' skipped',
      ].join(' · ')));
    }
    if (lastRun) activity.append(batch(lastRun), ...(data.previousRuns ?? []).map(batch));
    if (enabled || lastRun || health) panel.append(activity);
  }

  return request();
}
