import assert from 'node:assert/strict';
import test from 'node:test';
import { extractWithBedrock } from '../src/consolidation-model.js';

const modelId = 'example.model-v1:0';
const quote = 'We use SQLite for Orchard.';
const messages = [{ text: 'Please have a look. ' + quote }];
const memories = [{ title: 'Project · Orchard', body: 'I work on Orchard.', kind: 'Fact' }];
const proposal = { message: 0, quote, title: 'Database · SQLite', kind: 'Workflow', relation: 'part_of', target: 0 };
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
    assert.deepEqual(JSON.parse(command.input.messages[0].content[0].text), { messages, memories });
    return reply(JSON.stringify([proposal]));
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

test('malformed suggestions, forged evidence, partial replies and provider errors fail without echoing text', async () => {
  const request = response => extractWithBedrock({ messages, memories }, { modelId, client: { async send() {
    if (response instanceof Error) throw response;
    return response;
  } } });
  for (const bad of [
    { message: -1 }, { message: 1 }, { target: 1 }, { target: undefined }, { relation: undefined },
    { quote: 'SQLite for Orchard.' }, { quote: 'We use Rust.' }, { title: 'My private key' },
    { title: 'Bad\nlabel' }, { kind: 'Admin' }, { relation: 'delete' }, { id: 'untrusted' },
  ]) await assert.rejects(request(reply(JSON.stringify([proposal, { ...proposal, ...bad }]))), { status: 502 });
  for (const response of [reply(quote), reply('[]', 'max_tokens'), reply(JSON.stringify(Array(13).fill(proposal))),
    reply('[]', 'content_filtered'), null, new Error(quote)]) {
    await assert.rejects(request(response), error => [502, 503].includes(error.status) && !error.message.includes(quote));
  }
  assert.deepEqual(await request(reply('[]')), []);
});
