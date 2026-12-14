import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyCommands, reviewQueues, stageEdit } from '../public/history-ui.js';
import { compareHistory, openReview, reviewFormat } from '../public/history-review.js';

const record = { id: 'saved', version: 3, title: 'Workspace', kind: 'Workflow', body: 'We use PostgreSQL.' };

test('history commands separate local review, preview and continuous sync', () => {
  for (const agent of ['claude', 'codex', 'both']) {
    const { preview, watch, review } = historyCommands(agent, 'memories', false);
    assert.match(preview, /--connection "\/path\/to\/private.json" --mode memories$/);
    assert.doesNotMatch(preview, /--apply|--watch|--include-existing|--files|--model/);
    assert.equal(watch, preview + ' --apply --watch');
    assert.match(review, /--review "/);
    assert.doesNotMatch(review, /--apply|--watch|--connection|--include-existing|--files|--model/);
    for (const command of [preview, review]) {
      assert.equal(command.includes('$HOME/.codex/sessions'), agent !== 'claude');
      assert.equal(command.includes('$HOME/.claude/projects'), agent !== 'codex');
    }
  }
});

test('only the requested sync scope and explicit history choice change the preview', () => {
  const files = historyCommands('both', 'files', true);
  const conversations = historyCommands('both', 'conversations', false);
  assert.match(files.preview, /--mode files --files docs --include-existing$/);
  assert.match(conversations.preview, /--mode conversations$/);
  assert.equal(files.review, conversations.review);
  assert.throws(() => historyCommands('other', 'files'), /supported/);
  assert.throws(() => historyCommands('claude', 'files --apply'), /supported/);
});

test('temporary inbox is an explicit sync scope with its own preview and no file uploads', () => {
  const inbox = historyCommands('codex', 'inbox', false);
  assert.match(inbox.preview, /--mode inbox$/u);
  assert.equal(inbox.watch, inbox.preview + ' --apply --watch');
  assert.doesNotMatch(inbox.watch, /--files|--include-existing|--model/u);
  assert.equal(inbox.review, historyCommands('codex', 'memories', false).review);
  assert.throws(() => historyCommands('codex', 'inbox --apply', false), /supported/u);
});

function bundle(items) {
  const threads = openReview({ format: reviewFormat, analytics: { eligible: 5, withheld: 2 },
    items: items.map((item, message) => ({
      provider: 'Codex', role: 'user', source: 0, message, at: null,
      category: 'Workflow', kind: 'Workflow', confidence: 'medium', ...item,
    })) });
  return compareHistory(threads.reviewPlan, [record]);
}

test('review queues count suggestions needing action without granting approval', () => {
  const data = bundle([
    { body: record.body },
    { body: 'We use PostgreSQL!', model: true },
    { body: 'We use MySQL.', context: true },
    { body: 'I prefer a compact layout.', redacted: true },
  ]);
  const totals = Object.fromEntries(reviewQueues(data).map(({ key, total }) => [key, total]));
  assert.deepEqual(totals, { all: 4, review: 3, duplicate: 2, conflict: 1, model: 1, privacy: 1, context: 1, edited: 0 });
  assert.ok(data.notes.every(n => !n.selected));
  assert.ok(data.links.every(link => !link.selected));
});

test('merging stages one versioned update and resets affected link approvals', () => {
  const data = bundle([{ body: 'We use MySQL.' }, { body: 'We use SQLite.' }]);
  const link = data.links.find(l => l.existing && l.from === 0);
  link.selected = true;
  const [note, other] = data.notes;
  stageEdit(data, note, '  We migrated to MySQL.  ', 'Workflow', [record], record);
  assert.equal(note.merge, record);
  assert.equal(note.body, 'We migrated to MySQL.');
  assert.equal(note.title, record.title);
  assert.equal(note.selected, true);
  assert.equal(note.conflict, undefined);
  assert.equal(link.selected, false);
  assert.equal(record.body, 'We use PostgreSQL.');
  assert.throws(() => stageEdit(data, other, 'We migrated to SQLite.', 'Workflow', [record], record), /another merge/);
  assert.equal(other.selected, false);
});

test('editing regenerates topic titles for both legacy and current automatic merge captions', () => {
  for (const title of [record.body, 'Database · PostgreSQL']) {
    const saved = { ...record, title };
    const data = bundle([{ body: 'We chose SQLite.' }]);
    const [note] = data.notes;
    stageEdit(data, note, 'We use SQLite for Orchard.', 'Workflow', [saved], saved);
    assert.equal(note.title, 'Database · SQLite for Orchard');
    assert.equal(saved.title, title);
    assert.equal(note.merge, saved);
  }
});

test('editing rejects sensitive text, duplicate notes and stale merges before changing selection', () => {
  const data = bundle([{ body: 'We use MySQL.' }, { body: 'A second suggestion.' }]);
  const [note] = data.notes;
  const edit = (value, merge) => stageEdit(data, note, value, 'Fact', [record], merge);
  assert.throws(() => edit('My password is unsafe.'), /sensitive/);
  assert.throws(() => edit('a  second suggestion.'), /Another suggestion/);
  assert.throws(() => edit('WE USE postgresql.'), /already saved/);
  assert.throws(() => edit('Updated workflow.', { ...record, version: 1 }), /unavailable/);
  assert.throws(() => edit(' '), /4,000/);
  assert.equal(note.selected, false);
  assert.equal(note.body, 'We use MySQL.');
  edit('I work on the support team.');
  assert.equal(note.kind, 'Fact');
  assert.equal(note.title, 'Team · support team');
  assert.equal(note.selected, true);
  assert.equal(note.edited, true);
  assert.equal(note.merge, undefined);
});
