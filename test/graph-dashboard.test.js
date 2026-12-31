import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importRelationships, memoryGraph, planImport, profileExport, relationshipLabel } from '../public/memory-graph.js';

const note = (id, title = id) => ({ id, title, body: 'A decision', kind: 'Note' });
const kinds = ['Note'];

test('memory details show an editable status without an empty links section and respect link-imposed statuses', async () => {
  function element(tag, attrs, ...children) {
    return {
      tag, ...attrs, children, isConnected: true, dataset: {},
      get firstChild() { return this.children[0]; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      setAttribute(key, value) { this[key] = value; },
      removeAttribute(key) { delete this[key]; },
    };
  }
  let dialog, response = { links: [], suggestions: [], status: 'pinned' };
  const graph = memoryGraph({
    profile: { id: 'work' }, api: async () => response, element,
    button: (label, click, style, attrs) => element('button', { click, ...attrs }, label),
    select: (name, choices, value) => Object.assign(new EventTarget(), { value }),
    field: (label, input) => input, dialog: options => { dialog = options; },
  });
  const memory = note('one');
  const { panel, statusControl } = graph.details(memory, []);
  await Promise.resolve();
  assert.equal(panel.children.length, 0);
  assert.equal(statusControl.firstChild['aria-label'], 'Change status, currently Pinned');
  statusControl.firstChild.click();
  assert.equal(dialog.controls[0].value, 'pinned');
  assert.equal(typeof dialog.cancel, 'function');
  for (const [type, status] of [['supersedes', 'superseded'], ['contradicts', 'conflicting']]) {
    response = { status, links: [{ from: 'two', to: 'one', type, memory: note('two') }], suggestions: [] };
    const linked = graph.details(memory, []);
    await Promise.resolve();
    assert.equal(linked.statusControl.firstChild.dataset.status, status);
    assert.equal(linked.statusControl.firstChild.click, undefined);
    const related = linked.panel.children.find(row => row.tag === 'details');
    assert.equal(related.firstChild.children[0], 'Related memories (1)');
    assert.ok(!related.open);
    assert.ok(related.children.some(row => row.class === 'relation-row'));
  }
});

test('dashboard labels read in the direction of the viewed memory', () => {
  const link = { from: 'new', to: 'old', type: 'supersedes' };
  assert.equal(relationshipLabel(link, 'new'), 'Supersedes');
  assert.equal(relationshipLabel(link, 'old'), 'Superseded by');
  assert.equal(relationshipLabel({ ...link, type: 'depends_on' }, 'old'), 'Required by');
  assert.equal(relationshipLabel({ ...link, type: 'contradicts' }, 'old'), 'Contradicts');
});

test('portable profile keeps each edge once and remaps duplicate memories before restoring links', async () => {
  const edge = { from: 'first', to: 'second', type: 'part_of' };
  const data = profileExport({ name: 'Work' }, [
    { ...note('first'), status: 'pinned', graphVersion: 12, links: [edge] },
    note('duplicate', 'first '),
    { ...note('second'), links: [edge] },
  ]);
  assert.equal(data.format, 'memeriz.v2');
  assert.deepEqual(data.links, [edge]);
  assert.ok(data.memories.every(row => !('links' in row || 'graphVersion' in row)));
  data.links.push({ from: 'duplicate', to: 'first', type: 'related_to' });
  const plan = planImport(data, kinds);
  assert.equal(plan.items.length, 2);
  const result = await importRelationships(plan, ['existing', 'imported'], async batch => {
    assert.deepEqual(batch.links, [{ from: 'existing', to: 'imported', type: 'part_of' }]);
    assert.deepEqual(batch.statuses, [{ id: 'existing', status: 'pinned' }]);
    return { applied: 2, skipped: 0 };
  }, () => true);
  assert.deepEqual(result, { applied: 2, skipped: 1 });
});

test('merging an archived or superseded capture with its current copy preserves recall in both orders', async () => {
  for (const status of ['archived', 'superseded']) {
    const old = { ...note('old', 'Same'), status };
    const current = note('current', 'Same');
    const other = note('other');
    if (status === 'superseded') other.links = [{ from: 'other', to: 'old', type: 'supersedes' }];
    for (const records of [[old, current, other], [current, old, other]]) {
      const plan = planImport(profileExport({}, records), kinds);
      assert.equal(plan.items.length, 2);
      const result = await importRelationships(plan, ['same', 'other'], assert.fail, () => true);
      assert.deepEqual(result, { applied: 0, skipped: status === 'superseded' ? 1 : 0 });
    }
  }
});

test('replacement chains replay in chronological order across batches, before manual status changes', async () => {
  const ids = Array.from({ length: 32 }, (_, n) => 'id-' + n);
  const memories = ids.map(id => note(id));
  memories.at(-1).status = 'archived';
  const links = ids.slice(1).map((from, i) => ({ from, to: ids[i], type: 'supersedes' }));
  const plan = planImport({ format: 'memeriz.v2', memories, links: links.toReversed() }, kinds);
  const batches = [];
  const post = batch => {
    batches.push(batch);
    return { applied: batch.links.length + batch.statuses.length, skipped: 0 };
  };
  const result = await importRelationships(plan, ids, post, () => true);
  assert.deepEqual(result, { applied: 32, skipped: 0 });
  assert.equal(batches.length, 2);
  assert.equal(batches[0].links.length, 25);
  assert.deepEqual(batches.flatMap(b => b.links), links);
  assert.deepEqual(batches[1].statuses, [{ id: ids.at(-1), status: 'archived' }]);
  batches.length = 0;
  assert.equal(await importRelationships(plan, ids, post, () => !batches.length), null);
  assert.equal(batches.length, 1);
});

test('reject unbound references and cycles, and accept v1 as notes only', async () => {
  const memories = [note('a'), note('b')];
  const edge = { from: 'a', to: 'b', type: 'supersedes' };
  const plan = links => planImport({ format: 'memeriz.v2', memories, links }, kinds);
  assert.throws(() => plan([{ ...edge, to: 'unknown' }]), /outside this file/u);
  assert.throws(() => plan([edge, { ...edge, from: 'b', to: 'a' }]), /Circular/u);
  assert.throws(() => plan([{ ...edge, type: 'unknown' }]), /invalid/u);
  await assert.rejects(importRelationships(plan([edge]), ['ok', null], assert.fail, () => true), /unavailable/u);
  const legacy = planImport({ format: 'memeriz.v1', memories, links: [edge] }, kinds);
  assert.equal(legacy.items.length, 2);
  assert.deepEqual(legacy.links, []);
  assert.equal(legacy.flags.size, 0);
});
