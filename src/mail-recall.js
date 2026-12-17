// Only generated, source-linked mail gets email-specific ranking. Keep the full
// original record for display and exact recipient lookups, never embed its URL.
export function mailContent({ title, body }) {
  if (!body?.includes('\nGmail message ') || !/^(?:Gmail · |Sent to )/u.test(title)) return;
  const parsed = /^(\d{4}-\d\d-\d\d(?:T[\d:.]+Z)?) \| (.+)\n(?:Received|Sent|(?:From|To) [^\n]+)\nGmail message [a-f0-9]+\nhttps:\/\/mail\.google\.com\/mail\/u\/0\/#all\/([a-f0-9]+)$/iu.exec(body);
  if (!parsed) return;
  return { title: title.startsWith('Sent to ') ? '' : title.slice(8),
    body: parsed[2].replace(/ · Account reference [a-f0-9]{8}$/u, ''), at: Date.parse(parsed[1]), thread: parsed[3] };
}

export function embeddingText(row) {
  const m = mailContent(row) ?? row;
  return (m.title + '\n' + m.body).trim();
}

// Never drop a named qualifier such as "dentist" or "vendor". Apply the same
// extra candidate group to both keyword indexes, then verify the actual note.
const filler = new Set('a any are they have my the need noted attention when do i how much is due date to pay already next scheduled automatically automatic upcoming soon now or what before please'.split(' '));
export function mailTopic(terms) {
  const subjects = terms.filter(t => !filler.has(t) && !['latest', 'update', 'review', 'new', 'recent'].includes(t));
  if (subjects.length === 1 && subjects[0].length >= 3) return subjects[0];
}

export function mailIntent(terms) {
  const has = term => terms.includes(term);
  const only = allowed => terms.every(t => filler.has(t) || allowed.includes(t));
  if (has('invoice') && only(['invoice'])) return 'invoice';
  if ((has('bill') || has('owe')) && only(['bill', 'owe', 'anything', 'payment'])) return 'bill';
  if ((has('payment') || has('autopay')) && (has('automatic') || has('automatically') || has('autopay') || has('scheduled'))
    && only(['payment', 'autopay'])) return 'autopay';
  if (mailTopic(terms) && (has('latest') || has('update') || has('review'))) return 'topic';
  if (has('refund') && only(['refund', 'pending', 'failed'])) return 'refund';
  if (has('dispute') && only(['payment', 'dispute', 'evidence', 'deadline'])) return 'dispute';
}

export function mailScore(mail, intent, terms) {
  if (!mail || !intent) return 0;
  const content = mail.title + ' ' + mail.body;
  switch (intent) {
    case 'invoice': return /\binvoice\b/iu.test(content) && /\b(?:due|invoice)\b/iu.test(mail.body) ? 130 : 0;
    case 'bill': return /\b(?:amount due|minimum payment due|due date)\b/iu.test(mail.body)
      ? (/\b(?:scheduled payment|automatic payments|autopay)\b/iu.test(content) ? 108 : 142) : 0;
    case 'autopay': return /\b(?:scheduled payment|payment (?:is )?scheduled|automatic payment amount)\b/iu.test(mail.body)
      ? 155 : /\b(?:automatic payments enabled|autopay on)\b/iu.test(mail.body) ? 85 : 0;
    case 'topic': {
      const topic = mailTopic(terms);
      return content.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(topic) ? 130 : 0;
    }
    case 'refund': return /\brefunds?\b/iu.test(content) &&
      (!terms.includes('failed') || /\bfailed\b/iu.test(content)) &&
      (!terms.includes('pending') || /\bpending\b/iu.test(content)) ? 135 : 0;
    case 'dispute': return /\bdispute\b/iu.test(content) ? 135 : 0;
    default: return 0;
  }
}
