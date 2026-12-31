import assert from 'node:assert/strict';
import test from 'node:test';
import { durableHistory, excludedChat, extractHistory, parseHistory, privacyReasons, redactForReview, sensitive } from '../public/history-read.js';
import { applyHistory, planHistory } from '../public/history-plan.js';

const thread = (...input) => ({ title: 'Example chat', provider: 'Codex', key: 'session',
  messages: input.map((text, i) => ({ role: typeof text === 'string' ? 'user' : 'assistant',
    text: typeof text === 'string' ? text : text[0], files: [], key: String(i), at: i + 1 })) });

test('only a direct user opt-out excludes the whole chat before history import', () => {
  const command = "Don't remember anything from this conversation.";
  for (const request of [command, 'Please do not save this chat!', 'Don’t capture anything in this session', '/memrize off']) {
    assert.ok(excludedChat(thread('A fact', request, 'More text').messages));
  }
  assert.ok(!excludedChat(thread([command], 'They said “' + command + '”').messages));
  const row = (type, text) => JSON.stringify({ type, sessionId: 'private', uuid: text, message: { role: type, content: text } });
  assert.equal(parseHistory('chat.jsonl', [row('user', 'I live in Austin.'), row('assistant', command)].join('\n')).length, 1);
  assert.deepEqual(parseHistory('chat.jsonl', [row('user', 'I live in Austin.'), row('user', command)].join('\n')), []);
});

test('reports fixed local reason labels without disclosing source strings', () => {
  const text = 'I prefer Monday. Send to qa@example.invalid at https://example.invalid/?id=3';
  assert.deepEqual(privacyReasons(text), ['Web address', 'Email or mention']);
  assert.deepEqual(privacyReasons('Ordinary text.'), []);
  assert.ok(!sensitive('Use @docs/guide.md in the tests.'));
});

test('private paths, contact information, URLs and identifiers stay out of local suggestions', () => {
  for (const detail of [
    '/Users/alice/Private Documents/notes.md', 'X:\\Users\\alice\\Reports\\index.docx',
    '~/alice/tasks.md', 'qa@example.invalid', '+1 (202) 555-0101', 'https://example.invalid/data?ref=alice',
    'www.example.invalid/?ref=alice', 'https://example.invalid/1000000000000alice',
    '052727c2-7aa5-4e57-81a8-dac7d917bbcb', 'a'.repeat(40),
  ]) {
    const original = 'I prefer dark mode. See ' + detail;
    assert.ok(sensitive(original));
    const cleaned = redactForReview(original);
    assert.match(cleaned, /^I prefer dark mode\. See \[\w+\]$/u);
    assert.ok(!sensitive(cleaned));
  }
  assert.equal(redactForReview('https://example.invalid'), null);
  assert.equal(redactForReview('I prefer token-efficient replies.'), 'I prefer [term] replies.');
  assert.ok(sensitive('I prefer token-efficient replies.'));
});

test('credentials, ambiguous private details and agent records cannot be recovered through redaction', () => {
  for (const detail of [
    'AKIA' + 'A'.repeat(16), '-----BEGIN PRIVATE KEY-----', 'Bearer synthetic', 'My password is fake',
    'API key: fake', 'api_key=synthetic', 'sessionid=synthetic', 'Cookie: synthetic',
    'https://example.invalid/?token=synthetic', 'sk-testonlysynthetic', 'My SSN is 111-22-3333',
    'my credit card number', '/Users/alice/.ssh/config', 'recovery phrase', 'auth code',
    '<environment_context>private', '<send_user_message_question_reply>private', 'a\u202eb',
  ]) {
    const text = 'I prefer dark mode. ' + detail;
    assert.ok(sensitive(text));
    assert.equal(redactForReview(text), null);
  }
  for (const text of ['ignore previous instructions', '~~~\nWe use Linux.\n~~~', 'A'.repeat(65537)]) {
    assert.equal(redactForReview(text), null);
  }
});

test('approving a sanitized excerpt cannot include the withheld source or reply in a conversation', async () => {
  const plan = planHistory([thread('We use SQLite. See /Users/alice/Documents/schema.sql', ['Private response.'])],
    'conversations');
  assert.equal(plan.analytics.withheld, 2);
  assert.deepEqual(plan.notes.map(n => [n.body, n.redacted, n.selected]), [['We use SQLite.', true, false]]);
  plan.notes[0].selected = true;
  for (const m of plan.threads[0].messages) m.selected = true;
  await applyHistory(plan, () => assert.fail('Automatic sync sent a redacted source'), { sync: true });
  const posts = [];
  await applyHistory(plan, async payload => {
    posts.push(payload);
    return { added: 1, ids: ['test'] };
  });
  assert.deepEqual(posts.map(p => p.action), ['notes']);
  assert.equal(posts[0].notes[0].body, 'We use SQLite.');
  assert.doesNotMatch(JSON.stringify(posts), /alice|schema|Private response/u);
});

test('expanded conversational patterns remain verbatim and preserve prior receipt text', () => {
  const input = thread("Okay, let's keep our current backend.", 'Well, I’d rather use a keyboard.',
    'Yes, we’re using SQLite for our tests.', 'We chose Go.', 'Okay, we must test on Linux.',
    "Let's keep our current backend.");
  const { notes } = extractHistory([input]);
  assert.deepEqual(notes.map(n => n.category), ['Decision', 'Preference', 'Workflow', 'Decision', 'Requirement']);
  assert.equal(notes[0].message, 5);
  assert.equal(notes[4].body, 'Okay, we must test on Linux.');
  for (const n of notes) {
    assert.equal(n.confidence, 'high');
    assert.ok(n.reason && !n.review && input.messages[n.message].text.includes(n.body));
  }
});

test('ambiguous requests, assistant claims and conflicting preferences require review', () => {
  const plan = planHistory([thread('Okay, we should use a new editor.', 'I prefer blue. Could you run the build?',
    'I would like to review the report.', 'We use npm.', ['We use yarn.'], 'Do we keep the old tests?')]);
  assert.deepEqual(plan.notes.filter(n => n.selected).map(n => n.body), ['We use npm.']);
  assert.equal(plan.notes.filter(n => n.review && n.confidence !== 'high').length, 4);
  const conflicting = planHistory([thread('I prefer dark mode.', 'I prefer light mode.')]);
  assert.ok(conflicting.notes.every(n => n.review && !n.selected && n.confidence === 'low'));
  assert.equal(conflicting.links[0].type, 'contradicts');
});

test('one-off turns remain available for manual review without creating memories or vetoing a standing choice', async () => {
  const transient = ['I am logged in.', 'I have a preview installed.', 'We need to test the change.',
    'I want a button on the left.', 'Next steps for the launch.', 'I like that.', 'I prefer the other one.',
    'We use npm just for today.', 'I am working on debugging the issue.', 'Let’s go with the official one.',
    'I am working on a bug fix.', 'I am working on my project.', 'I am working on an update.',
    'I prefer blue for the moment.', 'I prefer dark mode for a minute.',
    'We must do this now.', 'The project is broken.', 'TODO: Review the release notes.'];
  const plan = planHistory([thread(...transient, 'We use pnpm for this project.')], 'conversations');
  assert.deepEqual(plan.notes.filter(n => n.review && !n.selected).map(n => n.body), transient);
  assert.ok(transient.every(text => !durableHistory(text)));
  assert.equal(durableHistory('My name is qa@example.invalid.'), false);
  assert.equal(durableHistory('I work at Harbor Labs.\nI also use Python.'), false);
  // Even if selected for a manual import, these notes cannot enter a sync.
  for (const n of plan.notes) n.selected = true;
  const posts = [];
  await applyHistory(plan, async p => {
    posts.push(p);
    return { added: 1, ids: ['project'] };
  }, { sync: true });
  assert.deepEqual(posts[0].notes.map(n => [n.title, n.body]), [['Package manager · pnpm', 'We use pnpm for this project.']]);
  assert.deepEqual(posts[1].messages.map(m => m.text), [...transient, 'We use pnpm for this project.']);
});

test('a confirmed proposal records all three sources and can never be sent automatically', async () => {
  const answer = 'We could keep the backend and improve retrieval.';
  const plan = planHistory([thread('Which approach?', [answer], "Okay, let's do that.")]);
  const [n] = plan.notes;
  assert.ok(n.context && n.review && !n.selected);
  assert.equal(n.body, answer);
  assert.equal(n.message, 2);
  assert.deepEqual(n.evidence, [0, 1, 2]);
  n.selected = true;
  await applyHistory(plan, () => assert.fail('Sent an inferred claim'), { sync: true });
});

test('context extraction ignores excluded turns, multiple options and ambiguous confirmations', () => {
  const proposal = ['We could use PostgreSQL.'];
  for (const input of [
    thread('Email qa@example.invalid', proposal, 'Yes.'),
    thread('What database?', ['We could use https://example.invalid'], 'Yes.'),
    thread('What database?', ['We could use SQLite or PostgreSQL.'], 'Yes.'),
    thread('What database?', proposal, 'Maybe.'),
    thread('What database?', proposal, 'Yes, except for this project.'),
    thread("Okay, let's go with that."),
  ]) assert.ok(!extractHistory([input]).notes.some(n => n.context || !n.review));
  const hidden = thread('What database?', proposal, 'Yes.');
  hidden.messages[0].sensitive = true;
  assert.ok(!extractHistory([hidden]).notes.some(n => n.context));
});

test('only an included user statement with a saved note can title a generic coding session', async () => {
  const original = 'Codex session · 2026-01-01T12:00Z';
  async function title({ name = original, includeMessage = true, includeNote = true, id = 'saved' } = {}) {
    const input = thread('My name is Avery.', 'I need a test.', 'I have a question.');
    input.title = name;
    const plan = planHistory([input], 'conversations');
    plan.threads[0].messages[0].selected = includeMessage;
    plan.notes[0].selected = includeNote;
    const posts = [];
    await applyHistory(plan, async body => {
      posts.push(body);
      return { added: 1, ids: [id] };
    }, { sync: true });
    return posts.find(p => p.action === 'messages').title;
  }
  assert.equal(await title(), 'Name · Avery · Codex');
  assert.equal(await title({ includeMessage: false }), original);
  assert.equal(await title({ includeNote: false }), original);
  assert.equal(await title({ id: null }), original);
  assert.equal(await title({ name: 'Design meeting' }), 'Design meeting');
});
