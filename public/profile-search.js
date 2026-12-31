import { $ } from './ui.js';
import { isSyncedHistory } from './memory-text.js';

export function profileSearch({ app, api, files, showJSON, memoriesPath, renderList, notice }) {
  let controller, searchTimer, cache;

  function cancel() {
    clearTimeout(searchTimer);
    controller?.abort();
  }

  function clear() {
    cancel();
    cache = null;
  }

  async function refreshList({ append = false, preserveCount = false, typing = false } = {}) {
    cancel();
    controller = new AbortController();
    const { signal } = controller;
    const read = path => api(path, 'GET', undefined, signal);
    if (app.view === 'files') return files.refresh(preserveCount);
    const graph = app.view === 'graph';
    const target = Math.max(graph ? 50 : 16, preserveCount ? app.items.length : 0);
    const params = new URLSearchParams();
    const profileId = app.profileId;
    if (app.view === 'json') return showJSON(() => !signal.aborted && app.page === 'memories' && app.profileId === profileId);
    const query = $('#search').value.trim();
    const kind = $('#kind-filter').value;
    const status = $('#status-filter').value;
    const automatic = $('#auto-filter').checked;
    const sparse = status || automatic;
    const historical = status === 'archived' || status === 'superseded';
    const memoriesOnly = !$('#memory-scope').hidden && $('#memories-only').checked;
    const all = app.files && !graph && !kind && !status && !automatic && !memoriesOnly;
    $('#search').placeholder = historical ? 'Find by title or preview' : all ? 'Search this profile' : 'Find memories';
    updateFilters();
    if (query && !historical) params.set('q', query);
    if (kind) params.set('kind', kind);
    if (graph) params.set('links', '1');
    const listKey = JSON.stringify([profileId, query, kind, status, automatic, all, memoriesOnly]);
    append = append && listKey === app.listKey;
    const isCurrent = () => !signal.aborted && app.page === 'memories' && app.profileId === profileId
      && query === $('#search').value.trim() && kind === $('#kind-filter').value && status === $('#status-filter').value
      && automatic === $('#auto-filter').checked;
    const sameList = listKey === app.listKey;
    const matches = row => (!kind || row.kind === kind) &&
      (status ? (row.status ?? 'active') === status : graph || !['archived', 'superseded'].includes(row.status))
      && (!automatic || row.synced || isSyncedHistory(row));
    async function memoryPage() {
      const items = [];
      if (kind === 'Skill') return { items, offset: null };
      let offset = append ? app.nextOffset : 0;
      if (offset === null) return { items, offset };
      if (graph && !query) {
        // Browse metadata in bounded pages. Filter matches across the whole
        // loaded range, including archived and superseded notes.
        const stop = append ? 4 : app.graphPages;
        let pages = 0;
        do {
          const page = await read(`/profiles/${profileId}/graph${offset ? '?after=' + offset : ''}`);
          items.push(...page.items.filter(matches));
          offset = page.next;
          pages++;
        } while (isCurrent() && offset && pages < stop);
        // Metadata pages use ID order. Keep recent additions and edits in
        // view even if their IDs fall beyond the last loaded page.
        if (offset && isCurrent()) {
          const recent = await read(memoriesPath(profileId) + '?limit=16&links=1');
          items.push(...recent.items.filter(matches));
        }
        return { items, offset, graphPages: pages + (append ? app.graphPages : 0) };
      }
      // Sparse filters should never read an entire large profile in one interaction.
      const stop = Math.max(offset + 250, preserveCount && listKey === app.listKey ? app.statusEnd ?? 0 : 0);
      let hasRetired = append && app.hasRetired;
      do {
        params.set('limit', sparse || hasRetired ? 50 : Math.min(50, target - items.length));
        params.set('offset', offset);
        const page = await read(`${memoriesPath(profileId)}?${params}`);
        for (const item of page.items) {
          if (item.status === 'archived' || item.status === 'superseded') hasRetired = true;
          if (!matches(item)) continue;
          if (historical && query && !(item.title + ' ' + item.preview).toLowerCase().includes(query.toLowerCase())) continue;
          items.push(item);
        }
        offset = page.nextOffset;
      } while (isCurrent() && items.length < target && offset !== null && offset < stop);
      return { items, offset, stop, hasRetired };
    }
    const wantSkills = app.skills && !memoriesOnly && !sparse && (!kind || kind === 'Skill');
    const includeFiles = graph && app.files && !kind && !sparse;
    const includeOverview = graph && !hasFilters();
    const wantHits = all && query;
    const reuseSkills = wantSkills && (typing || append) && cache?.id === profileId && Date.now() - cache.at < 30000;
    const errors = [];
    let pending = 0;

    // Each source can finish independently. Never mix partial results from
    // different profiles or queries, or show an empty state before the last hit.
    async function load(task, apply, message) {
      pending++;
      let result;
      try { result = await task; }
      catch (error) {
        if (!isCurrent()) return;
        if (message) errors.push(message(error));
      }
      if (!isCurrent()) return;
      if (result !== undefined) apply(result);
      pending--;
      if (!pending || query || app.items.length) renderList(!errors.length, pending > 0);
      if (!pending && errors.length) notice(errors.join(' '), true);
    }

    if (!sameList) {
      app.items = [];
      app.nextOffset = null;
      app.fileHits = [];
      app.skillPins = [];
      app.hasRetired = false;
    }
    if (!includeFiles || !sameList) app.fileGraph = null;
    if (!includeOverview || !sameList) app.overview = null;
    if (append) app.visibleCount += 16;
    else if (!sameList || !preserveCount) app.visibleCount = 16;
    if (!wantHits) app.fileHits = [];
    if (!wantSkills) app.skillPins = [];
    else if (reuseSkills) app.skillPins = cache.skills;

    if (query && !sameList && !graph) renderList(true, true);
    const notes = load(memoryPage(), page => {
      app.hasRetired = page.hasRetired;
      const rows = append ? [...app.items, ...page.items] : page.items;
      app.items = [...new Map(rows.map(row => [row.id, row])).values()];
      app.nextOffset = page.offset;
      if (page.graphPages) app.graphPages = Math.max(app.graphPages, page.graphPages);
      app.statusEnd = page.stop ?? 0;
    }, error => 'Memories: ' + error.message);
    app.listKey = listKey;
    const skills = wantSkills && !reuseSkills && load(read(`/profiles/${profileId}/skills?details=1`), ({ skills }) => {
      cache = { id: profileId, skills, at: Date.now() };
      app.skillPins = skills;
    }, error => 'Skills: ' + error.message);
    if (wantHits && (!append || !app.fileHits.length)) {
      const path = `/profiles/${profileId}/search?resourcesOnly=1&limit=20&query=${encodeURIComponent(query)}`;
      void load(read(path), ({ results }) => {
        app.fileHits = results.filter(row => row.kind !== 'Memory').map(row => ({
          ...row, preview: row.excerpt, resource: { ...row, query },
        }));
      }, () => 'Files and messages could not be searched.');
    }
    if (includeFiles) void load(read(`/profiles/${profileId}/file-graph`), data => { app.fileGraph = data; },
      error => 'Files: ' + error.message);
    if (includeOverview) void load(read(`/profiles/${profileId}/overview`), data => {
      app.overview = data.enabled ? data : null;
    });
    // Saving an edit should not wait for a slow file library.
    await Promise.all([notes, skills]);
  }

  function showFilters(open) {
    $('#filter-toggle').setAttribute('aria-expanded', String(open));
    $('#memory-filters').hidden = !open;
  }

  function hasFilters() {
    return Boolean((!$('#memory-scope').hidden && $('#memories-only').checked) || $('#search').value.trim() || $('#kind-filter').value || $('#status-filter').value || $('#auto-filter').checked);
  }

  function updateFilters() {
    const count = [$('#kind-filter'), $('#status-filter')].filter(field => field.value).length + Number($('#auto-filter').checked) + Number(!$('#memory-scope').hidden && $('#memories-only').checked);
    $('#filter-toggle span').textContent = count ? 'Filters (' + count + ')' : 'Filters';
    $('#clear-filters').hidden = !hasFilters();
  }

  function resetFilters(kind = '') {
    cancel();
    $('#search').value = $('#status-filter').value = '';
    $('#auto-filter').checked = $('#memories-only').checked = false;
    $('#kind-filter').value = kind;
    updateFilters();
  }

  $('#memories-only').addEventListener('change', () => {
    if ($('#kind-filter').value === 'Skill') $('#kind-filter').value = '';
    void refreshList();
  });
  $('#filter-toggle').addEventListener('click', () => showFilters($('#memory-filters').hidden));
  $('#memory-filters').addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      showFilters(false);
      $('#filter-toggle').focus();
    }
  });
  $('#search').addEventListener('input', () => {
    cancel();
    updateFilters();
    searchTimer = setTimeout(() => void refreshList({ typing: true }), 170);
  });
  $('#kind-filter').addEventListener('change', () => {
    if ($('#kind-filter').value === 'Skill') {
      $('#status-filter').value = '';
      $('#auto-filter').checked = $('#memories-only').checked = false;
    }
    void refreshList();
  });
  for (const name of ['#status-filter', '#auto-filter']) $(name).addEventListener('change', () => {
    if ($('#kind-filter').value === 'Skill') $('#kind-filter').value = '';
    void refreshList();
  });
  $('#clear-filters').addEventListener('click', () => {
    resetFilters();
    $('#search').focus();
    void refreshList();
  });
  $('#more').addEventListener('click', async () => {
    if (app.view === 'list' && (app.nextOffset === null || app.items.length >= app.visibleCount + 16)) {
      app.visibleCount += 16;
      renderList();
      return;
    }
    $('#more').disabled = true;
    await refreshList({ append: true });
    $('#more').disabled = false;
  });

  return { clear, refreshList, hasFilters, showFilters, updateFilters, resetFilters };
}
