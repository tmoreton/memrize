import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { applyHistory, compareHistory, planHistory, readHistoryFiles, reviewFile } from '../public/history-plan.js';
import { openReview } from '../public/history-review.js';

const source = (...messages) => ({ provider: 'Codex', key: 'private-id', title: 'Private project',
  messages: messages.map((text, i) => ({ text, role: 'user', at: 1000 + i, key: String(i), files: [] })) });
const saved = (body, id = 'old') => ({ body, id, kind: 'Workflow', version: 2, title: body });

test('review files contain no original paths, transcript, approval or mutation instructions', async () => {
  const input = source('Okay, we use SQLite.', 'What is the budget?', 'Contact dev@invalid.test', 'I prefer blue.');
  const plan = planHistory([input], 'files');
  const file = reviewFile(plan);
  assert.equal(file.analytics.withheld, 1);
  assert.equal(file.analytics.eligible, 3);
  assert.equal(file.items.length, 2);
  assert.doesNotMatch(JSON.stringify(file), /private-id|Private project|budget|invalid\.test|selected|threadId/iu);
  Object.assign(file.items[0], { selected: true, existing: saved('Hidden'), merge: saved('Bad'), duplicate: saved('Test') });
  file.mode = 'files';
  const reopened = planHistory(await readHistoryFiles([new File([JSON.stringify(file)], 'review.json')]), 'files');
  assert.equal(reopened.mode, 'memories');
  assert.ok(reopened.bundle && reopened.notes.every(n => n.review && !n.selected && !n.merge && !n.duplicate));
  assert.deepEqual(reopened.notes.map(n => n.title), ['Database · SQLite', 'Preference · blue']);
  assert.equal(reopened.threads[0].messages[1].at, 1003);
  for (const n of reopened.notes) n.selected = true;
  await applyHistory(reopened, () => assert.fail('Uploaded a review file automatically'), { sync: true });
  file.items[0].body = 'I prefer passwords with punctuation.';
  assert.throws(() => openReview(file), /unsafe/u);
});

test('exact matches are reusable for links without writing another memory', async () => {
  const plan = planHistory([source('We chose SQLite.', 'Reason: It works offline.')]);
  compareHistory(plan, [saved('we CHOSE   sqlite.')]);
  assert.equal(plan.notes[0].duplicate.id, 'old');
  assert.ok(!plan.notes[0].selected);
  plan.notes[0].selected = plan.links[0].selected = true;
  const sent = [];
  const result = await applyHistory(plan, async p => { sent.push(p); return { ids: ['new'], added: 1 }; });
  assert.equal(sent[0].notes.length, 1);
  assert.deepEqual(sent[1], { action: 'link', from: 'old', to: 'new', type: 'decided_because' });
  assert.deepEqual([result.reused, result.notes, result.links], [1, 1, 1]);
});

test('conflict and topic links to existing memories need separate approval', async () => {
  const plan = planHistory([source('I prefer light mode.', 'We use shipping labels for overnight freight.')]);
  compareHistory(plan, [saved('I prefer dark mode.'), saved('Shipping labels for parcel delivery.', 'labels')]);
  assert.ok(!plan.notes[0].selected && plan.notes[0].conflict.id === 'old');
  const conflict = plan.links.find(l => l.type === 'contradicts');
  assert.ok(conflict && !conflict.selected && conflict.existing.id === 'old');
  assert.ok(plan.links.some(l => l.existing?.id === 'labels' && !l.selected));
  plan.notes[0].selected = true;
  conflict.selected = true;
  const requests = [];
  await applyHistory(plan, async payload => {
    requests.push(payload);
    return { ids: ['decision', 'topic'], added: 1 };
  });
  assert.deepEqual(requests.at(-1), { action: 'link', from: 'decision', to: 'old', type: 'contradicts' });
});

test('an approved merge survives a later failed write, rejects target collisions and uses optimistic versions', async () => {
  const plan = planHistory([source('We use the same shipping labels for overnight freight.', 'I prefer short reports.')]);
  const record = saved('We use shipping labels for overnight freight.');
  compareHistory(plan, [record]);
  const [note, next] = plan.notes;
  assert.ok(note.similar && !note.selected);
  note.selected = true;
  note.merge = record;
  next.merge = record;
  let merges = 0;
  const merge = async (target, n) => {
    assert.equal(target.version, 2);
    assert.equal(n, note);
    merges++;
    return target.id;
  };
  const fail = () => { throw new Error('outage'); };
  await assert.rejects(applyHistory(plan, fail, { merge }), /overlapping/u);
  assert.equal(merges, 0);
  delete next.merge;
  await assert.rejects(applyHistory(plan, fail, { merge }), /outage/u);
  const retry = await applyHistory(plan, () => ({ added: 1, ids: ['fresh'] }), { merge });
  assert.equal(merges, 1);
  assert.equal(retry.notes, 1);
  assert.equal(retry.skipped, 1);
});

test('normalized duplicates across threads share a single write and retain both conversation references', async () => {
  const plan = planHistory([source('We use SQLite.'), { ...source('WE USE SQLITE.'), key: 'another' }], 'conversations');
  const posts = [];
  await applyHistory(plan, async p => { posts.push(p); return { ids: ['shared'], added: 1 }; });
  assert.deepEqual(posts.map(p => p.action), ['notes', 'messages', 'messages']);
  assert.equal(posts[0].notes.length, 1);
  for (const p of posts.slice(1)) assert.deepEqual(p.messages[0].memoryIds, ['shared']);
});

test('local review requires no grant, confines sources and cannot replace an existing or linked file', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'memrize-review-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const project = join(folder, 'work'), from = join(folder, 'sessions');
  await mkdir(project);
  await mkdir(from);
  const line = (cwd, content) => JSON.stringify({ type: 'user', sessionId: 'demo', message: { content }, cwd });
  await writeFile(join(from, 'demo.jsonl'), [line(project, 'Okay, we use SQLite.'), line(project, 'My password is synthetic.')].join('\n'));
  await writeFile(join(from, 'private.jsonl'), line(folder, 'We use another database.'));
  const review = join(folder, 'review.json');
  const run = (file, ...args) => promisify(execFile)(process.execPath, ['scripts/history-sync.mjs',
    '--source', from, '--project', project, '--review', file, ...args]);
  const result = await run(review);
  assert.doesNotMatch(result.stdout, /SQLite|synthetic|another database/iu);
  const json = await readFile(review, 'utf8');
  assert.doesNotMatch(json, /synthetic|another database/iu);
  assert.equal(JSON.parse(json).items[0].body, 'we use SQLite.');
  if (process.platform !== 'win32') {
    assert.equal((await stat(review)).mode & 0o777, 0o600);
    const link = join(folder, 'link.json');
    await symlink(review, link);
    await assert.rejects(run(link));
  }
  await assert.rejects(run(review));
  await assert.rejects(run(join(project, 'unsafe.json')));
  await assert.rejects(run(join(folder, 'unsafe.json'), '--apply'));
  assert.equal(await readFile(review, 'utf8'), json);
});

test('explicit project names suggest reviewable links in either order and scope conflicting decisions', () => {
  const project = 'I maintain Orchard.', choice = 'We use SQLite for Orchard.';
  for (const messages of [[choice, project], [project, choice]]) {
    const plan = planHistory([source(...messages, 'We use PostgreSQL for billing.')]);
    assert.ok(plan.notes.every(n => n.selected && !n.localConflict));
    assert.deepEqual(plan.links.map(l => [l.from, l.to, l.type, l.selected]),
      [[messages.indexOf(choice), messages.indexOf(project), 'related_to', false]]);
  }
  const other = saved('We use PostgreSQL for billing.');
  const plan = planHistory([source(choice)]);
  compareHistory(plan, [other, { ...saved(project, 'project'), title: 'Project · Orchard' }]);
  assert.ok(plan.notes[0].selected);
  assert.equal(plan.links.length, 1);
  assert.equal(plan.links[0].existing.id, 'project');
  assert.equal(plan.links[0].selected, false);
  const same = planHistory([source('We use PostgreSQL for Orchard.', choice)]);
  assert.equal(same.links[0].type, 'contradicts');
  assert.ok(same.notes.every(n => !n.selected && n.review));
});
