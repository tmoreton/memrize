import test from 'node:test';
import assert from 'node:assert/strict';
import { mapOverview, mapSources } from '../public/map-overview.js';
import { network } from '../public/map-layout.js';

const synced = { version: 1, source: 'agent', sourceLabel: 'Codex · Sync · Laptop' };
const row = (id, title, fields = {}) => ({ id, title, updatedAt: 12, kind: 'Fact', links: [], ...fields });

test('highlights give old synced sentences subject titles and keep work, identity and preferences discoverable', () => {
  const items = [
    row('a', 'My name is Avery.', synced),
    row('b', 'I am working on Orchard.', { synced: true }),
    row('c', 'We use SQLite for Orchard.', { ...synced, kind: 'Workflow' }),
    row('d', 'Theme · dark mode', { ...synced, kind: 'Preference' }),
    row('e', 'Orchardville'),
    row('f', 'We need to test it.', synced),
    row('g', 'I have a preview installed.', { synced: true }),
    row('h', 'Retired', { status: 'archived' }),
    row('i', 'Old plan', { status: 'superseded' }),
  ];
  const original = structuredClone(items);
  const { rows, choices, groups } = mapOverview(items);
  assert.deepEqual(rows.map(r => r.title), ['Name · Avery', 'Project · Orchard', 'Database · SQLite for Orchard',
    'Theme · dark mode', 'Orchardville']);
  assert.deepEqual(choices, ['About', 'Projects', 'Preferences', 'Workflows', 'Facts']);
  assert.deepEqual(groups.get('Projects').map(r => r.id), ['b', 'c']);
  assert.equal(network(rows).edges.length, 0);
  assert.deepEqual(items, original);
});

test('manual imports, edits, pins, conflicts and confirmed links survive the highlight filter', () => {
  const text = 'I am logged in.';
  const link = { from: 'a', to: 'b', type: 'part_of' };
  const rows = [
    row('a', text, { ...synced, links: [link] }),
    row('b', 'Project · Orchard', { links: [link] }),
    row('c', text, { ...synced, version: 2 }),
    row('d', text, { ...synced, source: 'user', sourceLabel: 'Codex · History import' }),
    row('e', text, { ...synced, status: 'pinned' }),
    row('f', text, { ...synced, status: 'conflicting' }),
    row('g', text, { ...synced, sourceLabel: 'Codex' }),
  ];
  const result = mapOverview(rows);
  assert.deepEqual(result.rows, rows);
  assert.equal(network(result.rows).edges.length, 1);
  assert.deepEqual(result.groups.get('Projects').map(r => r.id), ['a', 'b']);
});

test('generic sessions can use a linked subject without changing source titles or exposing missing links', () => {
  const rows = [row('a', 'I work as an engineer.', synced)];
  const thread = { id: 't', title: 'Codex session · 2025-01-07T08:42Z', messages: [{ memoryIds: ['a'] }] };
  const resources = { files: [], conversations: [thread, { ...thread, title: 'Explicit title' },
    { ...thread, messages: [{ memoryIds: ['missing'] }] }] };
  assert.deepEqual(mapSources(rows, resources).conversations.map(t => t.title),
    ['Role · engineer · Codex', 'Explicit title', 'Codex session · 2025-01-07T08:42Z']);
  assert.equal(thread.title, 'Codex session · 2025-01-07T08:42Z');
});

test('a short or abbreviated project heading still includes its confirmed neighbors', () => {
  for (const title of ['Project · AI', 'Project · A long name…']) {
    const edge = { from: 'x', to: 'p', type: 'part_of' };
    const result = mapOverview([row('p', title, { links: [edge] }), row('x', 'Exporter', { links: [edge] }), row('y', 'A long name')]);
    assert.deepEqual(result.groups.get('Projects').map(r => r.id), ['p', 'x']);
  }
});
