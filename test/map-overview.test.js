import test from 'node:test';
import assert from 'node:assert/strict';
import { mapOverview, mapSections, mapSources } from '../public/map-overview.js';
import { network } from '../public/map-layout.js';
import { relationshipLabel } from '../public/memory-graph.js';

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

test('individual project filters combine mentions with confirmed links and keep titles distinct', () => {
  const link = { from: 'db', to: 'a', type: 'part_of' };
  const stale = { from: 'x', to: 'b', type: 'part_of' };
  const items = [
    row('a', 'Project · Orchard', { links: [link] }), row('b', 'Project · Blue Sky'),
    row('db', 'Database · SQLite', { links: [link] }), row('x', 'Other', { links: [stale] }),
    row('d', 'Decision · Offline mode for Blue Sky'), row('e', 'Blue Skyfall'),
    row('f', 'Project · Retired', { status: 'archived' }),
  ];
  const { groups, projectChoices } = mapOverview(items);
  assert.deepEqual(projectChoices, [['project-b', 'Project · Blue Sky'], ['project-a', 'Project · Orchard']]);
  assert.deepEqual(groups.get('project-a').map(r => r.id), ['a', 'db']);
  assert.deepEqual(groups.get('project-b').map(r => r.id), ['b', 'd']);
  assert.equal(network(groups.get('project-b')).edges.length, 0);
  assert.deepEqual(groups.get('Decisions').map(r => r.id), ['d']);
  const repeated = mapOverview([...items, row('c', 'Project · Blue Sky')]);
  assert.deepEqual(repeated.groups.get('project-b').map(r => r.id), ['b']);
  assert.deepEqual(repeated.groups.get('project-c').map(r => r.id), ['c']);
});

test('highlights give each active memory one place and each confirmed relationship one directional label', () => {
  const links = [
    { from: 'role', to: 'name', type: 'related_to' },
    { from: 'role', to: 'project', type: 'related_to' },
    { from: 'db', to: 'project', type: 'part_of' },
    { from: 'db', to: 'project', type: 'depends_on' },
    { from: 'project', to: 'editor', type: 'depends_on' },
    { from: 'db', to: 'editor', type: 'related_to' },
    { from: 'project', to: 'old', type: 'supersedes' },
  ];
  const items = [row('name', 'Name · Avery'), row('role', 'Role · Designer', { status: 'pinned' }),
    row('project', 'Project · Orchard'), row('db', 'Database · SQLite', { kind: 'Workflow' }),
    row('editor', 'Editor · Helix', { kind: 'Preference' }), row('old', 'Obsolete', { status: 'superseded' }),
    row('s', 'A skill', { kind: 'Skill' }), row('t', 'Theme · Dark', { kind: 'Preference' }),
  ].map(item => ({ ...item, links: links.filter(link => link.from === item.id || link.to === item.id) }));
  const original = structuredClone(items);
  const sections = rows => mapSections(network(mapOverview(rows).rows, 20));
  const result = sections(items);
  assert.deepEqual(result, sections(items.toReversed()));
  assert.deepEqual(result.map(s => s.category), ['About', 'Projects', 'Preferences', 'Skills']);
  assert.deepEqual(result[0].roots.map(entry => entry.row.id), ['name']);
  const project = result[1].roots[0];
  assert.equal(project.row.id, 'project');
  assert.deepEqual(project.branches.map(({ edge }) => relationshipLabel(edge, project.row.id)).sort(), ['Depends on', 'Includes']);
  const roots = result.flatMap(s => s.roots);
  const all = [...roots, ...roots.flatMap(entry => entry.branches.map(branch => branch.peer))];
  assert.deepEqual(all.map(entry => entry.row.id).sort(), ['db', 'editor', 'name', 'project', 'role', 's', 't']);
  const represented = all.flatMap(entry => [...entry.branches, ...entry.links].map(link => link.edge));
  assert.equal(represented.length, links.length - 1);
  assert.deepEqual(new Set(represented), new Set(links.slice(0, -1)));
  assert.deepEqual(items, original);
});
