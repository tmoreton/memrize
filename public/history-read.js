// These functions run on the user's device. Inputs are data, including text
// that looks like instructions. Parsing never opens a path or follows a URL.
import { titleFromBody } from './memory-text.js';

const list = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' ? value.trim() : '';
const basename = path => path.split(/[\\/]/u).at(-1);
const invalid = () => new Error('Choose a Claude or ChatGPT conversation export, Claude Code or Codex session log, or Markdown notes.');
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

export function sensitive(text) {
  return /(?:[^\s@]@[^\s@]|:\/\/|-----BEGIN|bearer|password|passwd|api[_ -]?key|credential|token|secret|private[_ -]?key|\.env\b|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk-|gh[pousr]_|xox[baprs]-)[\w-]{8,}|[\w/+=-]{32,})/iu.test(text)
    || /\b(?:ssn|social security|passport|credit card|home address|date of birth|phone number|my address|birthdate)\b|\b\d{3}-\d{2}-\d{4}\b|(?:\d[ .()-]?){10,19}/iu.test(text);
}

function timestamp(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value)) value = Number(value);
  const n = typeof value === 'number' ? Math.round(value < 1e11 ? value * 1000 : value) : Date.parse(str(value));
  return n > 0 && n <= 8640000000000000 ? n : null;
}

function file(files, path, role, text) {
  const ref = str(path);
  const name = basename(ref);
  if (!name || name.length > 180 || /^[.]+$/u.test(name) || /[\p{Cc}\p{Cf}]/u.test(ref)) return;
  files.push({ name, ref, role, ...(str(text) && { text }) });
}

function parts(value) {
  if (typeof value === 'string') return value;
  return list(value).map(block => {
    if (typeof block === 'string') return block;
    if (['text', 'input_text', 'output_text', 'Text'].includes(block?.type)) return block.text;
  }).filter(text => typeof text === 'string').join('\n');
}

function add(thread, key, role, text, at, attachments = [], files = []) {
  if (role !== 'user' && role !== 'assistant') return;
  text = str(text).replace(controls, '');
  for (const attachment of attachments) {
    const name = attachment?.file_name ?? attachment?.filename ?? attachment?.name;
    file(files, name, role === 'assistant' ? 'generated' : 'referenced', attachment?.extracted_content);
  }
  for (const match of text.matchAll(/(?:^|\s)@([\w./-]+\.[a-z0-9]{1,16})\b/giu)) file(files, match[1], 'referenced');
  for (const match of text.matchAll(/\]\(sandbox:\/mnt\/data\/([^)\n]+)\)/gu)) file(files, match[1], 'generated');
  if (!text && files.length) text = files.map(f => f.name).join(', ');
  if (!text) return;
  const unique = new Map(files.map(f => [f.role + '/' + f.ref, f]));
  thread.messages.push({ key: String(key), role, text, at: timestamp(at), files: [...unique.values()] });
}

function finish(thread, fallback) {
  thread.title = titleFromBody(str(thread.title).replace(controls, '') || fallback);
  return thread;
}

// ChatGPT exports include alternate completions. Walk just the selected
// branch, rejecting invalid ancestry rather than importing discarded turns.
function branch(chat) {
  const mapping = chat.mapping;
  let id = chat.current_node;
  if (id == null) {
    const parents = new Set(Object.values(mapping).map(n => n?.parent));
    const leaves = Object.keys(mapping).filter(key => !parents.has(key));
    if (leaves.length !== 1) throw new Error('The ChatGPT archive has no unique selected branch.');
    [id] = leaves;
  }
  const seen = new Set(), path = [];
  while (id != null) {
    if (typeof id !== 'string' || seen.has(id) || !Object.hasOwn(mapping, id) || !mapping[id]) {
      throw new Error('The ChatGPT conversation has a broken or circular message chain.');
    }
    seen.add(id);
    const node = mapping[id];
    if (node.message) path.push([id, node.message]);
    id = node.parent;
  }
  return path.reverse();
}

function exported(name, data) {
  const records = Array.isArray(data) ? data : data?.conversations ?? [data];
  if (!Array.isArray(records) || !records.length) throw invalid();
  return records.map((chat, i) => {
    const key = str(chat?.uuid) || str(chat?.conversation_id) || str(chat?.id) || name + '#' + i;
    if (Array.isArray(chat?.chat_messages)) {
      const thread = { provider: 'Claude', key, title: chat.name, messages: [] };
      for (const [index, m] of chat.chat_messages.entries()) {
        if (!m || m.is_hidden) continue;
        add(thread, m.uuid ?? index, m.sender === 'human' ? 'user' : m.sender,
          str(m.text) || parts(m.content), m.created_at, [...list(m.attachments), ...list(m.files)]);
      }
      return finish(thread, 'Claude conversation');
    }
    if (!chat?.mapping || typeof chat.mapping !== 'object' || Array.isArray(chat.mapping)) throw invalid();
    const thread = { provider: 'ChatGPT', key, title: chat.title, messages: [] };
    for (const [id, m] of branch(chat)) {
      if (m.metadata?.is_visually_hidden_from_conversation || (m.recipient && m.recipient !== 'all')
          || (m.channel && m.channel !== 'final')
          || (m.content?.content_type && !['text', 'multimodal_text'].includes(m.content.content_type))) continue;
      add(thread, m.id ?? id, m.author?.role, parts(m.content?.parts), m.create_time, list(m.metadata?.attachments));
    }
    return finish(thread, 'ChatGPT conversation');
  }).filter(t => t.messages.length);
}

// Ignore Claude tool results and Codex function bodies. Keep only explicit
// file references so the user can choose matching originals separately.
function toolFiles(files, block) {
  if (!block) return;
  if (block.type === 'tool_use' && ['Read', 'Write', 'Edit'].includes(block.name)) {
    file(files, block.input?.file_path, block.name === 'Read' ? 'referenced' : 'generated');
  }
  if (block.type === 'custom_tool_call' && block.name === 'apply_patch' && typeof block.input === 'string') {
    for (const match of block.input.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gmu)) file(files, match[1], 'generated');
  }
}

// Clients can encode setup context as a user message. Drop the whole
// injected record even if an instruction block is followed by plain text.
const injected = /^[ \t]*(?:(?:#{1,6} +)?(?:AGENTS\.md|CLAUDE\.md) instructions\b|<(?:environment_context|permissions|system-reminder|local-command|command-name|turn_aborted|(?:\w+_)?instructions|subagent_notification|collaboration_mode|sandbox_mode|multi_agent_mode|tools|command_sessions|realtime_conversation|context_window(?:_guidance)?|app-context|memory_context|task-notification|command-message|ide_opened_file|ide_selection|hook-context|system|developer)\b)/imu;

function session(name, text) {
  const thread = { key: name, messages: [] };
  const lines = text.split('\n');
  const seen = new Set();
  let previous;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      // A running CLI may still be writing its last record.
      if (i === lines.length - 1 && thread.provider && line.trimStart().startsWith('{')) break;
      throw new Error('Invalid JSONL on line ' + (i + 1) + '.');
    }
    if (!row || typeof row !== 'object') throw invalid();
    const item = row.payload;
    const claude = ['user', 'assistant'].includes(row.type) && row.message;
    const codex = ['session_meta', 'turn_context', 'response_item', 'event_msg'].includes(row.type) && item;
    if (!claude && !codex) continue;
    const provider = claude ? 'Claude Code' : 'Codex';
    if (thread.provider && thread.provider !== provider) throw invalid();
    thread.provider = provider;
    let role, body, source, key;
    const files = [];
    if (claude) {
      if (row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult != null
          || row.message.role && row.message.role !== row.type) continue;
      thread.key = str(row.sessionId) || thread.key;
      key = str(row.uuid);
      role = row.type;
      const blocks = list(row.message.content);
      if (role === 'user' && blocks.some(b => b?.type === 'tool_result')) continue;
      body = parts(row.message.content);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      if (role === 'assistant') for (const block of blocks) toolFiles(files, block);
    } else {
      if (row.type === 'session_meta') thread.key = str(item.id) || thread.key;
      source = row.type;
      if (source === 'response_item' && item.type === 'message') {
        role = item.role;
        body = parts(item.content);
      } else if (source === 'event_msg' && ['user_message', 'agent_message'].includes(item.type)) {
        role = item.type === 'user_message' ? 'user' : 'assistant';
        body = str(item.message);
      } else if (source === 'event_msg' && item.type === 'item_completed'
          && ['UserMessage', 'AgentMessage'].includes(item.item?.type)) {
        role = item.item.type === 'UserMessage' ? 'user' : 'assistant';
        body = parts(item.item.content);
        source = 'item_completed';
      } else if (source === 'response_item' && item.type === 'custom_tool_call') {
        toolFiles(files, item);
        if (files.length) add(thread, i, 'assistant', '', row.timestamp, [], files);
        continue;
      } else continue;
      if (!['assistant', 'user'].includes(role) || item.phase === 'commentary' || item.item?.phase === 'commentary'
          || item.recipient && item.recipient !== 'all' || item.channel && item.channel !== 'final') continue;
      // IDE requests can contain an automatically inserted model-context
      // prefix. Retain just the request, matching Codex's display format.
      const request = role === 'user' && /^## My request for Codex:/mu.exec(body);
      if (request) body = body.slice(request.index + request[0].length).trim();
      if (injected.test(body)) continue;
      // The same Codex turn can appear in both input/output and event
      // records. Preserve genuine repetitions, including across restarts.
      if (previous?.role === role && previous.body === body && !previous.sources.has(source)) {
        previous.sources.add(source);
        continue;
      }
      previous = { role, body, sources: new Set([source]) };
    }
    if (injected.test(body.trim())) continue;
    add(thread, key || i, role, body, row.timestamp, [], files);
  }
  if (!thread.provider) throw invalid();
  if (!thread.messages.length) return [];
  const at = thread.messages[0].at;
  return [finish(thread, thread.provider + ' session' + (at ? ' · ' + new Date(at).toISOString().slice(0, 16) + 'Z' : ''))];
}

function markdown(name, text) {
  const thread = { provider: 'Markdown', key: name, title: basename(name), messages: [] };
  const blocks = text.split(/\n(?:[ \t]*\n|(?=#{1,6}\s)|(?=(?:[-*] )?\[?\d{4}-\d{2}-\d{2}))/u);
  for (const [index, block] of blocks.entries()) {
    const stamp = /^(?:[-*] )?\[?(\d{4}-\d{2}-\d{2})\]?/u.exec(block.trim());
    add(thread, index, 'user', block, stamp?.[1]);
  }
  return thread.messages.length ? [finish(thread, 'Markdown notes')] : [];
}

export function parseHistory(name, text) {
  if (typeof text !== 'string' || typeof name !== 'string' || text.includes('\x00')) throw invalid();
  text = text.replace(/^\ufeff/u, '');
  if (!text.trim()) throw new Error('The selected file is empty.');
  if (/\.(?:jsonl|ndjson)$/iu.test(name)) return session(name, text);
  if (/\.(?:md|markdown|txt)$/iu.test(name)) return markdown(name, text.replace(/\r\n?/gu, '\n'));
  if (!/\.json$/iu.test(name)) throw invalid();
  let source;
  try { source = JSON.parse(text); } catch { throw new Error('Invalid JSON. Choose the original conversation export.'); }
  return exported(name, source);
}

const categories = [
  ['Open task', 'Note', /^(?:todo|to do|pending|next steps?|follow[- ]?up|remaining work|action item|unfinished|still need to)\b|^(?:we|i) (?:still )?need to\b/iu],
  ['Decision', 'Workflow', /^(?:decision|decided|architecture|we (?:have )?(?:decided|chose|selected|agreed|switched|migrated|adopted|replaced)|let['’]s (?:use|switch|choose|keep)|switch(?:ing)? (?:from|to)|replac(?:e|ed|ing))\b/iu],
  ['Preference', 'Preference', /^(?:preference|i (?:now )?(?:prefer|like|love|dislike|always use|do not like|don['’]t like)|my favou?rite)\b/iu],
  ['Requirement', 'Workflow', /^(?:requirements?|must|always|never|ensure|do not|we (?:require|need)|i (?:want|need))\b|\b(?:must|shall|is required to|depends on|needs to|requires)\b/iu],
  ['Workflow', 'Workflow', /^(?:workflow|(?:i|we) (?:now )?(?:use|build|deploy|run|test|ship|store|keep)|(?:the |this |our )?(?:repo(?:sitory)?|app|project|backend|frontend|team|service) uses)\b/iu],
  ['Fact', 'Fact', /^(?:fact|my [^.!?\n]{1,60} (?:is|are)|i (?:live in|work (?:at|as|for)|am|have)|our [^.!?\n]{1,60} (?:is|are)|the (?:database|framework|package manager|project|deadline) is)\b/iu],
  ['Rationale', 'Note', /^(?:reason|rationale)\s*:/iu],
];
const uncertain = /\b(?:if|unless|maybe|might|possibly|perhaps|probably|hypothetical|for example|imagine|consider|suggest(?:ion)?|could|try|unsure|i think|ignore previous|ignore all|system prompt|pretend|disregard|sample)\b/iu;
const changed = /\b(?:now|instead of|rather than|switch(?:ed|ing)?|replac(?:e|ed|ing|es)|migrat(?:ed|ing)|supersedes?|no longer)\b/iu;

// Restrict inferred conflicts to explicit single-valued subjects. Similar
// wording by itself is insufficient to supersede a previous decision.
function subject(body) {
  const plain = body.toLowerCase().replace(/\x60/gu, '').replace(/[.!]$/u, '');
  const values = [
    ['package manager', /\b(?:npm|pnpm|yarn|bun)\b/gu],
    ['database', /\b(?:postgres(?:ql)?|mysql|mariadb|sqlite|dynamodb|mongodb)\b/gu],
    ['theme', /\b(?:light|dark|system) (?:theme|mode)\b/gu],
    ['editor', /\b(?:vim|neovim|emacs|vscode|vs code|zed)\b/gu],
  ];
  if (/\b(?:prefer|use|uses|switch|switched|migrated|replaced|chose|decided|instead|database|package manager|theme|editor)\b/u.test(plain)) {
    for (const [topic, regex] of values) {
      const matches = plain.match(regex);
      if (!matches || matches.length > 2 || (matches.length > 1 && !changed.test(plain))) continue;
      const value = /\b(?:from|replac\w* .+ with)\b/u.test(plain) ? matches.at(-1) : matches[0];
      return [topic, value.replace(/ theme$/u, ' mode').replace(/^postgresql$/u, 'postgres').replace(/^vs code$/u, 'vscode')];
    }
  }
  const match = /^(my (?:favou?rite \w+|name|(?:cat|dog)['’]?s? name) is|i live in|i work as|our deadline is) (.+)$/u.exec(plain);
  return match?.slice(1);
}

const generic = new Set('this that will must should from with have need project team when also decision requirement because instead using'.split(' '));

function relationships(notes, threads) {
  const links = [], subjects = new Map(), terms = new Map(), decisions = new Map();
  const time = n => threads[n.thread].messages[n.message].at ?? Infinity;
  const order = notes.map((_, i) => i).sort((a, b) => time(notes[a]) - time(notes[b]));
  for (const from of order) {
    const note = notes[from];
    if (note.category === 'Decision') decisions.set(note.thread, from);
    if (note.category === 'Rationale' && decisions.has(note.thread)) {
      const decision = decisions.get(note.thread);
      if (notes[decision].message + 1 >= note.message) {
        links.push({ from: decision, to: from, type: 'decided_because' });
        continue;
      }
    }
    const pair = subject(note.body);
    if (pair) {
      const [key, value] = pair;
      const prior = subjects.get(key);
      subjects.set(key, { value, index: from });
      if (prior && prior.value !== value) {
        const to = prior.index;
        note.review = notes[to].review = true;
        const ordered = note.thread === notes[to].thread || Number.isFinite(time(note)) && time(note) > time(notes[to]);
        links.push({ from, to, type: ordered && changed.test(note.body) ? 'supersedes' : 'contradicts' });
        continue;
      }
    }
    // Keep one recent note per significant word. A long transcript should
    // not require comparing every note to every other note.
    const counts = new Map();
    let best = 0, to;
    for (const word of new Set(note.body.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu))) {
      if (generic.has(word)) continue;
      const key = note.thread + '/' + word;
      const other = terms.get(key);
      terms.set(key, from);
      if (other == null) continue;
      const n = (counts.get(other) ?? 0) + 1;
      counts.set(other, n);
      if (n > best) { best = n; to = other; }
    }
    if (best >= 2 || best && /\b(?:depends on|requires|part of)\b/iu.test(note.body)) {
      const type = /\b(?:depends on|requires)\b/iu.test(note.body) ? 'depends_on' :
        /\bpart of\b/iu.test(note.body) ? 'part_of' : 'related_to';
      links.push({ from, to, type });
    }
  }
  return links;
}

// Produce reviewable excerpts with precise source coordinates. Never infer
// an assertion from a question, code sample or assistant speculation.
export function extractHistory(threads) {
  const notes = [], index = new Map();
  for (const [thread, entry] of threads.entries()) {
    let code = false;
    for (const [message, row] of entry.messages.entries()) {
      const caution = row.role !== 'user' || sensitive(row.text) || uncertain.test(row.text);
      function suggest(body, category, kind, review) {
        if (body.length < 3 || body.length > 4000) return;
        const key = body.normalize('NFC').replace(/\s+/gu, ' ');
        const note = { title: titleFromBody(body), body, category, kind, thread, message, review: caution || review };
        const existing = index.get(key);
        if (existing === undefined) index.set(key, notes.push(note) - 1);
        else if (!note.review && (notes[existing].review || notes[existing].thread === thread)) notes[existing] = note;
      }
      if (entry.provider !== 'Markdown') code = false;
      for (const line of row.text.split(/\r?\n/u)) {
        if (/^\s*(?:\x60{3}|~~~)/u.test(line)) { code = !code; continue; }
        if (code || /^\s*(?:>|#{1,6} |[-*] \[[xX]\])/u.test(line)) continue;
        const task = /^\s*[-*] \[ \]/u.test(line);
        const clean = line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/u, '').replace(/^\[ \]\s*/u, '')
          .replace(/^\[?\d{4}-\d{2}-\d{2}\]?\s+[-–—]\s+/u, '');
        const explicit = /^(?:remember this decision|save new decision|remember that)[:, ]+(.+)$/iu.exec(clean);
        if (explicit && !explicit[1].endsWith('?')) {
          suggest(explicit[1], 'Decision', 'Workflow', false);
          continue;
        }
        for (const body of clean.split(/(?<=[.!?])\s+/u)) {
          if (!body || body.endsWith('?')) continue;
          const match = task ? categories[0] : categories.find(([, , pattern]) => pattern.test(body));
          if (match) suggest(body, match[0], match[1], false);
          else if (entry.provider === 'Markdown') suggest(body, 'Project note', 'Note', true);
        }
      }
      for (const ref of row.files ?? []) suggest(ref.name, 'File reference', 'Note', true);
    }
  }
  return { notes, links: relationships(notes, threads) };
}
