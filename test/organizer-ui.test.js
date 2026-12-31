import assert from 'node:assert/strict';
import test from 'node:test';
import { organizerDialog } from '../public/organizer.js';

const settings = { enabled: false, model: false, modelAvailable: true, scheduled: false, pending: 0,
  retentionDays: 7, recent: [], suggestions: [], lastRun: null };

// Exercise the same dialog callbacks as the browser with isolated synthetic controls.
function open(data, respond = () => data) {
  const modal = { open: true };
  const profile = { id: 'one', name: 'Orchard' };
  const calls = [];
  let controls, refreshes = 0;
  const opened = [];
  function element(tag, attrs, ...children) {
    return Object.assign(new EventTarget(), attrs, { tag, children, focus() {}, closest: () => modal,
      append(...rows) { this.children.push(...rows); }, replaceChildren(...rows) { this.children = rows; } });
  }
  const walk = rows => rows.flatMap(node => [node, ...walk(node.children ?? [])]);
  const ready = organizerDialog({
    api: async (path, method, input) => {
      assert.equal(path, '/profiles/one/organizer');
      if (!input) return data;
      calls.push(input);
      assert.equal(method, 'POST');
      return respond(input);
    },
    element, settingsOnly: !data.enabled, currentProfile: () => profile, refresh() { refreshes++; },
    dialog: args => { controls = [...args.controls, ...args.extra]; },
    health: () => opened.push('health'), loadMemory: id => opened.push(id),
    button: (text, click) => element('button', { click }, text),
    select: (name, options, value) => element('select', { name, value }),
    field: (label, input) => element('label', {}, label, input),
    dateLong: new Intl.DateTimeFormat(),
  });
  const get = key => walk(controls).find(row => row.name === key || row.tag === 'button' && (row.textContent ?? row.children[0]) === key);
  return { ready, profile, modal, get, calls, opened, refreshes: () => refreshes,
    details: label => walk(controls).find(row => row.tag === 'details' && row.children[0].children[0] === label),
    text: () => walk(controls).filter(s => typeof s === 'string').join(' '),
    check(key, value) { const node = get(key); node.checked = value; node.dispatchEvent(new Event('change')); } };
}

test('Activity shows the previous title once beside its correction and restores both entries after Undo', async () => {
  const old = { id: 'a', action: 'saved', memoryId: 'before', title: 'Denver', at: 1 };
  const change = { id: 'b', action: 'updated', memoryId: 'after', title: 'Seattle', at: 2,
    previousId: 'before', previousTitle: old.title, canUndo: true };
  const data = { ...settings, enabled: true, activity: [change, old] };
  const ui = open(data, () => ({ ...data, activity: [{ ...change, undone: true, canUndo: false }, old] }));
  await ui.ready;
  assert.match(ui.text(), /Replaced “Denver”/u);
  assert.equal(ui.get('Denver'), undefined);
  ui.get('Seattle').click();
  assert.deepEqual(ui.opened, ['after']);
  await ui.get('Undo').click();
  assert.ok(ui.get('Denver'));
});

test('capture starts selected for fresh profiles and can be turned off before connecting', async () => {
  const fresh = { ...settings, captureDefault: true, modelOnly: true, modelName: 'Amazon Nova Lite' };
  const ui = open(fresh, input => ({ ...fresh, ...input, captureDefault: input.enabled }));
  await ui.ready;
  assert.ok(ui.get('enabled').checked);
  assert.match(ui.text(), /On by default for new connections/u);
  assert.deepEqual(ui.calls, []);
  ui.check('enabled', false);
  assert.equal(ui.get('Save settings').disabled, false);
  await ui.get('Save settings').click();
  assert.deepEqual(ui.calls, [{ action: 'settings', enabled: false, model: false, modelOnly: true, retentionDays: 7 }]);
  assert.match(ui.text(), /Automatic capture off/u);
  ui.get('Settings').click();
  assert.equal(ui.get('enabled').checked, false);
});

test('new Organizer activations disclose the default model and preserve it on save', async () => {
  const data = { ...settings, modelOnly: true, modelName: 'Amazon Nova Lite' };
  const ui = open(data, input => ({ ...data, ...input }));
  await ui.ready;
  assert.match(ui.text(), /Amazon Nova Lite on Amazon Bedrock.*charges/u);
  assert.equal(ui.details('More settings').open, false);
  assert.doesNotMatch(ui.text(), /rules only/iu);
  ui.check('enabled', true);
  await ui.get('Save settings').click();
  assert.deepEqual(ui.calls, [{ action: 'settings', enabled: true, model: true, modelOnly: true, retentionDays: 7 }]);
});

test('legacy profile settings keep separate extraction choices and disabling warns about clearing the queue', async () => {
  const ui = open(settings, input => ({ ...settings, ...input }));
  await ui.ready;
  assert.equal(ui.get('enabled').checked, false);
  assert.equal(ui.get('model').disabled, true);
  assert.equal(ui.get('Save settings').disabled, true);
  ui.check('enabled', true);
  assert.equal(ui.get('model').checked, false);
  ui.get('retentionDays').value = '1';
  await ui.get('Save settings').click();
  assert.deepEqual(ui.calls, [{ action: 'settings', enabled: true, model: false, retentionDays: 1 }]);
  ui.get('Settings').click();
  ui.check('model', true);
  await ui.get('Save settings').click();
  assert.equal(ui.calls[1].model, true);
  ui.get('Settings').click();
  ui.check('enabled', false);
  await ui.get('Turn off and clear inbox').click();
  assert.deepEqual(ui.calls[2], { action: 'settings', enabled: false, model: false, retentionDays: 1 });
  assert.equal(ui.get('Run now'), undefined);
});

test('workspace capability gates both the organizer and model controls', async () => {
  const unavailable = open({ available: false });
  await unavailable.ready;
  assert.match(unavailable.text(), /unavailable/u);
  assert.equal(unavailable.get('Save settings'), undefined);
  const rulesOnly = open({ ...settings, modelAvailable: false });
  await rulesOnly.ready;
  rulesOnly.check('enabled', true);
  assert.equal(rulesOnly.get('model').disabled, true);
  assert.equal(rulesOnly.get('reflect'), undefined);
});

test('profile analysis discloses US routing and is independent of inbox extraction', async () => {
  const data = { ...settings, modelAvailable: false, scheduled: true,
    profileModelAvailable: true, profileModelName: 'Amazon Ergo 1.0', profileModelUS: true };
  const ui = open(data, input => ({ ...data, ...input }));
  await ui.ready;
  assert.equal(ui.get('reflect').disabled, true);
  ui.check('enabled', true);
  assert.equal(ui.get('reflect').disabled, false);
  assert.equal(ui.get('reflect').checked, false);
  assert.equal(ui.get('model').disabled, true);
  assert.equal(ui.get('autoPromote'), undefined);
  assert.match(ui.text(), /Amazon Ergo 1.0.*across US Regions.*Runs nightly.*charges apply/u);
  ui.check('reflect', true);
  await ui.get('Save settings').click();
  assert.deepEqual(ui.calls, [{ action: 'settings', enabled: true, model: false, retentionDays: 7, reflect: true }]);
  assert.match(ui.text(), /Rules only for inbox · Amazon Ergo 1.0 for Overview/u);
  assert.ok(ui.get('Update overview'));
  ui.get('Settings').click();
  ui.check('enabled', false);
  assert.equal(ui.get('reflect').disabled, true);
  await ui.get('Turn off and clear inbox').click();
  assert.deepEqual(ui.calls[1], { action: 'settings', enabled: false, model: false, retentionDays: 7 });
});

test('recent saves open directly, with suggestions and processing details optional', async () => {
  const ui = open({ ...settings, enabled: true, model: true, modelOnly: true, pending: 12,
    recent: [{ id: 'm', title: 'Editor' }],
    suggestions: [{ id: 's', action: 'save', title: 'Travel', body: 'I prefer trains.' }] });
  await ui.ready;
  assert.match(ui.text(), /Automatic processing on.*12 messages queued for automatic processing.*Recently saved.*Optional suggestions/u);
  assert.doesNotMatch(ui.text(), /waiting|to review|needs review/iu);
  assert.equal(ui.details('Optional suggestions').open, false);
  assert.ok(!ui.details('Processing details').open);
  assert.deepEqual(ui.opened, []);
  ui.get('Editor').click();
  ui.get('Memory health').click();
  assert.deepEqual(ui.opened, ['m', 'health']);
  assert.deepEqual(ui.calls, []);
});

test('review shows correction direction and sends only server IDs, refreshing the graph on changes', async () => {
  const ui = open({ ...settings, enabled: true, scheduled: true, recent: [{ id: 'm', title: 'Editor' }],
    suggestions: [{ id: 's', action: 'supersedes', title: 'Editor', body: 'I prefer Vim.',
      targetTitle: 'Prior editor', targetBody: 'I prefer Zed.' }] });
  await ui.ready;
  assert.match(ui.text(), /I prefer Vim.*Replaces this earlier memory.*I prefer Zed/u);
  for (const label of ['Run now', 'Replace earlier memory', 'Dismiss', 'Archive']) await ui.get(label).click();
  assert.deepEqual(ui.calls, [{ action: 'run' }, { action: 'accept', id: 's' }, { action: 'dismiss', id: 's' }, { action: 'undo', id: 'm' }]);
  assert.equal(ui.refreshes(), 3);
});

test('late results stay out of the next profile and failed runs leave a retry path', async () => {
  const pending = Promise.withResolvers();
  const ui = open({ ...settings, enabled: true }, () => pending.promise);
  await ui.ready;
  const run = ui.get('Run now').click();
  await ui.get('Run now').click();
  assert.equal(ui.calls.length, 1);
  ui.profile.id = 'two';
  pending.resolve({ ...settings, enabled: true, recent: [{ id: 'm', title: 'Earlier profile' }] });
  await run;
  assert.doesNotMatch(ui.text(), /Earlier profile/u);
  assert.equal(ui.refreshes(), 0);

  const failure = open({ ...settings, enabled: true }, () => { throw new Error('Refresh and try again.'); });
  await failure.ready;
  await failure.get('Run now').click();
  assert.match(failure.text(), /Refresh and try again/u);
  await failure.get('Refresh').click();
  assert.doesNotMatch(failure.text(), /Refresh and try again/u);
});
