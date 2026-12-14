import test from 'node:test';
import assert from 'node:assert/strict';
import { profileOverview, profileSections } from '../public/profile-overview.js';

const topic = (id, title, topic = 'Facts', provisional = false) => ({ id, title, topic, provisional, kind: 'Fact',
  updatedAt: 42, evidence: [{ id, title, pending: provisional }] });
const orchard = topic('a', 'Project · Orchard', 'Projects');
const db = topic('b', 'Database · SQLite', 'Workflows');
const studio = topic('c', 'Studio · Accessible design', 'About', true);
const inferred = { id: 'review-link', from: db.id, to: orchard.id, type: 'part_of', confirmed: false };
const data = { entities: [db, orchard, studio], edges: [inferred], activity: [] };

function render(input = data, activity = false) {
  let dialog;
  const events = [];
  const element = (tag, attrs, ...children) => Object.assign(new EventTarget(), attrs, { tag, children,
    append(...rows) { this.children.push(...rows); } });
  const walk = rows => rows.flatMap(node => [node, ...walk(node.children ?? [])]);
  const graph = profileOverview({ data: input, activity, element, dateLong: { format: at => 'Time ' + at },
    button: (label, click) => element('button', { click }, label), dialog: form => { dialog = form; },
    loadMemory: id => events.push(['load', id]), organize: id => events.push(['review', id]),
    updateLink: (id, action) => events.push([action, id]) });
  const content = nodes => walk(nodes).filter(item => typeof item === 'string').join(' ');
  return { events, graph, content, dialog: () => dialog,
    control: (label, nodes = graph) => walk(nodes).find(n => n.tag === 'button' && content(n.children).includes(label)) };
}

test('overview displays each connection once with projects above active branches and dormant projects last', () => {
  const old = { ...topic('d', 'Project · Atlas', 'Projects'), dormant: true, updatedAt: 88 };
  const cyclic = { entities: [old, ...data.entities], edges: [inferred,
    { from: 'd', to: 'a', type: 'related_to', confirmed: true },
    { from: 'a', to: 'c', type: 'related_to', confirmed: true },
    { from: 'c', to: 'd', type: 'related_to', confirmed: true },
    { from: 'missing', to: 'a', type: 'part_of', confirmed: true }] };
  const original = structuredClone(cyclic);
  const sections = profileSections(cyclic);
  assert.deepEqual(sections.map(s => s.topic), ['About', 'Projects']);
  assert.deepEqual(sections[1].items.map(i => i.row.id), ['a', 'd']);
  assert.equal(sections.flatMap(s => s.items.flatMap(i => i.branches)).length, 4);
  assert.equal(sections[1].items[0].branches.at(-1).row.id, 'b');
  assert.deepEqual(original, cyclic);
});

test('pending evidence opens review, memory evidence opens the saved item, and inferred links require owner action', () => {
  const view = render();
  view.control('Accessible design').click();
  view.control('Orchard').click();
  const branch = view.control('SQLite');
  assert.match(view.content([branch]), /Includes · Database SQLite Suggested link/u);
  branch.click();
  assert.equal(view.dialog().action, 'Confirm link');
  assert.deepEqual(view.events, [['review', 'c'], ['load', 'a']]);
  view.dialog().submit();
  branch.click();
  view.dialog().extra[0].click();
  assert.equal(view.dialog().action, 'Dismiss link');
  view.dialog().submit();
  assert.deepEqual(view.events.slice(2), [['confirmLink', 'review-link'], ['dismissLink', 'review-link']]);
});

test('grouped evidence exposes source actions without treating a pending suggestion as a memory', () => {
  const merged = { ...orchard, evidence: [...orchard.evidence, { id: 'review', pending: true, title: 'Orchard migration' }] };
  const view = render({ ...data, entities: [merged, db], edges: [{ ...inferred, id: undefined }] });
  view.control('Orchard').click();
  assert.equal(view.dialog().controls.length, 2);
  view.control('Orchard migration', view.dialog().controls).click();
  assert.deepEqual(view.events, [['review', 'review']]);
  view.control('SQLite').click();
  assert.equal(view.dialog().submit, undefined);
  const confirmed = render({ ...data, edges: [{ ...inferred, confirmed: true }] });
  confirmed.control('SQLite').click();
  assert.equal(confirmed.dialog().title, 'Confirmed connection');
  assert.equal(confirmed.dialog().submit, undefined);
});

test('activity shows dated runs in descending order and retains distinct suggested and saved items', () => {
  const run = { at: 20, processed: 12, added: 3, linked: 1, duplicates: 1, skipped: 8 };
  const view = render({ ...data, activity: [run, { ...run, at: 90, proposed: 2, promoted: 1 }] }, true);
  assert.match(view.content(view.graph), /Time 90 3 saved, including 1 promoted · 2 proposed · 1 linked .*Time 20 3 saved · 1 linked/u);
  view.control('Accessible design').click();
  view.control('SQLite').click();
  assert.deepEqual(view.events, [['review', 'c'], ['load', 'b']]);
});
