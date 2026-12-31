import assert from 'node:assert/strict';
import test from 'node:test';
import { allThreads, captureHealth, helperVersion } from '../public/capture-scope.js';
import { bindProfileDraft, profileStatus } from '../public/automatic-memory.js';
import { captureApproval as approval } from '../src/capture.js';

// The workspace's shared dialog registers its event handlers on import.
globalThis.document = { querySelector: () => new EventTarget() };
test.after(() => { delete globalThis.document; });
const { captureApproval, syncStatus } = await import('../public/capture-ui.js');

test('one approval defaults to both histories, supports individual projects and removes capture on lower access', () => {
  const nodes = [];
  document.createElement = tag => {
    const node = Object.assign(new EventTarget(), { tag, children: [],
      setAttribute(key, value) { this[key] = key === 'checked' || value; },
      append(...children) { this.children.push(...children); },
    });
    nodes.push(node);
    return node;
  };
  const change = (node, key, value) => {
    node[key] = value;
    node.dispatchEvent(new Event('change'));
  };
  const projects = ['Codex', 'Claude Code'].map((provider, i) => ({
    provider, name: 'Garden', id: String(i).repeat(24),
  }));
  const picker = Object.assign(new EventTarget(), { value: 'new' });
  const drafts = bindProfileDraft([{ id: 'work', captureDefault: false }, { id: 'personal', captureDefault: true }], picker,
    enabled => captureApproval(projects, 'Amazon Nova Lite', {}, enabled), () => {});
  assert.ok(drafts().value()?.model);
  change(picker, 'value', 'work');
  assert.equal(drafts().value(), undefined);
  change(picker, 'value', 'personal');
  const form = drafts();
  const radio = value => nodes.findLast(n => n.tag === 'input' && n.value === value);
  const control = name => nodes.findLast(n => n['aria-label'] === name);
  const lower = form.panel.children.at(-1);
  assert.ok(radio('full').checked && lower.hidden);
  const customize = nodes.findLast(n => n.className === 'capture-customize');
  assert.ok(!customize.open);
  assert.match(customize.children[0].textContent, /Codex and Claude Code.*current and future projects and projectless chats/u);
  assert.deepEqual(approval.parse(form.value()), {
    scope: allThreads(), projects, includeExisting: true, model: true, files: false, resumeAtLogin: true, organizer: true,
  });
  change(nodes.findLast(n => n.name === 'shareFiles'), 'checked', true);
  change(nodes.findLast(n => n.name === 'resumeAtLogin'), 'checked', false);
  assert.equal(form.value().files, true);
  assert.equal(form.value().resumeAtLogin, false);
  change(control('Codex projects'), 'value', 'selected');
  assert.throws(() => form.value(), /Select a Codex project/u);
  assert.ok(customize.open);
  change(radio(projects[0].id), 'checked', true);
  change(control('Codex projectless chats'), 'checked', false);
  change(control('Claude Code projects'), 'value', 'none');
  change(nodes.findLast(n => n.name === 'includeExisting'), 'checked', false);
  nodes.findLast(n => n.className === 'capture-grid').dispatchEvent(new Event('change'));
  assert.match(customize.children[0].textContent, /Codex · 1 selected project \/ Claude Code · projectless chats/u);
  const selected = approval.parse(form.value());
  assert.equal(selected.includeExisting, false);
  assert.deepEqual(selected.scope, { Codex: { projects: [projects[0].id], projectless: false },
    'Claude Code': { projects: [], projectless: true } });
  change(picker, 'value', 'new');
  assert.equal(drafts().value().files, false);
  assert.equal(drafts().value().includeExisting, true);
  assert.deepEqual(drafts().value().scope, allThreads());
  change(picker, 'value', 'personal');
  assert.deepEqual(drafts().value(), selected);
  selected.scope.Codex.projects = [projects[1].id];
  assert.equal(approval.safeParse(selected).success, false);
  assert.equal(approval.safeParse({ ...form.value(), model: false }).success, false);
  radio('full').checked = false;
  change(radio('lower'), 'checked', true);
  assert.equal(lower.hidden, false);
  assert.equal(nodes.findLast(n => n.className === 'capture-options').hidden, true);
  assert.equal(form.value(), undefined);
});

test('profile status distinguishes an approval, an actual lookup, and a recent sync', () => {
  const now = Date.now();
  const reader = { permission: 'read', lastSearchAt: now };
  const sync = { managedCapture: true, permission: 'edit', autoSave: true, health: { state: 'active', lastCheckAt: now - 120000 } };
  assert.equal(profileStatus([]).state, 'empty');
  assert.equal(profileStatus([{ id: 'chatgpt', lastLookupAt: now }]).state, 'empty');
  assert.equal(profileStatus([{ ...sync, expiresAt: now }], now).state, 'empty');
  assert.equal(profileStatus([{ ...sync, createdAt: now - 4 * 86400000, expiresAt: now + 1000 }], now).state, 'expiring');
  assert.equal(profileStatus([{ ...sync, createdAt: now, expiresAt: now + 1000 }], now).state, 'active');
  assert.equal(profileStatus([{ permission: 'read' }]).state, 'waiting');
  assert.equal(profileStatus([reader]).label, 'Read-only access');
  assert.match(profileStatus([reader, sync], now).label, /Automatic memory active.*2 min ago/u);
  assert.equal(profileStatus([{ ...reader, permission: 'edit', autoSave: true }]).label, 'Automatic memory on');
  assert.equal(profileStatus([{ ...sync, health: { state: 'starting' } }]).state, 'starting');
  for (const [processing, label] of [['off', 'Automatic memory off'], ['manual', 'Manual processing'], ['unknown', 'Memory status unavailable']]) {
    assert.equal(profileStatus([{ ...reader, permission: 'edit', autoSave: true, processing }]).label, label);
  }
  assert.equal(profileStatus([sync, { ...sync, health: { state: 'stale' } }]).state, 'stale');
  assert.equal(profileStatus([{ ...sync, health: { state: 'paused' } }]).state, 'paused');
});

test('health reports missed check-ins, new scopes and old helpers without exposing project or message details', () => {
  const now = Date.now(), old = now - 11 * 60000;
  const info = { files: false, requiresFiles: false, organizer: true, revision: 'v1', createdAt: old,
    resumeAtLogin: true, projects: [{ name: 'Orchard' }], report: { at: old, revision: 'v1', queued: 7 } };
  assert.deepEqual(captureHealth(info, now), { state: 'stale', lastCheckAt: old, updateAvailable: true,
    resumeAtLogin: true, loginInstalled: false });
  assert.equal(captureHealth({ ...info, revision: 'v2', updatedAt: now }, now).state, 'starting');
  const report = { ...info.report, at: now, version: helperVersion, loginInstalled: true };
  assert.deepEqual(captureHealth({ ...info, report }, now), { state: 'active', lastCheckAt: now,
    updateAvailable: false, resumeAtLogin: true, loginInstalled: true });
});

test('capture status distinguishes an idle installer, a paused grant and a failed model', () => {
  const data = { files: true, organizer: true, revision: 'current' };
  assert.match(syncStatus(data), /Waiting/u);
  data.report = { revision: 'current', at: Date.now(), issue: 'model' };
  assert.match(syncStatus(data), /Model unavailable/u);
  assert.match(syncStatus({ ...data, report: { ...data.report, issue: 'review' } }), /Retrying/u);
  assert.match(syncStatus({ ...data, paused: true }), /paused/u);
  assert.match(syncStatus({ ...data, files: false }), /File access is off/u);
  assert.match(syncStatus({ ...data, organizer: false }), /Automatic memory off/u);
  assert.match(syncStatus({ ...data, revision: 'new' }), /Waiting/u);
});
