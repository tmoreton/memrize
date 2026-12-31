import { $, activeDialog, button, dateLong, dialog, element as el, field, input, select } from './ui.js';

const group = (...items) => el('div', { class: 'review-actions' }, ...items);
const row = (...items) => el('section', { class: 'review-pair' }, ...items);
const hint = text => el('span', { class: 'muted' }, text);

export function profileTools({ app, api, currentProfile, changeProfile, notice, refreshList, setMenu }) {
  async function manage() {
    setMenu(false);
    const list = el('div', { class: 'discovery-list profile-settings', role: 'status' }, 'Loading profiles…');
    dialog({ title: 'Manage profiles', controls: [list], dismiss: false });
    try {
      const { profiles } = await api('/profile-settings');
      const available = profiles.filter(p => !p.archivedAt);
      const archived = profiles.filter(p => p.archivedAt);
      list.replaceChildren(...available.map(p => row(el('strong', {}, p.name),
        group(button('Rename', () => edit(p, 'rename')), button('Archive', () => edit(p, 'archive'),
          'secondary', available.length < 2 ? { disabled: '', title: 'Keep one active profile' } : {})))));
      if (available.length === 1) list.append(hint('Keep at least one active profile.'));
      if (archived.length) list.append(el('h3', {}, 'Archived'), ...archived.map(p => row(
        el('strong', {}, p.name), hint(p.deleting ? 'Deletion started' : dateLong.format(p.archivedAt)),
        group(...(p.deleting ? [] : [button('Restore', () => edit(p, 'restore'))]),
          button(p.deleting ? 'Finish deletion' : 'Delete profile', () => edit(p, 'delete'), 'secondary delete-button')))));
    } catch (error) { list.textContent = error.message; }
  }

  function edit(profile, action) {
    const { name, id, archivedAt } = profile;
    const [title, description, label] = {
      rename: ['Rename profile', 'Existing connections stay with this profile.', 'Save name'],
      archive: ['Archive “' + name + '”?', 'Hides the profile and pauses agent access. You can restore it from Manage profiles.', 'Archive profile'],
      restore: ['Restore “' + name + '”?', 'This profile will appear in the sidebar. Unexpired connections regain access.', 'Restore profile'],
      delete: ['Delete “' + name + '”?', 'Permanently removes this profile, including its memories, trash, files, conversations and connections. Shared team copies remain.' +
        (app.hosted ? ' Previously published skill bundles remain in private storage and become inaccessible.' : ''), 'Delete permanently'],
    }[action];
    const status = el('p', { role: 'status', class: 'muted' });
    dialog({ title, description, action: label, danger: action === 'delete', cancel: manage, controls: [
      ...(action === 'rename' ? [field('Profile name', input('name', name, { maxlength: 40 }))] : []),
      ...(action === 'delete' ? [field('Type the exact profile name to confirm', input('confirm', '', { autocomplete: 'off' }))] : []),
      status,
    ], submit: async data => {
      const current = activeDialog;
      if (action === 'delete' && data.confirm !== name) throw new Error('Enter the exact profile name.');
      const body = action === 'rename' ? { action, previous: name, name: data.name } : { action, name, archivedAt };
      let done;
      do {
        if (action === 'delete') status.textContent = 'Removing profile data… Keep this tab open.';
        ({ done } = await api('/profile-settings/' + id, 'POST', body));
      } while (!done && status.isConnected);
      if (activeDialog !== current) return;
      if (action === 'delete') {
        try { await globalThis.caches?.delete('memrize-backup-v1-' + id); } catch { /* Storage may be disabled. */ }
        try { localStorage.removeItem('memrize-reviewed-' + id); } catch { /* Storage may be disabled. */ }
      }
      const { profiles } = await api('/profiles');
      if (activeDialog !== current) return;
      app.profiles = profiles;
      changeProfile(action === 'restore' ? id : currentProfile()?.id ?? profiles[0].id);
      notice({ archive: 'Profile archived.', restore: 'Profile restored.', delete: 'Profile deleted.', rename: 'Profile renamed.' }[action]);
    } });
  }

  async function trash() {
    setMenu(false);
    const profile = currentProfile();
    const path = '/profiles/' + profile.id + '/trash';
    const list = el('div', { class: 'discovery-list', role: 'status' }, 'Loading trash…');
    dialog({ title: 'Trash · ' + profile.name, description: 'Deleted memories are hidden from agents, search and profile backups.', controls: [list] });
    try {
      const { days, items } = await api(path);
      const duration = select('days', [7, 30, 90].map(n => [String(n), n + ' days']), String(days));
      const status = el('p', { role: 'status', class: 'muted' });
      const save = button('Save retention', async () => {
        save.disabled = true;
        try {
          await api(path, 'POST', { action: 'retention', days: Number(duration.value) });
          status.textContent = 'Saved for future deletions.';
        } catch (error) { status.textContent = error.message; }
        finally { save.disabled = false; }
      });
      list.replaceChildren(el('div', { class: 'inline-field' }, field('Keep new deletions for', duration), save), status);
      if (!items.length) list.append(hint('Trash is empty.'));
      for (const item of items) {
        const restore = button('Restore', () => recover(profile.id, item.id, restore));
        const remove = button('Delete forever', () => dialog({
          title: 'Delete “' + item.title + '” forever?', description: (item.previousTitle ? 'Both this update and “' + item.previousTitle + '” will be deleted. ' : '') +
            'This also erases version history. This cannot be undone.',
          action: 'Delete forever', danger: true, cancel: trash, submit: async () => {
            const current = activeDialog;
            await api(path, 'POST', { action: 'purge', id: item.id });
            if (activeDialog === current) await trash();
          },
        }), 'secondary delete-button');
        list.append(row(el('strong', {}, item.title), ...(item.previousTitle ? [hint('Includes the earlier memory “' + item.previousTitle + '”')] : []), hint(item.kind + ' · v' + item.version +
          ' · Expires ' + dateLong.format(item.expiresAt)), group(restore, remove)));
      }
    } catch (error) { list.textContent = error.message; }
  }

  async function recover(profile, id, trigger) {
    trigger.disabled = true;
    try {
      const { skipped } = await api('/profiles/' + profile + '/trash', 'POST', { action: 'restore', id });
      if (app.profileId !== profile) return;
      if (trigger.closest('dialog')) $('#dialog').close();
      await refreshList({ preserveCount: true });
      notice(skipped ? 'Restored. Review links to memories that changed while this was in Trash.' : 'Memory restored.');
    } catch (error) {
      if (!trigger.isConnected) return;
      if (trigger.closest('dialog')) trigger.parentElement.append(hint(error.message));
      else notice(error.message, true);
      trigger.disabled = false;
    }
  }

  function remove(memory, cancel) {
    const profile = currentProfile();
    const previous = memory.correction?.previous;
    const replaces = memory.links?.some(link => link.from === memory.id && link.type === 'supersedes');
    const description = previous
      ? '“' + memory.title + '” and its previous value “' + memory.correction.previousTitle + '” will move to Trash together.'
      : '“' + memory.title + '” will move to Trash.' + (replaces ? ' Older versions will stay out of normal recall.' : '');
    dialog({ title: previous ? 'Forget both versions?' : 'Forget this memory?',
      description: description + ' You can restore from Trash before it expires. This leaves original chats and files in place.',
      action: previous ? 'Forget both' : 'Forget', danger: true, cancel, submit: async () => {
        const { version, createdAt, graphVersion = 0 } = memory;
        const result = await api('/profiles/' + profile.id + '/memories/' + memory.id, 'DELETE', { version, createdAt, graphVersion, forget: true, previous });
        if (app.profileId !== profile.id) return;
        await refreshList({ preserveCount: true });
        notice('In Trash until ' + dateLong.format(result.expiresAt) + '.');
        const undo = button('Undo', () => recover(profile.id, result.id, undo), 'text-button');
        $('#notice').append(' ', undo);
      },
    });
  }
  return { manage, trash, remove };
}
