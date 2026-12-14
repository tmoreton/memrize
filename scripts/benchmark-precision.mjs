// Synthetic challenge for partial keywords, similarly named subjects and
// unanswered questions. A null target means no note should match.
import { createHash } from 'node:crypto';
import { Store } from '../src/store.js';

const notes = [
  ['Porcelain glazing', 'Nora glazes the porcelain bowls in the afternoon.'],
  ['Stoneware glazing', 'Omar glazes the stoneware bowls before noon.'],
  ['Kiln inspection', 'Sia inspects the kiln every Monday.'],
  ['Kiln pressure', 'The pressure gauge on the kiln is digital.'],
  ['Falcon costumes', 'Store the Falcon costumes in rack F.'],
  ['Falcon props', 'Store the Falcon props in bin eight.'],
  ['Raven costumes', 'Store the Raven costumes in rack R.'],
  ['Falcon casting', 'Tomas casts the Falcon dancers.'],
  ['Sol costumes', 'Jun designs the costumes for Sol.'],
  ['Solar costumes', 'Gia designs the costumes for Solar.'],
  ['Gallery rosters', 'Keep the gallery rosters in the red drawer.'],
  ['Gallery maps', 'Jia prints the gallery maps.'],
  ['Gallery printers', 'The gallery printers are near the skylight.'],
  ['Gallery membership', 'Pat renews gallery memberships.'],
  ['Crane migration', 'Crane migration peaks in October.'],
  ['Oriole migration', 'Oriole migration peaks in August.'],
  ['Wetland recordings', 'We save wetland recordings on the silver drive.'],
  ['Mountain recordings', 'We save mountain recordings on the amber drive.'],
  ['Garden press', 'Mari operates the garden press.'],
  ['Garden labels', 'Eli designs the garden labels.'],
  ['Apricot recipes', 'File apricot recipes in the plum binder.'],
  ['Pear recipes', 'File pear recipes in the green binder.'],
  ['Orchestra training', 'Orchestra training sessions are held in the annex.'],
  ['Orchestra seats', 'Reserve the front row for orchestra guests.'],
  ['Pottery sealant', 'Our pottery sealant is water based.'],
  ['Pottery invoices', 'Chen files pottery invoices online.'],
  ['Flora ledgers', 'We store Flora ledgers in the west alcove.'],
  ['Floral ledgers', 'We store Floral ledgers in the east alcove.'],
];

const cases = [
  ['prefix', 0, 'porcel'],
  ['prefix', 1, 'stonew glaz'],
  ['prefix', 2, 'kiln insp'],
  ['prefix', 7, 'falcon cast'],
  ['prefix', 13, 'gallery membe'],
  ['prefix', 14, 'cran migr'],
  ['prefix', 16, 'wetl reco'],
  ['prefix', 25, 'pott invo'],
  ['subject', 8, 'Who designs the costumes for Sol?'],
  ['subject', 9, 'Who designs the costumes for Solar?'],
  ['subject', 26, 'Where do we store Flora ledgers?'],
  ['subject', 27, 'Where do we store Floral ledgers?'],
  ['subject', 4, 'Where do we store the Falcon costumes?'],
  ['subject', 6, 'Where do we store the Raven costumes?'],
  ['subject', 16, 'Where do we save wetland recordings?'],
  ['subject', 20, 'Where do we file apricot recipes?'],
  ['question', 0, 'Who glazes the porcelain bowls?'],
  ['question', 1, 'Who glazes the stoneware bowls?'],
  ['question', 2, 'Who inspects the kiln?'],
  ['question', 10, 'Where do we keep gallery rosters?'],
  ['question', 11, 'Who prints the gallery maps?'],
  ['question', 13, 'Who renews gallery memberships?'],
  ['question', 18, 'Who operates the garden press?'],
  ['question', 25, 'Who files the pottery invoices?'],
  ['absentSubject', null, 'Where do we store the Cormorant costumes?'],
  ['absentSubject', null, 'Where do we save shoreline recordings?'],
  ['absentSubject', null, 'Where do we file cherry recipes?'],
  ['absentSubject', null, 'Where do we keep theater rosters?'],
  ['absentSubject', null, 'Who glazes the ceramic mugs?'],
  ['absentSubject', null, 'Who designs the Meadow costumes?'],
  ['absentAction', null, 'Who pressures the kiln?'],
  ['absentAction', null, 'Who seals the pottery?'],
  ['absentAction', null, 'Who trains the orchestra?'],
  ['absentAction', null, 'Who presses the kiln?'],
  ['absentAction', null, 'Who folds the gallery maps?'],
  ['absentAction', null, 'Who repairs the garden press?']
];

const store = new Store(':memory:');
try {
  const now = Date.UTC(2026, 9, 2);
  store.initialInvite('synthetic@example.test', 'invite', now, now + 90_000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 90_000);
  const [profile, second] = store.profiles(owner.id);
  for (const [index, [title, body]] of notes.entries()) {
    const time = now + index * 1000;
    store.createMemory(profile.id, { title, body, kind: 'Fact' }, 'user', 'fixture', time);
    store.createMemory(second.id, { title, body: 'Other profile.', kind: 'Fact' }, 'user', 'fixture', time);
  }
  const outcomes = cases.map(([category, target, query]) => {
    const expected = target === null ? null : notes[target][0];
    const { items } = store.listMemories(profile.id, { query, limit: 5, offset: 0 });
    if (items.some(item => item.preview === 'Other profile.')) throw new Error('Unexpected profile.');
    const returned = items.map(item => item.title);
    return { category, query, expected, returned, hit: (returned[0] ?? null) === expected };
  });
  const positives = outcomes.filter(item => item.expected !== null);
  const negatives = outcomes.filter(item => item.expected === null);
  console.log(JSON.stringify({
    digest: createHash('sha256').update(JSON.stringify([notes, cases])).digest('hex'),
    notesPerProfile: notes.length,
    top1: { count: positives.filter(item => item.hit).length, total: positives.length },
    falsePositives: { count: negatives.filter(item => !item.hit).length, total: negatives.length },
    outcomes,
  }, null, 2));
} finally {
  store.close();
}
