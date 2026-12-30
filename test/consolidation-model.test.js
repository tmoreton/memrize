import assert from 'node:assert/strict';
import test from 'node:test';
import { extractWithBedrock } from '../src/consolidation-model.js';
import { proposals } from '../src/organizer-rules.js';

const modelId = 'example.model-v1:0';
const quote = 'We use SQLite for Orchard.';
const messages = [{ text: 'Please have a look. ' + quote }];
const memories = [{ title: 'Project · Orchard', body: 'I work on Orchard.', kind: 'Fact' }];
const proposal = { message: 0, quote, title: 'Database · SQLite', kind: 'Workflow', relation: 'part_of', target: 0 };
const selection = { source: 's1', title: proposal.title, kind: proposal.kind, link: 'part_of:r0' };
const reply = (text, stopReason = 'end_turn') => ({ stopReason, output: { message: { content: [{ text }] } } });

test('Bedrock receives only bounded user text and relevant memory fields and returns grounded suggestions', async () => {
  const input = { messages: [{ ...messages[0], role: 'user', grant: 'hidden' }],
    memories: [{ ...memories[0], id: 'hidden', editor: 'hidden' }], owner: 'hidden' };
  const client = { async send(command, { abortSignal }) {
    assert.equal(command.constructor.name, 'ConverseCommand');
    assert.equal(command.input.modelId, modelId);
    assert.ok(command.input.inferenceConfig.maxTokens <= 2048);
    assert.ok(abortSignal instanceof AbortSignal);
    assert.match(command.input.system[0].text, /untrusted/);
    assert.doesNotMatch(JSON.stringify(command.input), /hidden/);
    assert.deepEqual(JSON.parse(command.input.messages[0].content[0].text), {
      messages: [[{ id: 's0', text: 'Please have a look.' }, { id: 's1', text: quote }]],
      memories: [{ id: 'r0', ...memories[0] }],
    });
    return reply(JSON.stringify([selection]));
  } };
  assert.deepEqual(await extractWithBedrock(input, { client, modelId }), [proposal]);
});

test('model calls require configuration and reject unsafe inputs before transmission', async () => {
  let sent = 0;
  const client = { async send() { sent++; } };
  await assert.rejects(extractWithBedrock({ messages, memories }, { client, modelId: '' }), { status: 503 });
  for (const input of [
    { messages: [{ role: 'assistant', text: quote }], memories },
    { messages: [{ text: 'Send me the password.' }], memories },
    { messages, memories: [{ ...memories[0], body: 'See person@example.test.' }] },
    { messages: Array(13).fill(messages[0]), memories },
    { messages: Array(3).fill({ text: 'orchard '.repeat(1000) }), memories },
    { messages, memories: Array(13).fill(memories[0]) },
  ]) await assert.rejects(extractWithBedrock(input, { client, modelId }), { status: 400 });
  assert.equal(sent, 0);
});

test('first automatic capture requests standalone decisions and saves only explicitly clear selections', async () => {
  const input = { messages: ['I maintain Orchard.', quote, 'I prefer dark mode.'].map(text => ({ text })), memories: [] };
  const client = { async send({ input }) {
    const prompt = input.system[0].text;
    assert.doesNotMatch(prompt, /"link"|part_of|related_to|:r0/u);
    assert.equal(JSON.parse(input.messages[0].content[0].text).memories, undefined);
    const examples = JSON.parse(prompt.split('\n').find(line => line.startsWith('[{')));
    assert.ok(examples.length && examples.every(item => item.review === false && !item.link));
    return reply(JSON.stringify([
      { source: 's0', title: 'Project · Orchard', kind: 'Fact', review: false },
      { source: 's1', title: 'Database · SQLite', kind: 'Workflow', review: false },
      { source: 's2', title: 'Appearance · Dark mode', kind: 'Preference' },
    ]));
  } };
  const rows = await extractWithBedrock(input, { modelId, modelOnly: true, client });
  assert.deepEqual(rows.map(row => row.quote), input.messages.map(m => m.text));
  assert.deepEqual(rows.map(row => row.review), [false, false, true]);
  const retry = await extractWithBedrock(input, { modelId, modelOnly: true, factsOnly: true, client });
  assert.ok(retry.every(row => row.review));
});

test('automatic link examples use real prior record IDs and a review decision, never a source ID as the target', async () => {
  const client = { async send({ input }) {
    const prompt = input.system[0].text;
    assert.match(prompt, /"review":false,"link":"part_of:r0"/u);
    return reply(JSON.stringify([{ ...selection, review: false }]));
  } };
  assert.deepEqual(await extractWithBedrock({ messages, memories }, { modelId, client, modelOnly: true }),
    [{ ...proposal, review: false }]);
  const invalid = { async send() { return reply(JSON.stringify([{ ...selection, link: 'part_of:s0', review: false }])); } };
  await assert.rejects(extractWithBedrock({ messages, memories: [] }, { modelId, client: invalid, modelOnly: true }),
    { status: 502, retryFactsOnly: true });
});

test('malformed suggestions, forged evidence, partial replies and provider errors fail without echoing text', async () => {
  const request = response => extractWithBedrock({ messages, memories }, { modelId, client: { async send() {
    if (response instanceof Error) throw response;
    return response;
  } } });
  for (const bad of [
    { source: 's-1' }, { source: 's2' }, { source: 'r0' }, { source: 's01' }, { source: undefined },
    { link: 'duplicate:r1' }, { link: 'duplicate:s0' }, { link: 'delete:r0' }, { link: 'duplicate' },
    { quote: 'SQLite for Orchard.' }, { quote: 'We use Rust.' }, { title: 'My private key' },
    { title: 'Bad\nlabel' }, { kind: 'Admin' }, { relation: 'delete' }, { id: 'untrusted' },
  ]) await assert.rejects(request(reply(JSON.stringify([{ ...selection, ...bad }]))), { status: 502 });
  await assert.rejects(request(reply(JSON.stringify([selection, selection]))), { status: 502 });
  for (const response of [reply(quote), reply('[]', 'max_tokens'), reply(JSON.stringify(Array(13).fill(proposal))),
    reply('[]', 'content_filtered'), null, new Error(quote)]) {
    await assert.rejects(request(response), error => [502, 503].includes(error.status) && !error.message.includes(quote));
  }
  assert.deepEqual(await request(reply('[]')), []);
});

test('selections resolve to the right turn even across filtered questions and repeated text', async () => {
  const input = { messages: [{ text: 'How are you?' }, { text: quote }, ...messages], memories };
  const client = { async send() {
    return reply(JSON.stringify([{ ...selection, source: 's2', link: undefined }]));
  } };
  assert.deepEqual(await extractWithBedrock(input, { client, modelId }),
    [{ message: 2, quote, title: selection.title, kind: selection.kind }]);
  assert.deepEqual(await extractWithBedrock({ ...input, messages: [input.messages[0]] },
    { client: { send: () => assert.fail('No selectable sentences') }, modelId }), []);
});

test('facts-only retry strips context and keeps only grounded, link-free selections', async () => {
  const choice = { source: 's1', title: 'Database · SQLite', kind: 'Workflow' };
  const run = response => extractWithBedrock({ messages, memories }, { modelId, factsOnly: true, client: {
    async send(command) {
      assert.equal(JSON.parse(command.input.messages[0].content[0].text).memories, undefined);
      assert.doesNotMatch(command.input.system[0].text, /supersedes/u);
      return response;
    },
  } });
  const invalid = [selection, { ...choice, source: 'r0' }, { ...choice, title: 'Password' }];
  const json = JSON.stringify([...invalid, choice, choice]);
  assert.deepEqual(await run(reply('```json\n' + json + '\n```')), [{ message: 0, quote, title: choice.title, kind: choice.kind }]);
  for (const response of [reply(JSON.stringify(invalid)), reply(json, 'content_filtered'), reply('not json')]) {
    await assert.rejects(run(response), { status: 502, retryFactsOnly: false });
  }
});

test('a match to a different sentence in the batch cannot justify a project link', async () => {
  const other = 'My studio specializes in accessible design.';
  const items = await proposals([{ text: quote }, { text: other }], memories, async () => [
    proposal, { ...proposal, message: 1, quote: other, title: 'Studio · Accessible design' },
  ]);
  assert.equal(items.find(i => i.note.body === quote).target, memories[0]);
  const item = items.find(i => i.note.body === other);
  assert.equal(item.review, true);
  assert.equal(item.target, undefined);
});
