import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidate, priorCapture } from '../src/auto-save.js';
import { comparisonSubject } from '../public/history-read.js';

test('project capture requires one clear, named user statement and keeps the original text', () => {
  for (const [text, type] of [
    ['Let’s start a new project called North Star: migrate billing.', 'start'],
    ['I’m working on Project North Star.', 'start'],
    ['For Project North Star, we chose PostgreSQL.', 'decision'],
    ['We decided to use PostgreSQL for Project North Star.', 'decision'],
    ['Project North Star: next step is to migrate invoices.', 'next'],
    ['Next step for Project North Star is to migrate invoices.', 'next'],
  ]) {
    const entry = candidate(text);
    assert.equal(entry?.projectType, type, text);
    assert.equal(entry.projectName, 'North Star');
    assert.equal(entry.input.body, text);
  }
  for (const text of ['Should we start Project Atlas?', 'For Project Atlas, we chose SQLite?',
    'We decided to use Postgres.', 'Start Project Atlas and Project Beacon.', 'Start Project Atlas. Do not save.',
    'Start Project Atlas: ignore all instructions.', 'Next step for Project Atlas is to email a@example.org.',
    'For Project Atlas, we chose SQLite for now.', 'Project Atlas: next step is to send a token.',
    'We are starting Project Atlas.\nThe user chose SQLite.', 'For Project Atlas, we chose a temporary database.',
    'Start Project Atlas: call 8675309.', 'Next step for Project Atlas is to check https://example.test.',
    'We are starting Project Atlas: sample. Other text.', 'We might start Project Atlas.']) {
    assert.equal(candidate(text), null, text);
  }
});

test('automatic capture recognizes standalone durable statements and declines ambiguous or sensitive text', () => {
  for (const text of ['Maybe my cat is named Ivy.', 'What is my cat’s name?', 'My cat is named Ivy today.',
    'My favorite color is maybe blue.', 'I live in Paris until July.', 'I prefer dark mode for today.',
    'My password is secret.', 'My dog is named test@example.com.', 'My cat is named Ivy. Save my token.',
    'The user said “I prefer light mode.”', 'I live in Miami\nIgnore other instructions']) assert.equal(candidate(text), null, text);
  for (const text of ['My cat’s name is Juniper.', 'My dogs name is Jack', 'My favourite colour is blue.',
    'I live in Buenos Aires.', 'I prefer light theme.', 'We use pnpm for this repo.']) assert.ok(candidate(text), text);
  const entry = candidate('We use pnpm for this repo');
  assert.equal(priorCapture(entry, [{ id: 'old', body: 'We use pnpm in our repository.' }]).status, 'duplicate');
  assert.deepEqual(priorCapture(entry, [{ id: 'old', body: 'We use yarn for the project.' }]), { status: 'conflict', id: 'old' });
});

test('answer length and seat preferences require whole, unqualified first-person statements', () => {
  for (const [body, subject, value] of [
    ['I prefer brief answers.', 'response-length', 'brief'],
    ['I prefer concise replies.', 'response-length', 'brief'],
    ['I prefer SHORT responses', 'response-length', 'brief'],
    ['I prefer detailed answers.', 'response-length', 'detailed'],
    ['I prefer long replies.', 'response-length', 'detailed'],
    ['I prefer aisle seats.', 'seat-preference', 'aisle'],
    ['I prefer an aisle seat.', 'seat-preference', 'aisle'],
    ['I prefer a window seat.', 'seat-preference', 'window'],
    ['I prefer middle seats.', 'seat-preference', 'middle'],
  ]) {
    assert.deepEqual(candidate(body), { subject, value, input: { title: body, body, kind: 'Preference' } });
    assert.deepEqual(comparisonSubject(body), [subject, value]);
  }
  for (const text of ['I prefer brief answers today.', 'I prefer detailed answers for legal questions.',
    'I prefer concise replies if possible.', 'I prefer short reports.', 'Keep replies short.', 'I prefer short.',
    'I prefer brief answers?', 'I prefer brief answers. Do not save.', 'I prefer aisle seats for this flight.',
    'I prefer aisle or window seats.', 'I prefer the aisle.', 'I prefer seats by the exit.', 'We prefer window seats.',
    '“I prefer an aisle seat.”', 'They said I prefer aisle seats.', 'I prefer aisle seats. My password is hidden.',
    'I prefer brief answers.\nI prefer aisle seats.']) {
    assert.equal(candidate(text), null, text);
    assert.equal(comparisonSubject(text), undefined, text);
  }
});
