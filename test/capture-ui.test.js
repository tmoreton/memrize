import assert from 'node:assert/strict';
import test from 'node:test';
import { allThreads } from '../public/capture-scope.js';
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
  const lower = {};
  const form = captureApproval(projects, 'Amazon Nova Lite', lower);
  const radio = value => nodes.find(n => n.tag === 'input' && n.value === value);
  const control = name => nodes.find(n => n['aria-label'] === name);
  assert.ok(radio('full').checked && lower.hidden);
  const customize = nodes.find(n => n.className === 'capture-customize');
  assert.ok(!customize.open);
  assert.match(customize.children[0].textContent, /Codex and Claude Code.*current and future projects and projectless chats/u);
  assert.deepEqual(approval.parse(form.value()), {
    scope: allThreads(), projects, includeExisting: true, model: true, files: true, organizer: true,
  });
  change(control('Codex projects'), 'value', 'selected');
  assert.throws(() => form.value(), /Select a Codex project/u);
  assert.ok(customize.open);
  change(radio(projects[0].id), 'checked', true);
  change(control('Codex projectless chats'), 'checked', false);
  change(control('Claude Code projects'), 'value', 'none');
  change(nodes.find(n => n.name === 'includeExisting'), 'checked', false);
  nodes.find(n => n.className === 'capture-grid').dispatchEvent(new Event('change'));
  assert.match(customize.children[0].textContent, /Codex · 1 selected project \/ Claude Code · projectless chats/u);
  const selected = approval.parse(form.value());
  assert.equal(selected.includeExisting, false);
  assert.deepEqual(selected.scope, { Codex: { projects: [projects[0].id], projectless: false },
    'Claude Code': { projects: [], projectless: true } });
  selected.scope.Codex.projects = [projects[1].id];
  assert.equal(approval.safeParse(selected).success, false);
  assert.equal(approval.safeParse({ ...form.value(), model: false }).success, false);
  radio('full').checked = false;
  change(radio('lower'), 'checked', true);
  assert.equal(lower.hidden, false);
  assert.equal(nodes.find(n => n.className === 'capture-options').hidden, true);
  assert.equal(form.value(), undefined);
});

test('capture status distinguishes an idle installer, a paused grant and a failed model', () => {
  const data = { files: true, organizer: true, revision: 'current' };
  assert.match(syncStatus(data), /Waiting/u);
  data.report = { revision: 'current', at: Date.now(), issue: 'model' };
  assert.match(syncStatus(data), /Model unavailable/u);
  assert.match(syncStatus({ ...data, report: { ...data.report, issue: 'review' } }), /Retrying/u);
  assert.match(syncStatus({ ...data, paused: true }), /paused/u);
  assert.match(syncStatus({ ...data, files: false }), /File access is off/u);
  assert.match(syncStatus({ ...data, organizer: false }), /Organizer is off/u);
  assert.match(syncStatus({ ...data, revision: 'new' }), /Waiting/u);
});
