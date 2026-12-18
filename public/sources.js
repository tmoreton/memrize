// The access token stays in this dialog only for opted-in periodic checks.
export function sourceDialog({ api, element: el, dialog, field, input, select, button, copyField, currentProfile, openFile, refreshList }) {
  const profile = currentProfile();
  const path = '/profiles/' + profile.id;
  const provider = select('provider', [['github', 'GitHub'], ['drive', 'Google Drive']]);
  const source = input('source', '', { maxlength: 500, autocomplete: 'off' });
  const sourceField = field('Repository and path', source);
  const ref = input('ref', '', { maxlength: 200, placeholder: 'Default branch' });
  ref.required = false;
  const refField = field('Branch, tag or commit (optional)', ref);
  const token = input('access', '', { type: 'password', autocomplete: 'off', maxlength: 4096, spellcheck: 'false' });
  const tokenField = field('Access token', token);
  const interval = select('period', [['0', 'Once'], ['15', 'Every 15 minutes while this dialog is open']]);
  const status = el('p', { role: 'status', class: 'muted' });
  const recent = el('div', { class: 'discovery-list' });
  const background = el('details', { class: 'setup-details' });
  background.hidden = true;
  const start = button('Sync file', () => run(), 'primary');
  const stop = button('Stop syncing', () => reset());
  let timer, closed = false, pending = false;
  function reset() {
    clearTimeout(timer);
    stop.hidden = true;
    token.value = '';
    status.textContent = '';
    for (const control of [provider, source, ref, token, interval, start]) control.disabled = false;
    const github = provider.value === 'github';
    refField.hidden = !github;
    token.required = !github;
    tokenField.querySelector('label').textContent = github ? 'Token with read access to contents (optional for public files)' : 'Google OAuth access token with file read access';
    sourceField.querySelector('label').textContent = github ? 'Repository and path' : 'Drive file ID';
    source.placeholder = github ? 'owner/repository/docs/guide.md' : 'File ID from the sharing link';
  }
  provider.addEventListener('change', () => { source.value = ref.value = ''; reset(); });
  async function list() {
    try {
      const { sources } = await api(path + '/sources');
      if (closed) return;
      background.hidden = !sources.length;
      if (sources.length) {
        const files = select('linked', sources.map(file => [file.id, file.name + ' · ' + file.source + (file.ref ? ' · ' + file.ref : '')]));
        const command = el('div', {});
        function example() {
          const line = 'node scripts/source-sync.mjs --connection "$HOME/.memrize/connection.json" --file ' + files.value +
            ' --token-file "$HOME/.memrize/provider-token" --watch';
          command.replaceChildren(copyField('Run from the Memrize source folder', line, true, 'Copy command'));
        }
        files.addEventListener('change', example);
        example();
        background.replaceChildren(el('summary', {}, 'Keep syncing after closing this dialog'),
          el('div', {}, el('p', { class: 'muted' }, 'Use a dedicated “Look up, save and edit memories” connection with file access. Set both private file paths. For public GitHub files, omit --token-file and its path.'),
          field('Linked file', files), command,
          el('p', { class: 'muted' }, 'The command checks every 15 minutes while running. Press Ctrl+C to stop.')));
      }
      recent.replaceChildren(...sources.map(file => el('button', { type: 'button', class: 'discovery-hit', click: () => {
        if (pending || !stop.hidden) return;
        provider.value = file.provider;
        reset();
        source.value = file.source;
        ref.value = file.ref;
        token.focus();
      } }, el('strong', {}, file.name + ' · v' + file.version), el('small', {}, file.source + (file.ref ? ' · ' + file.ref : '')))));
      if (sources.length) recent.prepend(el('strong', {}, 'Sync a source again'));
    } catch (error) { if (!closed) status.textContent = error.message; }
  }
  async function run() {
    if (closed || pending || !source.reportValidity() || !token.reportValidity()) return;
    pending = true;
    status.textContent = 'Fetching the selected file…';
    const period = Number(interval.value);
    for (const control of [provider, source, ref, token, interval, start, stop]) control.disabled = true;
    try {
      const result = await api(path + '/sources', 'POST', { provider: provider.value, source: source.value.trim(),
        ref: provider.value === 'github' ? ref.value.trim() : '', token: token.value.trim() });
      if (closed) return;
      if (!period) reset();
      status.replaceChildren(result.changed ? 'Saved a new revision. ' : 'Already up to date. ',
        button('Open ' + result.name, () => openFile({ kind: 'File', id: result.id, version: result.version }), 'text-button'));
      if (period) {
        status.append(' Next check in 15 minutes.');
        stop.hidden = false;
        timer = setTimeout(run, period * 60000);
      }
      void list();
      if (result.changed) void refreshList();
    } catch (error) {
      reset();
      status.textContent = error.message;
    } finally { pending = false; stop.disabled = false; }
  }
  reset();
  dialog({ title: 'Sync sources', description: 'Copy one file into ' + profile.name + '. The workspace sends your token only to the selected provider. Closing this dialog stops scheduled checks and clears the token. Source deletions leave saved revisions intact.',
    controls: [field('Source', provider), sourceField, refField, tokenField, field('Check for updates', interval),
      el('div', { class: 'review-actions' }, start, stop), status, recent, background] });
  void list();
  return () => { closed = true; reset(); };
}
