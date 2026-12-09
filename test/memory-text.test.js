import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitSources } from '../public/memory-text.js';

test('source lists retain each title, score and link, including untitled entries', () => {
  const url = 'https://www.reddit.com/r/example/comments/abc/_/def/';
  const input = ['Writing guide.', '', 'Sources', '- Score 9 · Comment ' + url + ' · First title', '- ' + url].join('\r\n');
  assert.deepEqual(splitSources(input), {
    text: 'Writing guide.',
    sources: [
      { detail: 'Score 9 · Comment', url, title: 'First title' },
      { detail: undefined, url, title: url },
    ],
  });
});

test('unrecognized text and source lists containing invalid links use the plain text view', () => {
  for (const text of [
    'Read the Sources section.',
    'Sources\n- Score 9 · Comment javascript:example()',
    'Sources\n- https://',
    'Sources\n- https://example.com/a · A source\nKeep this paragraph verbatim.',
  ]) assert.equal(splitSources(text), null);
});
