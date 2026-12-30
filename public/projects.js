// Keep a timestamp for each profile/project, never a local copy of the brief.
import { activeDialog, button, dateLong, dialog, element as el, field, input } from './ui.js';

const hint = text => el('p', { class: 'muted' }, text);
const group = (...children) => el('div', { class: 'discovery-list' }, ...children);
const actions = (...children) => el('div', { class: 'review-actions' }, ...children);
const count = n => n + (n === 1 ? ' memory' : ' memories');
const hit = (title, detail, meta, click) => el('button', { type: 'button', class: 'discovery-hit', click },
  el('strong', {}, title), ...(detail ? [el('span', {}, detail)] : []), el('small', {}, meta));

export function openProjects({ api, currentProfile, loadMemory, refreshList }) {
  const profile = currentProfile();
  const root = '/profiles/' + profile.id;
  const path = root + '/projects';
  const current = panel => panel.isConnected && panel.closest('dialog')?.open && currentProfile()?.id === profile.id;
  const all = () => directory(0);
  const open = item => () => loadMemory(item.id);
  const note = item => hit(item.title, item.preview, (item.source === 'agent' ? 'Agent' : 'User') +
    ' · Revision ' + item.version + ' · ' + dateLong.format(item.updatedAt), open(item));

  function create() {
    const name = input('name', '', { maxlength: 60, placeholder: 'Atlas' });
    const aliases = input('aliases', '', { maxlength: 120, placeholder: 'Atlas Web, Shop' });
    aliases.required = false;
    const description = el('textarea', { name: 'description', rows: 3, required: '', maxlength: 3800 });
    dialog({ title: 'New project', description: 'Saved in ' + profile.name + '. A project groups memories in this profile.',
      controls: [field('Project name', name), field('Other names, separated by commas (optional)', aliases),
        field('What is this project about?', description)],
      action: 'Create project', extra: [button('Projects', all)], async submit(data) {
        const form = activeDialog;
        const { projectId } = await api(path, 'POST', { ...data, aliases: data.aliases.split(',').map(s => s.trim()).filter(Boolean) });
        if (form !== activeDialog || profile.id !== currentProfile()?.id) return;
        void refreshList();
        void show(projectId);
      } });
  }

  async function directory(offset) {
    const panel = group(hint('Loading projects…'));
    dialog({ title: 'Projects', description: profile.name, controls: [panel], extra: [button('New project', create, 'primary')] });
    try {
      const page = await api(path + '?offset=' + offset);
      if (!current(panel)) return;
      panel.replaceChildren(...page.projects.map(p => hit(p.name, p.description,
        [count(p.count), ...p.aliases].join(' · '), () => show(p.id))));
      if (!page.projects.length) panel.append(hint('Create a project to collect decisions and next steps for your agents.'));
      if (offset) panel.append(button('Previous projects', () => directory(Math.max(0, offset - 30))));
      if (page.nextOffset != null) panel.append(button('More projects', () => directory(page.nextOffset)));
    } catch (error) { panel.replaceChildren(hint(error.message)); }
  }

  async function show(id) {
    const key = 'memrize-brief-' + profile.id + '-' + id;
    let since;
    try { since = Number(localStorage.getItem(key)); } catch {}
    const panel = group(hint('Reading current decisions…'));
    dialog({ title: 'Project briefing', controls: [panel], extra: [button('Projects', all)] });
    try {
      const brief = await api(path + '/' + id + (since ? '?since=' + since : ''));
      if (!current(panel)) return;
      try { localStorage.setItem(key, String(brief.asOf)); } catch {}
      const controls = [actions(button('Browse ' + count(brief.count), () => browse(brief)),
        button('Add memories', () => browse(brief, true)), button('Project note', open(brief.overview)))];
      const sections = [['Conflicting notes', brief.conflicts], ['Next steps', brief.nextSteps],
        ['Decisions', brief.decisions], ['Recent notes', brief.recent]];
      const seen = new Set();
      if (brief.changedCount) {
        const details = el('details', { class: 'detail-help' },
          el('summary', {}, count(brief.changedCount) + ' added or edited since ' + dateLong.format(since)));
        details.append(group(...brief.changed.map(note)));
        controls.push(details);
      }
      for (const [title, items] of sections) {
        const rows = items.filter(item => !seen.has(item.id));
        if (!rows.length) continue;
        rows.forEach(row => seen.add(row.id));
        controls.push(group(el('h3', { class: 'relation-heading' }, title), ...rows.map(note)));
      }
      if (!brief.count) controls.push(hint('Choose Add memories to link existing notes. Use “Decision · …” and “Next step · …” in titles to organize your briefing.'));
      dialog({ title: brief.name, description: brief.overview.preview, controls,
        extra: [button('All projects', all)] });
    } catch (error) { panel.replaceChildren(hint(error.message)); }
  }

  function browse(brief, add = false) {
    const id = brief.projectId;
    const query = input('q', '', { type: 'search', maxlength: 200, autocomplete: 'off' });
    query.required = false;
    const panel = group();
    dialog({ title: add ? 'Add memories' : brief.name, description: add ? 'Select a memory to add to ' + brief.name + '.' : 'Open a note or remove it from this project.',
      controls: [field(add ? 'Search ' + profile.name : 'Search this project', query), panel],
      extra: [button('Briefing', () => show(id))] });
    let timer, request = 0;
    async function run(offset = 0) {
      const ticket = ++request;
      const term = query.value.trim();
      try {
        panel.replaceChildren(hint('Searching…'));
        const result = await api(add ? root + '/memories?links=1&offset=' + offset + (term ? '&q=' + encodeURIComponent(term) : '')
          : path + '/' + id + (term ? '?query=' + encodeURIComponent(term) : '?offset=' + offset));
        if (!current(panel) || ticket !== request) return;
        panel.replaceChildren();
        for (const item of result.items ?? result.results ?? result.members) {
          if (item.id === id || add && (['archived', 'superseded'].includes(item.status) ||
              item.links?.some(e => e.type === 'part_of' && e.to === id))) continue;
          const control = button(add ? 'Add' : 'Remove', async () => {
            control.disabled = true;
            try {
              await api(root + '/memories/' + item.id + '/related', 'POST',
                { action: add ? 'link' : 'unlink', type: 'part_of', from: item.id, to: id });
              if (!current(panel) || ticket !== request) return;
              row.replaceChildren(hint(item.title + (add ? ' added.' : ' removed from the project.')));
              void refreshList();
            } catch (error) { control.disabled = false; row.append(hint(error.message)); }
          }, 'secondary', { 'aria-label': (add ? 'Add ' : 'Remove ') + item.title });
          const row = el('div', { class: 'project-member' }, hit(item.title, item.preview,
            item.status === 'conflicting' ? 'Conflicting note' : 'Open memory', open(item)), control);
          panel.append(row);
        }
        if (!panel.childElementCount) panel.append(hint('No matching memories on this page.'));
        if (offset) panel.append(button('Previous page', () => run(Math.max(0, offset - (add ? 20 : 30)))));
        if (result.nextOffset != null) panel.append(button('Next page', () => run(result.nextOffset)));
      } catch (error) { if (ticket === request) panel.replaceChildren(hint(error.message)); }
    }
    query.addEventListener('input', () => {
      clearTimeout(timer);
      request++;
      timer = setTimeout(() => { if (current(panel)) void run(); }, 350);
    });
    query.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); clearTimeout(timer); void run(); }
    });
    void run();
  }
  void all();
}
