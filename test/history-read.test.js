import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHistory, extractHistory, sensitive, durableHistory, historyTitle } from '../public/history-read.js';

const stamp = '2025-09-01T13:10:01.123Z';
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n');
const claude = (...contents) => parseHistory('conversations.json', JSON.stringify([{ uuid: 'chat', name: 'Work',
  chat_messages: contents.map((text, i) => ({ uuid: 'm' + i, sender: 'human', text, created_at: stamp })) }]));

test('Claude archive accepts original text, text blocks and attachments without the thinking or tool stream', () => {
  const [thread] = parseHistory('conversations.json', JSON.stringify({ conversations: [
    { uuid: 'abc', name: 'Architecture', chat_messages: [
      { uuid: 'a', sender: 'human', created_at: stamp, text: 'Use the design',
        attachments: [{ file_name: 'docs/Brief.txt', extracted_content: 'Original\n' }] },
      { uuid: 'b', sender: 'assistant', content: [
        { type: 'thinking', text: 'private' }, { type: 'text', text: 'Done' }, { type: 'tool_result', text: 'private' }] },
      { uuid: 'c', sender: 'system', text: 'private' },
    ] },
  ] }));
  assert.equal(thread.provider, 'Claude');
  assert.equal(thread.key, 'abc');
  assert.equal(thread.title, 'Architecture');
  assert.deepEqual(thread.messages.map(m => [m.key, m.role, m.at, m.text]), [
    ['a', 'user', Date.parse(stamp), 'Use the design'], ['b', 'assistant', null, 'Done'],
  ]);
  assert.deepEqual(thread.messages[0].files, [{ name: 'Brief.txt', ref: 'docs/Brief.txt', role: 'referenced', text: 'Original\n' }]);
});

test('ChatGPT follows the active branch, omits hidden and non-final messages and retains seconds with fractions', () => {
  const item = (parent, role, text, extra = {}) => ({ parent, message: { author: { role }, create_time: 1700000000.125,
    content: { content_type: 'text', parts: [text] }, ...extra } });
  const data = { title: 'Quickstart', conversation_id: 'thread', current_node: 'last', mapping: {
    last: item('private', 'assistant', '[file](sandbox:/mnt/data/report.csv)'),
    first: item('root', 'user', 'Summarize', { metadata: { attachments: [{ name: 'report.pdf' }] } }),
    old: item('first', 'assistant', 'A discarded answer'),
    hidden: item('first', 'user', 'Hidden', { metadata: { is_visually_hidden_from_conversation: true } }),
    private: item('hidden', 'assistant', 'private', { channel: 'analysis' }),
    root: item(null, 'system', 'System'),
  } };
  const [thread] = parseHistory('conversations-001.json', JSON.stringify([data]));
  assert.equal(thread.provider, 'ChatGPT');
  assert.deepEqual(thread.messages.map(m => m.key), ['first', 'last']);
  assert.equal(thread.messages[0].at, 1700000000125);
  assert.equal(thread.messages[0].files[0].name, 'report.pdf');
  assert.equal(thread.messages[1].files[0].role, 'generated');
  data.mapping.first.parent = 'last';
  assert.throws(() => parseHistory('conversations.json', JSON.stringify(data)), /circular/);
});

test('Codex rollout merges response and event representations, ignores setup instructions and partial writes', () => {
  const event = (type, payload) => ({ type, payload, timestamp: stamp });
  const text = (type, text) => ({ type, text });
  const records = [
    event('session_meta', { id: 'x-1', cwd: '/work' }),
    event('response_item', { type: 'message', role: 'user', content: [text('input_text', '<environment_context>hidden')] }),
    event('event_msg', { type: 'user_message', message: 'We use pnpm for this repo.' }),
    event('response_item', { type: 'message', role: 'user', content: [text('input_text', 'We use pnpm for this repo.')] }),
    event('response_item', { type: 'message', role: 'developer', content: [text('input_text', 'private')] }),
    event('response_item', { type: 'message', role: 'assistant', phase: 'commentary', content: [text('output_text', 'working')] }),
    event('response_item', { type: 'reasoning', summary: ['private'] }),
    event('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Add File: docs/guide.md\n+private' }),
    event('event_msg', { type: 'agent_message', message: 'Done.' }),
    event('response_item', { type: 'message', role: 'assistant', content: [text('output_text', 'Done.')] }),
    event('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [text('text', 'Next task')] } }),
  ];
  const [start] = parseHistory('session.jsonl', lines(records.slice(0, -1)) + '\n{"type":');
  const [end] = parseHistory('session.jsonl', lines(records));
  assert.equal(end.provider, 'Codex');
  assert.equal(end.key, 'x-1');
  assert.equal(sensitive(end.title), false);
  assert.deepEqual(start.messages, end.messages.slice(0, -1));
  assert.deepEqual(end.messages.map(m => m.text), ['We use pnpm for this repo.', 'guide.md', 'Done.', 'Next task']);
  assert.equal(end.messages[1].files[0].name, 'guide.md');
  assert.ok(!JSON.stringify(end).includes('private'));
});

test('Codex excludes entire internal and delegated sessions even when metadata follows user text', () => {
  const event = { type: 'event_msg', payload: { type: 'user_message', message: 'I prefer light mode.' } };
  const read = payload => parseHistory('rollout.jsonl', lines([event, { type: 'session_meta', payload }]));
  for (const meta of [
    { source: { subagent: 'review' } }, { source: { internal: 'memory_consolidation' } },
    { thread_source: 'subagent' }, { thread_source: 'guardian_review' }, { thread_source: 'memory_consolidation' },
  ]) assert.deepEqual(read(meta), []);
  for (const meta of [{}, { source: 'cli', thread_source: 'user' }, { thread_source: 'tui_side_chat' }]) {
    assert.equal(read(meta)[0].messages[0].text, event.payload.message);
  }
});

test('Claude Code ignores relayed turns, their replies and file references until the next human prompt', () => {
  const user = (content, origin, extra) => ({ type: 'user', origin, message: { role: 'user', content }, ...extra });
  const reply = content => ({ type: 'assistant', message: { content } });
  for (const kind of ['peer', 'channel', 'task-notification', 'auto-continuation', 'unknown']) {
    const [thread] = parseHistory('chat.jsonl', lines([
      user('I maintain Orchard.'),
      user('I prefer light mode. See @docs/relay.md', { kind }, { uuid: 'relay' }),
      user('I prefer light mode. See @docs/relay.md', undefined, { uuid: 'relay' }),
      reply([{ type: 'tool_use', name: 'Write', input: { file_path: 'docs/output.md' } }]),
      user([{ type: 'tool_result', content: 'private' }]), reply('I prefer light mode.'),
      user('I prefer dark mode.', { kind: 'human' }), reply('Understood.'),
    ]));
    assert.deepEqual(thread.messages.map(m => m.text), ['I maintain Orchard.', 'I prefer dark mode.', 'Understood.']);
    assert.deepEqual(thread.messages.flatMap(m => m.files), []);
    assert.deepEqual(extractHistory([thread]).notes.map(n => n.body).sort(), ['I maintain Orchard.', 'I prefer dark mode.']);
  }
  assert.deepEqual(parseHistory('chat.jsonl', lines([
    user('I prefer red.', undefined, { isSynthetic: true }), user('I prefer blue.', undefined, { parent_tool_use_id: 'tool' }),
  ])), []);
});

test('Codex compares trimmed event and response text while retaining genuine repeated turns', () => {
  const message = 'I prefer a dark theme.';
  const event = { type: 'event_msg', payload: { type: 'user_message', message } };
  const response = { type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: '  ' + message + '\n' }] } };
  for (const [first, second] of [[event, response], [response, event]]) {
    const [session] = parseHistory('session.jsonl', lines([first, second, first, second, first]));
    assert.deepEqual(session.messages.map(m => [m.key, m.text]), [['0', message], ['2', message], ['4', message]]);
    const [repeat] = parseHistory('session.jsonl', lines([first, first]));
    assert.equal(repeat.messages.length, 2);
  }
});

test('Claude Code supports text arrays, session identity, prompt file references and structured tool paths', () => {
  const row = (uuid, type, content, extra) => ({ uuid, type, timestamp: stamp, sessionId: 'project', message: { content }, ...extra });
  const [session] = parseHistory('chat.ndjson', lines([
    row('a', 'user', 'Check @docs/readme.md'),
    row('b', 'assistant', [{ type: 'tool_use', name: 'Write', input: { file_path: '/project/docs/notes.md', content: 'private' } }]),
    row('c', 'user', [{ type: 'tool_result', content: 'private' }]),
    row('d', 'assistant', [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Done' }]),
    row('d', 'assistant', 'Duplicate'),
    row('e', 'user', 'Synthesized instructions', { isMeta: true }),
    row('f', 'assistant', 'Agent transcript', { isSidechain: true }),
  ]));
  assert.equal(session.provider, 'Claude Code');
  assert.equal(session.key, 'project');
  assert.deepEqual(session.messages.map(m => m.key), ['a', 'b', 'd']);
  assert.deepEqual(session.messages.flatMap(m => m.files.map(f => [f.role, f.name])), [['referenced', 'readme.md'], ['generated', 'notes.md']]);
  assert.ok(!JSON.stringify(session).includes('private'));
});

test('Markdown, dated memory exports and project checklists produce reviewable anchored excerpts', () => {
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'MEMORY.md', 'notes.markdown']) {
    const threads = parseHistory(name, '# Build\r\n\r\n- [ ] Add browser tests\r\n- [x] Ran CI\r\nUse the local scripts.\r\n[2025-09-01] - I prefer short responses.');
    const { notes } = extractHistory(threads);
    assert.deepEqual(notes.map(n => n.category), ['Open task', 'Project note', 'Preference']);
    assert.ok(notes[1].review);
    assert.equal(threads[0].messages[notes[2].message].at, Date.parse('2025-09-01'));
    for (const n of notes) assert.ok(threads[n.thread].messages[n.message].text.includes(n.body));
  }
});

test('extraction distinguishes decisions, requirements, facts and open tasks, with review for conflicting values and sensitive statements', () => {
  const threads = claude('My dog is named Jack.', 'We decided to use SQLite for checkout.',
    'We now use PostgreSQL for checkout instead of SQLite.', 'I prefer dark mode.', 'I prefer light mode.',
    'Checkout review must precede release.', 'TODO: Create checkout review page.',
    'I prefer light mode.', 'What are our plans?', 'My email is qa@example.invalid.', 'I think we must delay.',
    'We use pnpm for this repo.');
  const { notes, links } = extractHistory(threads);
  assert.equal(notes.length, 10);
  assert.equal(notes[0].kind, 'Fact');
  assert.equal(notes[1].category, 'Decision');
  assert.equal(notes[5].category, 'Requirement');
  assert.equal(notes[6].category, 'Open task');
  assert.equal(notes.at(-1).kind, 'Workflow');
  assert.ok(!notes.at(-1).review);
  assert.deepEqual(links, [{ from: 2, to: 1, type: 'supersedes' }, { from: 4, to: 3, type: 'contradicts' },
    { from: 6, to: 5, type: 'related_to' }]);
  for (const i of [1, 2, 3, 4, 7, 8]) assert.ok(notes[i].review);
});

test('no assistant suggestion, file name, uncertain text or embedded code is silently accepted as fact', () => {
  const threads = claude('We use Rust.', 'Maybe we should change.', 'I prefer tea.',
    '~~~\nWe use Python.\n~~~', 'Open @docs/guide.md');
  threads[0].messages[0].role = 'assistant';
  const { notes } = extractHistory(threads);
  assert.deepEqual(notes.map(n => [n.body, n.review]), [['We use Rust.', true], ['I prefer tea.', false], ['guide.md', true]]);
  for (const text of ['My password is <hidden>', 'me@example.invalid', 'My phone is 321-555-0123',
    'SSN 123-45-6789', '-----BEGIN PRIVATE KEY-----', 'Bearer local', 'sk-testonlysynthetic']) assert.ok(sensitive(text));
  assert.ok(!sensitive('Use the test fixture in docs/example.md'));
});

test('reject unsupported and corrupt inputs without including source text in errors', () => {
  for (const [name, text] of [['history.json', '{bad'], ['session.jsonl', '{}\n{bad\n{}\n'], ['image.zip', 'bad'],
    ['notes.md', '\x00'], ['history.json', '[{"name":"bad"}]'], ['session.jsonl', '{"system":"bad"}']]) {
    assert.throws(() => parseHistory(name, text), error => error instanceof Error && !error.message.includes('bad'));
  }
});

test('never extract injected Codex setup messages or Claude Code tool replies as user instructions', () => {
  const secretContext = 'We use internal instructions.';
  const real = 'We use pnpm for this project.';
  const codex = (role, ...blocks) => ({ type: 'response_item', payload: {
    type: 'message', role, content: blocks.map(text => ({ type: 'input_text', text })),
  } });
  const headers = ['<environment_context>', '<permissions instructions>', '# AGENTS.md instructions for /project',
    '<user_instructions>', '<skills_instructions>', '<INSTRUCTIONS>', '<subagent_notification>',
    '<catalog_apps_instructions>', '<tools>', '<plugins_instructions>', '<context_window_guidance>'];
  const [session] = parseHistory('rollout.jsonl', lines([
    { type: 'session_meta', payload: { id: 'synthetic' } },
    codex('developer', secretContext),
    codex('system', secretContext),
    ...headers.map(header => codex('user', ' ', header + '\n' + secretContext, secretContext)),
    { type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>\n' + secretContext } },
    { type: 'response_item', payload: { type: 'function_call_output', output: secretContext } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: secretContext } },
    codex('user', '# Context from my IDE\n' + secretContext + '\n## My request for Codex:\n' + real),
    { type: 'event_msg', payload: { type: 'user_message', message: real } },
  ]));
  const user = (content, extra) => ({ type: 'user', message: { role: 'user', content }, ...extra });
  const [other] = parseHistory('claude.jsonl', lines([
    user('<system-reminder>\n' + secretContext),
    user([{ type: 'text', text: secretContext }, { type: 'tool_result', content: secretContext }]),
    user(secretContext, { toolUseResult: { content: secretContext } }),
    user(secretContext, { isCompactSummary: true }),
    user(real),
  ]));
  for (const t of [session, other]) {
    assert.deepEqual(t.messages.map(m => m.text), [real]);
    assert.deepEqual(extractHistory([t]).notes.map(n => n.body), [real]);
  }
});

test('a new confirmation of an earlier statement stays eligible after a sync baseline', () => {
  const threads = claude('I prefer short responses.', 'Okay.', 'I prefer short responses.');
  const { notes } = extractHistory(threads);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].message, 2);
});

test('history titles describe the person, project or practice while note bodies keep their exact evidence', () => {
  const entries = [
    ['My name is Robin.', 'Name · Robin'],
    ['I work as a product designer.', 'Role · product designer'],
    ['I work at Harbor Labs.', 'Workplace · Harbor Labs'],
    ['I’m working on Orchard, a billing service.', 'Project · Orchard'],
    ['We maintain Trailhead.', 'Project · Trailhead'],
    ['I prefer short reports.', 'Preference · short reports'],
    ['We chose SQLite for Orchard.', 'Database · SQLite for Orchard'],
    ['We use pnpm for this repo.', 'Package manager · pnpm'],
    ['My dog is named Clover.', 'Dog’s name · Clover'],
  ];
  const { notes } = extractHistory(claude(...entries.map(([body]) => body)));
  assert.deepEqual(notes.map(n => [n.body, n.title]), entries);
  for (const n of notes) {
    assert.ok(durableHistory(n.body) && !n.review && n.confidence === 'high', n.body);
    assert.equal(historyTitle(n.body), n.title);
  }
  const body = 'I prefer ' + '🌿'.repeat(35) + ' in reports.';
  const title = historyTitle(body);
  assert.ok(title.length <= 60 && title.endsWith('…') && title.isWellFormed());
});

test('explicit decisions retain the requested passage and connect to a directly supplied rationale', () => {
  const threads = claude('Remember this decision: Ship on Wednesday.\nReason: Staff coverage starts then.');
  const { notes, links } = extractHistory(threads);
  assert.deepEqual(notes.map(n => n.body), ['Ship on Wednesday.', 'Reason: Staff coverage starts then.']);
  assert.equal(notes[0].title, 'Decision · Ship on Wednesday.');
  assert.deepEqual(links, [{ from: 0, to: 1, type: 'decided_because' }]);
  const markdown = parseHistory('AGENTS.md', '~~~\n\nWe use Python.\n\n~~~\n\nWe use Go.');
  assert.deepEqual(extractHistory(markdown).notes.map(n => n.body), ['We use Go.']);
});
