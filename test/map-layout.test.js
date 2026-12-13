import assert from 'node:assert/strict';
import test from 'node:test';
import { importance, layout, network } from '../public/map-layout.js';

const now = 1_800_000_000_000;
const row = (id, fields = {}) => ({ id, kind: 'Note', title: id, updatedAt: now, links: [], status: 'active', ...fields });

test('map prominence favors pins, unique neighbors and recency, and downweights retired notes', () => {
  const score = fields => importance(row('a', fields), now);
  const link = { from: 'a', to: 'b', type: 'depends_on' };
  const links = [link, { from: 'c', to: 'a', type: 'part_of' }];
  assert.ok(score({ status: 'pinned' }) > score({ links }));
  assert.ok(score({ links }) > score({ links: [link] }));
  assert.equal(score({ links: [link] }), score({ links: [link, { ...link, type: 'related_to' }] }));
  assert.ok(score({}) > score({ updatedAt: now - 30 * 86_400_000 }));
  for (const status of ['archived', 'superseded']) assert.ok(score({ links, status }) < score({ links }));
});

test('the map includes singletons and draws only confirmed edges with both endpoints in view', () => {
  const one = { from: 'a', to: 'b', type: 'decided_because' };
  const two = { from: 'b', to: 'a', type: 'part_of' };
  const removed = { from: 'b', to: 'c', type: 'contradicts' };
  const rows = [row('a', { links: [one, two] }), row('b', { links: [one, two, removed] }), row('c')];
  const graph = network(rows, now);
  assert.equal(graph.nodes.length, 3);
  assert.deepEqual(new Set(graph.edges.map(item => item.edge)), new Set([one, two]));
  assert.equal(graph.nodes.find(n => n.row.id === 'c').neighbors.size, 0);
  assert.equal(graph.nodes.find(n => n.row.id === 'b').neighbors.size, 1);
  assert.equal(network(rows.slice(1), now).edges.length, 0);
});

test('layout is deterministic across page order and fits disconnected profiles on phones and desktops', () => {
  const rows = Array.from({ length: 610 }, (_, i) => row('id-' + i));
  for (let i = 0; i < 30; i++) {
    const from = rows[i], to = rows[(i + 1) % 30];
    const edge = { from: from.id, to: to.id, type: 'related_to' };
    from.links.push(edge);
    to.links.push(edge);
  }
  const snapshot = JSON.stringify(rows);
  for (const [width, height] of [[246, 328], [1100, 640]]) {
    function positions(items) {
      const graph = network(items, now);
      layout(graph, width, height);
      return graph.nodes.map(({ x, y }) => [x, y]);
    }
    assert.deepEqual(positions([]), []);
    assert.deepEqual(positions([row('single')]), [[0, 0]]);
    const result = positions(rows);
    assert.ok(result.every(([x, y]) => Math.abs(x) <= width / 2 + .01 && Math.abs(y) <= height / 2 + .01));
    assert.deepEqual(result, positions(rows.toReversed()));
    assert.equal(new Set(result.map(([x, y]) => x + ',' + y)).size, rows.length);
  }
  assert.equal(JSON.stringify(rows), snapshot);
});
