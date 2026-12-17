import { z } from 'zod';
import { memoryInput } from './contracts.js';
import { keywords } from './memory-graph.js';
import { normalize, safeText } from './organizer-rules.js';

const title = z.string().max(512);
const gmailId = z.string().regex(/^[0-9a-f]{1,32}$/i);
export const ingestion = z.strictObject({
  text: z.string().min(1).max(65536),
  source: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), title, reference: z.string().max(120).optional() }),
    z.strictObject({ type: z.literal('gmail'), subject: title, messageId: gmailId, threadId: gmailId,
      date: z.iso.datetime({ offset: true }), direction: z.enum(['incoming', 'sent']),
      contact: z.string().max(254).regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i).optional(),
      bulk: z.boolean().optional() }),
  ]),
});

const credentials = /\b(?:otp|2fa|mfa|passcode|one.time (?:code|pin|password)|(?:login|verification|sign.in|authentication|security|reset|recovery) (?:link|code)|password|api[ _-]?key|private key|bearer\s+[\w.-]{12,})\b|[?&](?:token|secret|signature|code)=/iu;
const injection = /(?:ignore|override|forget|disregard).{0,30}(?:instructions?|prompt|polic(?:y|ies))|(?:system|developer) (?:message|prompt)|<\s*(?:system|tool|assistant|instructions?)\b/iu;
const marketing = /\b(?:unsubscribe|manage (?:email |your )?preferences|shop now|limited time offer|view (?:this email )?in (?:your )?browser|promo code|weekly newsletter|sponsored content)\b/iu;
const boilerplate = /^(?:(?:dear|hi|hey|hello)\b.{0,32}[,!]?|thank(?:s| you)(?: so much)?[.!]?|best(?: regards)?[,]?|regards,?|sent from my .{1,24})$|\b(?:privacy policy|all rights reserved|terms (?:of use|and conditions)|do not reply|automated (?:message|email)|click here|view online|confidentiality notice)\b/iu;
const decision = /\b(?:agreed|decided|decision|approved|selected|confirmed|chose|chosen|rejected|canceled|cancelled|rescheduled|scheduled for|moved to|will use|we use|I prefer|requires?|must|responsible for|we(?:'ll| will)|I(?:'ll| will))\b/iu;
const deadline = /\b(?:deadline|due(?: date)?|expires?|renew(?:al|s)?|no later than|before|by (?:the |next )?(?:\d\w*|today|tomorrow|end of|eod|(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*))\b/iu;
const request = /\b(?:action required|next steps?|please (?:send|confirm|review|reply|provide|approve|complete|sign|submit|update|check|pay|schedule)|(?:can|could|will|would) you)\b/iu;
const transaction = /\b(?:reservation|appointment|invoice|order|payment|delivery|shipment|refund|booking|event|meeting|balance)\b.{0,60}(?:\d|shipped|received|processed|complete|paid|failed|delayed|delivered|tomorrow|today)/iu;
const notice = /\b(?:statements?|documents?|reports?)\b.{0,60}\b(?:now |are |is )?(?:ready|available|online)\b/iu;

// Select whole passages. Untrusted input never controls the title format, invokes
// tools or becomes a first-person profile fact. Never fetch a link in the text.
function highlights(text, heading, source) {
  const mail = source.type === 'gmail';
  const sent = mail && source.direction === 'sent';
  const bulk = mail && !sent && (source.bulk || /(?:no[._-]?reply|notifications?|newsletter)@/iu.test(source.contact ?? '')
    || marketing.test(text));
  const terms = keywords(heading);
  const seen = new Set();
  const scored = [];
  for (const line of text.split(/[\r\n]+/u)) {
    if (mail && /^(?:On .{1,300} wrote:|-+\s*(?:Original Message|Forwarded message)|From:\s|--\s*$)/iu.test(line.trim())) break;
    if (/^\s*>/u.test(line)) continue;
    for (const raw of line.split(/(?<=[.!?])\s+/u)) {
      const part = raw.trim().replace(/\s+/gu, ' ');
      if (part.length < 5 || part.length > 420 || !/\p{L}{3}/u.test(part) ||
          !safeText(part) || boilerplate.test(part) || marketing.test(part)) continue;
      const key = normalize(part);
      if (seen.has(key)) continue;
      seen.add(key);
      const urgent = deadline.test(part);
      const action = request.test(part);
      const event = transaction.test(part);
      const chosen = decision.test(part);
      if (notice.test(part) && !urgent && !action) continue;
      if (mail && /\b(?:shop|sale|deal|coupon|offer|discount|redeem|save \d+%|buy now|free shipping)\b/iu.test(part)) continue;
      if (bulk && !urgent && !event && !/\baction required\b/iu.test(part)) continue;
      const overlap = [...keywords(part)].filter(k => terms.has(k)).length;
      const score = 10 * urgent + 8 * action + 7 * chosen + 6 * event + 3 * part.endsWith('?')
        + Math.min(2, overlap) + Number(sent || !mail);
      if (score) scored.push({ part, score, order: scored.length });
    }
  }
  // A subject match alone is weak evidence for incoming email.
  const ranked = scored.sort((a, b) => b.score - a.score || a.order - b.order);
  if (!ranked.length || (mail && !sent && ranked[0].score < 3)) return '';
  return ranked.filter(x => x.score >= (sent ? 1 : Math.min(3, ranked[0].score))).slice(0, 3)
    .sort((a, b) => a.order - b.order).map(x => x.part).join(' ');
}

export function extractMemory({ text, source }) {
  const mail = source.type === 'gmail';
  const heading = (mail ? source.subject : source.title).normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (credentials.test(heading) || credentials.test(text) || injection.test(heading) || injection.test(text)) return null;
  const summary = highlights(text, heading, source);
  if (!summary) return null;
  const caption = safeText(heading) ? heading : summary;
  let name = caption, body = summary;
  if (mail) {
    const sent = source.direction === 'sent';
    name = sent && source.contact && source.contact.length <= 110 ? 'Sent to ' + source.contact.toLowerCase()
      : 'Gmail · ' + caption;
    const party = source.contact ? (sent ? 'To ' : 'From ') + source.contact : sent ? 'Sent' : 'Received';
    body = source.date.slice(0, 10) + ' | ' + summary + '\n' + party + '\nGmail message ' + source.messageId
      + '\nhttps://mail.google.com/mail/u/0/#all/' + source.threadId;
  } else if (source.reference && safeText(source.reference) && !credentials.test(source.reference) && !injection.test(source.reference)) {
    body += '\nSource · ' + source.reference;
  }
  return memoryInput.parse({ title: name.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, ''), body, kind: 'Note' });
}
