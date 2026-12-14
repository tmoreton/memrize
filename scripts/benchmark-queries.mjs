// Separate SQLite check. Freeze both the wording and expected note indices
// across runs. A null target means that no note should be returned.
import { createHash } from 'node:crypto';
import { Store } from '../src/store.js';

const notes = [
  ['Terminal appearance', 'Set the terminal to light mode on the presentation machine.'],
  ['Terminal font', 'Use Fira Code at sixteen points.'],
  ['Phone display', 'Enable dark mode on the phone after sunset.'],
  ['Conference theme', 'The theme for this year’s conference is coastal ecosystems.'],
  ['Conference schedule', 'The keynotes start at eleven.'],
  ['Newsletter audience', 'The intended audience is volunteer firefighters.'],
  ['Newsletter tone', 'Use plain, friendly language throughout the newsletter.'],
  ['Newsletter deadline', 'Send each edition by Friday afternoon.'],
  ['Annual report audience', 'The report is intended for grant reviewers.'],
  ['Annual report style', 'Use formal language and include a glossary.'],
  ['File access', 'Only the audit committee can read confidential files.'],
  ['Volunteer onboarding', 'Mina leads the orientation for volunteers.'],
  ['Volunteer shifts', 'Sam schedules volunteers at the registration desk.'],
  ['Supplier onboarding', 'Lea handles registration for each supplier.'],
  ['Supplier invoices', 'Pay suppliers with a bank transfer.'],
  ['Support escalation', 'New customer disputes go to the duty officer.'],
  ['Archive database retention', 'Retain archive database backups for 45 days.'],
  ['Archive database schedule', 'Run a database backup at midnight.'],
  ['Audit retention', 'Retain audit logs for one year.'],
  ['Audit export', 'Send the audit logs to the central dashboard.'],
  ['Camera snapshots', 'Store wildlife snapshots in the field album.'],
  ['Project deployment approval', 'The technical lead approves production deployments.'],
  ['Project design approval', 'The art director approves the logos.'],
  ['Studio repository', 'The studio source lives on GitLab.'],
  ['Studio package manager', 'Install packages with pnpm.'],
  ['Studio rehearsal', 'The next recording starts at ten.'],
  ['Harbor ferry', 'The ferry departs from pier five.'],
  ['Harbor bus', 'The bus leaves from King Street.'],
];

const checks = [
  ['paraphrase', 0, 'Which theme should my terminal use?'],
  ['paraphrase', 2, 'What theme does the phone use?'],
  ['paraphrase', 5, 'Who reads the newsletter?'],
  ['paraphrase', 8, 'Who are the readers of the annual report?'],
  ['paraphrase', 11, 'Who helps new volunteers get started?'],
  ['paraphrase', 13, 'Who gets new suppliers started?'],
  ['paraphrase', 16, 'How long are archive database snapshots kept?'],
  ['paraphrase', 18, 'How long should we keep audit logs?'],
  ['neighbor', 1, 'Which terminal font should we use?'],
  ['neighbor', 3, 'What is the conference theme?'],
  ['neighbor', 6, 'What tone should the newsletter use?'],
  ['neighbor', 7, 'When is the newsletter deadline?'],
  ['neighbor', 9, 'What style should the annual report use?'],
  ['neighbor', 12, 'Who schedules volunteer shifts?'],
  ['neighbor', 14, 'How do we pay supplier invoices?'],
  ['neighbor', 17, 'When do we run the archive database backup?'],
  ['neighbor', 19, 'Where do we export the audit logs?'],
  ['neighbor', 20, 'Where do we store wildlife snapshots?'],
  ['control', 21, 'Who signs off on production deployments?'],
  ['control', 22, 'Who approves the logos?'],
  ['control', 23, 'Where is the studio repo?'],
  ['control', 24, 'How do we install dependencies for the studio?'],
  ['control', 26, 'Where does the harbor ferry depart?'],
  ['control', 27, 'Where does the harbor bus leave from?'],
  ['negative', null, 'Which theme does the browser use?'],
  ['negative', null, 'Which terminal keyboard layout should we use?'],
  ['negative', null, 'Who reads the journal?'],
  ['negative', null, 'Who edits the newsletter?'],
  ['negative', null, 'Who helps new interns get started?'],
  ['negative', null, 'Who handles volunteer reimbursements?'],
  ['negative', null, 'How long do we keep customer snapshots?'],
  ['negative', null, 'Where do we store satellite snapshots?'],
  ['negative', null, 'How long do we retain chat messages?'],
  ['negative', null, 'Who approves travel expenses?'],
  ['negative', null, 'Which train stops by the hotel?'],
  ['negative', null, 'When does the observatory open?'],
];

function evaluate(store) {
  const now = Date.UTC(2026, 11, 1);
  store.initialInvite('synthetic@example.test', 'invite', now, now + 90_000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 90_000);
  const [work, other] = store.profiles(owner.id);
  for (const [index, [title, body]] of notes.entries()) {
    const time = now + index * 1000;
    store.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'fixture', time);
    store.createMemory(other.id, { title, body: 'Unrelated profile.', kind: 'Fact' }, 'user', 'fixture', time);
  }
  const outcomes = checks.map(([category, target, query]) => {
    const { items } = store.listMemories(work.id, { query, offset: 0, limit: 5 });
    if (items.some(item => item.preview === 'Unrelated profile.')) throw new Error('Unexpected profile.');
    const returned = items.map(item => item.title);
    const expected = target === null ? null : notes[target][0];
    const hit = expected === null ? !returned.length : returned[0] === expected;
    return { category, query, hit, expected, returned };
  });
  const positives = outcomes.filter(item => item.expected !== null);
  const negatives = outcomes.filter(item => item.expected === null);
  return {
    digest: createHash('sha256').update(JSON.stringify([notes, checks])).digest('hex'),
    notesPerProfile: notes.length,
    top1: { count: positives.filter(item => item.hit).length, total: positives.length },
    falsePositives: { count: negatives.filter(item => !item.hit).length, total: negatives.length },
    outcomes,
  };
}

const store = new Store(':memory:');
try {
  console.log(JSON.stringify(evaluate(store), null, 2));
} finally {
  store.close();
}
