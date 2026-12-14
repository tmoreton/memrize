import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.js';
import { listVectorMemories } from '../src/vector-memory.js';

test('completed questions require the subject and action, while keywords can complete prefixes', async t => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  const now = Date.now();
  db.initialInvite('precision@example.test', 'invite', now, now + 60_000);
  const owner = db.acceptInvite('invite', 'hash', 'session', now, now + 60_000);
  const [profile, other] = db.profiles(owner.id);
  const pk = 'USER#' + owner.id;
  const notes = [
    ['Manual reviewer', 'Ask Lee.'],
    ['Manual editor', 'Ask Sid.'],
    ['Public manual', 'Kent translates the public manual.'],
    ['Private manual', 'Lina translates the private manual.'],
    ['Public manual deadline', 'The fourth edition is due on Tuesday.'],
    ['Public reports', 'Save public reports in the blue folder.'],
    ['App store', 'Use the mobile homepage.'],
    ['Mobile links', 'The link is in our app store.'],
    ['Map links', 'The app location link is here.'],
    ['Build configuration', 'Start in the build directory.'],
    ['Authentication flow', 'The web flow uses passkeys.'],
    ['Author flow', 'Authors can add contributors.'],
    ['Workshop light meter', 'The workshop light meter is on a shelf.'],
    ['Release notes', 'The release notes are in the repo.'],
    ['Release ownership', 'Assigned to Lee.'],
    ['Review team', 'Ron is reviewing the budget.'],
    ['Travel plans', 'Kim is writing the itinerary.'],
    ['Publication', 'Ada is editing the newsletter.'],
    ['Artwork archive', 'File the prints alphabetically.'],
    ['Plane', 'I prefer aisle seats.'],
    ['Conversation', 'I prefer brief answers.'],
    ['Reception', 'The seating chart has three long rows.'],
    ['Team', 'Lee replies to support questions.'],
  ].map(([title, body], index) => {
    const row = db.createMemory(profile.id, { title, body, kind: 'Fact' }, 'user', 'Test', now + index);
    return { ...row, pk, sk: 'MEMORY#' + profile.id + '#' + row.id, embedding: [0.412] };
  });
  // Weak vector overlap should not rescue the wrong action or the wrong subject.
  const hosted = { pk, table: 'qa', key: sk => ({ pk, sk }), embed: async () => [1], client: {
    async send(command) {
      switch (command.constructor.name) {
        case 'SearchVectorsCommand': return { SearchResults: notes.map(Item => ({ Item })) };
        case 'QueryCommand': return {};
        case 'BatchGetCommand': return { Responses: { qa: notes.toReversed() } };
        default: assert.fail('Unexpected command');
      }
    },
  } };
  for (const [query, expected] of [
    ['Who reviews the manual?', 'Manual reviewer'],
    ['Who edits the manual?', 'Manual editor'],
    ['Who edits the public manual?'],
    ['Who edits the public manual'],
    ['Who translates the private manual?', 'Private manual'],
    ['Who translates the archived manual?'],
    ['Where do we file the prints?', 'Artwork archive'],
    ['Where do we file the museum prints?'],
    ['Where are public reports stored?', 'Public reports'],
    ['Where do we save the private reports?'],
    ['Where is the build config?', 'Build configuration'],
    ['What is the auth flow?', 'Authentication flow'],
    ['Who meters the workshop light?'],
    ['Where do we keep the release notes?', 'Release notes'],
    ['Who owns the release?', 'Release ownership'],
    ['Who reviews the budget?', 'Review team'],
    ['Who writes the itinerary?', 'Travel plans'],
    ['Who edits the newsletter?', 'Publication'],
    ['What are my seating preferences?', 'Plane'],
    ['seating preferences', 'Plane'],
    ['How long should my replies be?', 'Conversation'],
    ['long should replies be', 'Conversation'],
    ['What is my preferred response length?', 'Conversation'],
    ['What are the seating preferences for the museum?'],
  ]) {
    const options = { query, offset: 0, limit: 5 };
    const wanted = expected ? [expected] : [];
    assert.deepEqual(db.listMemories(profile.id, options).items.map(item => item.title), wanted, query);
    assert.deepEqual((await listVectorMemories(hosted, profile.id, options)).rows.map(row => row.title), wanted, query);
    assert.deepEqual(db.listMemories(other.id, options).items, []);
  }
  const partial = db.listMemories(profile.id, { query: 'publ manu deadl', offset: 0, limit: 1 });
  assert.equal(partial.items[0]?.title, 'Public manual deadline');
  const link = { query: 'Where is the app store link?', offset: 0, limit: 1 };
  assert.equal(db.listMemories(profile.id, link).items[0]?.title, 'Mobile links');
  assert.equal((await listVectorMemories(hosted, profile.id, link)).rows[0]?.title, 'Mobile links');
});
