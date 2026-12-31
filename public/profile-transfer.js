import { historyDialog } from './history-ui.js';
import { backupDialog } from './backup.js';
import { markdownPath } from './memory-text.js';
import { profileExport, planImport, importRelationships } from './memory-graph.js';
import { $, activeDialog, downloadJSON } from './ui.js';

export function profileTransfer({ app, tools, kinds, refreshList, changeProfile, changeView }) {
  const { api, currentProfile, dialog, element, input, field, notice, downloadFile } = tools;
  const transferPicker = $('#transfer-picker'), importHistory = $('#import-history');
  const backupButton = $('#backup');
  $('#transfer').addEventListener('click', () => {
    dialog({ title: 'Import / Export', description: currentProfile().name, controls: [transferPicker] });
  });

  let importDestination;
  $('#import').addEventListener('click', () => {
    $('#dialog').close();
    importDestination = currentProfile();
    $('#import-file').value = '';
    $('#import-file').click();
  });

  importHistory.addEventListener('click', () => {
    const profile = currentProfile();
    const cleanup = historyDialog({ ...tools, profile, profileRecords, hosted: app.hosted, filesEnabled: app.files,
      refresh: () => { if (profile.id === app.profileId) return refreshList(); } });
    activeDialog.cleanup = cleanup;
  });
  $('#import-markdown').addEventListener('click', () => {
    const profile = currentProfile();
    const folder = element('input', { type: 'file', webkitdirectory: '', multiple: '', required: '' });
    const source = input('source', '', { maxlength: '120', placeholder: 'e.g. work-laptop' });
    let notes = [];
    const status = element('p', { role: 'status' });
    folder.addEventListener('change', () => {
      const files = Array.from(folder.files);
      const root = files[0]?.webkitRelativePath.split('/')[0];
      // Keep old directory imports scoped to their notes and preserve their relative paths.
      const prefix = files.some(file => file.webkitRelativePath.startsWith(root + '/local/memories/'))
        ? root + '/local/memories/' : root + '/';
      notes = files.filter(file => file.webkitRelativePath.startsWith(prefix))
        .map(file => ({ file, path: file.webkitRelativePath.slice(prefix.length) }))
        .filter(note => markdownPath(note.path));
      source.value = root ?? '';
      status.textContent = notes.length ? notes.length + ' Markdown files in ' + prefix : 'Choose a folder containing .md files.';
    });
    dialog({ title: 'Import Markdown folder', description: 'Import .md files and subfolders into ' + profile.name +
        '. Reuse the source name to pick up later changes. Your edits and deletions here are preserved.',
      controls: [field('Notes folder', folder), field('Source name', source), status], action: 'Import',
      submit: async () => {
        if (!notes.length || !source.value.trim()) throw new Error('Choose a folder containing notes and give it a source name.');
        const counts = { added: 0, updated: 0, unchanged: 0, preserved: 0 };
        const failures = [];
        for (const { file, path } of notes) {
          if (file.size > 16000) { failures.push(path); continue; }
          const body = await file.text();
          if (!body.trim() || body.trim().length > 4000) { failures.push(path); continue; }
          const result = await api('/profiles/' + profile.id + '/import-markdown', 'POST', { source: source.value.trim(), path, body });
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
    $('#dialog').close();
    const profile = currentProfile();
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
  $('#export-json').addEventListener('click', () => exportProfile('json'));
  $('#export-markdown').addEventListener('click', () => exportProfile('markdown'));
  $('#json-view').addEventListener('click', () => { $('#dialog').close(); changeView('json'); });
  backupButton.addEventListener('click', () => {
    backupDialog({ ...tools, profile: currentProfile(), restored(profile) {
      if (!app.profiles.some(row => row.id === profile.id)) app.profiles.push(profile);
      $('#dialog').close();
      changeProfile(profile.id);
    } });
  });

  return { showJSON, importHistory, backupButton };
}
