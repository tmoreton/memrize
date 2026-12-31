// These functions run on the user's device. Inputs are data, including text
// that looks like instructions. Parsing never opens a path or follows a URL.
import { sameCaption, titleFromBody } from './memory-text.js';

const list = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' ? value.trim() : '';
const basename = path => path.split(/[\\/]/u).at(-1);
const invalid = () => new Error('Choose a Claude or ChatGPT conversation export, Claude Code or Codex session log, or Markdown notes.');
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

// Labels, never the matching substrings, are safe to include in counts.
// Keep the automatic guard shared by the reader, watcher and server.
const hardStops = [
  ['Hidden characters', new RegExp(controls.source, 'u')],
  ['Credential pattern', /-----BEGIN|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk-|gh[pousr]_|xox[baprs]-)[\w-]{8,}|(?:mzc?|mza|mzd|mem)_\w{8,}|(?:authorization|cookie|session(?:id)?|access[_ -]?key)\s*[:=]/iu],
  ['Private details', /\b(?:ssn|social security|passport|credit card|home address|date of birth|phone number|my address|birthdate|passcode|one.time code|routing number|security code|recovery (?:key|code|phrase)|access key|auth code|pin code)\b|\b\d{3}-\d{2}-\d{4}\b/iu],
  ['Private configuration', /\.env\b|(?:^|[\\/])\.(?:ssh|aws|gnupg|config)(?:[\\/]|$)/iu],
  ['Agent metadata', /<(?:send_user_message_question_reply|environment_context|function_calls|tool_result|system-reminder|permissions instructions|skills_instructions|subagent_notification|developer|turn_aborted|instructions|agent_instructions|command_sessions)\b|^(?:# AGENTS\.md instructions|You are (?:ChatGPT|Codex)|Message Type: (?:MESSAGE|FINAL_ANSWER))/imu],
];
const securityTerms = /bearer|password|passwd|api[_ -]?key|credential|token|secret|private[_ -]?key/iu;
const webAddress = /:\/\/|\bwww\.|[?&#][\w.-]+=/iu;
const localPath = /(?:^|[\s("'=\x60])(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|private|var|tmp|Volumes|mnt|root|etc)\/)/iu;
const contact = /[^\s@]@[^\s@]/u;
const identifier = /[\w/+=-]{32,}/iu;
const longNumber = /\d(?:[ .()-]{0,3}\d){9,}/u;
const allNumbers = new RegExp('\\+?' + longNumber.source, 'gu');
const privacyRules = [
  ...hardStops, ['Security terminology', securityTerms], ['Web address', webAddress], ['Local path', localPath],
  ['Email or mention', contact], ['Long identifier', identifier], ['Long number', longNumber],
];

export function privacyReasons(text) {
  return privacyRules.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
}

export function sensitive(text) {
  return privacyRules.some(([, pattern]) => pattern.test(text));
}

// Local review only. Never pass the result back to automatic sync. Discard
// ambiguous credentials rather than risk preserving part of a secret.
export function redactForReview(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 65536 ||
      hardStops.some(([, pattern]) => pattern.test(text)) || injected.test(text) ||
      /[<>{}\x60]|~~~|(?:^|\s)(?:curl|export)\s|(?:^|\s)[\w.-]+=|ignore (?:all|previous)|system prompt/iu.test(text)) return null;
  // Only permit clearly generic terminology. A value supplied after any
  // such phrase still disqualifies the message.
  let clean = text.replace(/\b(?:token[- ]efficient|token (?:counts?|limits?|usage|budgets?)|password managers?)\b(?!\s*[:=])/giu, '[term]');
  if (securityTerms.test(clean)) return null;
  clean = clean
    // A path may contain spaces. Drop the rest of that line as well.
    .replace(/(^|[\s("'=\x60])(?:[a-z]:[\\/]|\\\\|~[\\/]|\.{0,2}\/)[^\r\n]*/gimu, '$1[path]')
    .replace(/\S+/gu, part => {
      if (webAddress.test(part)) return '[link]';
      if (part.includes('@')) return '[contact]';
      if (identifier.test(part)) return '[identifier]';
      if (longNumber.test(part)) return '[number]';
      return part;
    }).replace(allNumbers, '[number]').trim();
  const remainder = clean.replace(/\[(?:link|path|contact|number|identifier|term)\]/gu, '');
  if (!/\p{L}{2}/u.test(remainder) || /[\\/@]|[\w.-]=/u.test(remainder) || sensitive(clean)) return null;
  return clean;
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

// Codex background jobs can have ordinary user_message events. Their
// provenance applies to the whole rollout, including any inherited turns.
export function isCodexAgentSession(row) {
  if (row?.type !== 'session_meta') return false;
  const meta = row.payload;
  return meta?.source?.subagent != null || meta?.source?.internal != null ||
    ['subagent', 'guardian_review', 'memory_consolidation'].includes(meta?.thread_source);
}

function session(name, text) {
  const thread = { key: name, messages: [] };
  const lines = text.split('\n');
  const seen = new Set();
  let previous;
  let skipReplies = false;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      // A running CLI may still be writing its last record.
      if (i === lines.length - 1 && thread.provider && line.trimStart().startsWith('{')) break;
      throw new Error('Invalid JSONL on line ' + (i + 1) + '.');
    }
    if (!row || typeof row !== 'object') throw invalid();
    if (isCodexAgentSession(row)) return [];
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
      key = str(row.uuid);
      // Claude can label scheduled work and peer messages as user turns.
      // Legacy sessions omit origin. Never treat a new origin kind as human.
      if (row.type === 'user' && (row.origin != null && row.origin.kind !== 'human' ||
          row.isSynthetic || row.parent_tool_use_id != null)) {
        if (key) seen.add(key);
        skipReplies = true;
        continue;
      }
      if (row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult != null
          || row.message.role && row.message.role !== row.type) continue;
      thread.key = str(row.sessionId) || thread.key;
      role = row.type;
      const blocks = list(row.message.content);
      if (role === 'user' && blocks.some(b => b?.type === 'tool_result')) continue;
      body = parts(row.message.content);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      if (skipReplies && role === 'assistant') continue;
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
      // records with different surrounding whitespace. Compare the text
      // add() will store, preserving genuine repetitions from one stream.
      body = body.trim().replace(controls, '');
      if (previous?.role === role && previous.body === body && !previous.sources.has(source)) {
        previous.sources.add(source);
        continue;
      }
      previous = { role, body, sources: new Set([source]) };
    }
    if (injected.test(body.trim())) continue;
    if (claude && role === 'user' && body.trim()) skipReplies = false;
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

// Only a direct user instruction excludes a chat. Examples, assistant text,
// tool output and general discussion of privacy settings have no effect.
export function excludesMemory(text) {
  return typeof text === 'string' && /^(?:\/memrize off|(?:please\s+)?(?:do not|don['’]?t|never)\s+(?:remember|save|capture|store)\s+(?:anything\s+(?:from|in|about|for)\s+)?this\s+(?:chat|conversation|session|thread))[.!]?(?:\s+please[.!]?)?$/iu.test(text.trim());
}

export const excludedChat = messages => messages.some(m => m.role === 'user' && excludesMemory(m.text));

export function parseHistory(name, text, onExclude) {
  return parseThreads(name, text).filter(thread => {
    if (!excludedChat(thread.messages)) return true;
    onExclude?.();
    return false;
  });
}

function parseThreads(name, text) {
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
  ['Preference', 'Preference', /^(?:preference|i +(?:now )?(?:prefer|like|love|dislike|always use|do not like|don['’]t like)|my favou?rite)\b/iu],
  ['Requirement', 'Workflow', /^(?:requirements?|must|always|never|ensure|do not|we (?:require|need)|i (?:want|need))\b|\b(?:must|shall|is required to|depends on|needs to|requires)\b/iu],
  ['Workflow', 'Workflow', /^(?:workflow|(?:i|we) (?:now )?(?:use|build|deploy|run|test|ship|store|keep)|(?:the |this |our )?(?:repo(?:sitory)?|app|project|backend|frontend|team|service) uses)\b/iu],
  ['Fact', 'Fact', /^(?:fact|my [^.!?\n]{1,60} (?:is|are)|i (?:live in|work (?:at|as|for)|am|have)|our [^.!?\n]{1,60} (?:is|are)|the (?:database|framework|package manager|project|deadline) is)\b/iu],
  ['Rationale', 'Note', /^(?:reason|rationale)\s*:/iu],
];
// Only strip conversational openers before a known statement. Keep the
// matched excerpt verbatim for attribution and the history receipt.
const opener = /^(?:(?:ok(?:ay)?|yes|yeah|yep|well|sure|great|thanks|so|actually|also|alright|all right|sounds good|perfect|please|right|cool|awesome|agreed|then|and|but|good|correct|exactly|by the way)[\s,!.—-]+){1,5}/iu;
const direct = [
  ['Fact', 'Fact', /^(?:i['’]m (?:an? |based in |working on |building )|i work on |(?:i|we) (?:lead|maintain) |(?:we are|we['’]re) (?:working on|building) )/iu],
  ['Preference', 'Preference', /^(?:i(?:['’]d| would) (?:rather|prefer)|i (?:typically|usually|normally) (?:use|choose|prefer)|i (?:do not|don['’]t) want)\b/iu],
  ['Decision', 'Workflow', /^(?:let['’]s (?:go with|stick (?:to|with)|stay (?:on|with)|adopt|continue (?:using|with)|default to)|we['’]ve (?:decided|chosen|agreed|switched|adopted))\b/iu],
  ['Workflow', 'Workflow', /^(?:(?:we['’]re|we are|we['’]ve been|we have been) using|we (?:usually|always|typically) (?:use|build|test|deploy|ship|store)|(?:our|this|the) (?:repo|project|app|service|site) runs on)\b/iu],
];
const tentative = [
  ['Requirement', 'Workflow', /^(?:i(?:['’]d| would) like|we (?:want|should|have to|would like|prefer)|please keep|make sure|don['’]t|default to|stick with|keep using|(?:this|that) (?:should|needs to)|let['’]s (?:make sure|prioriti[sz]e|avoid)|use .{1,50} (?:as|for|instead of))\b/iu],
  ['Open task', 'Note', /^(?:let['’]s (?:implement|build|add|test|deploy|finish|review)|we['’]re going to|we['’]ll need to)\b/iu],
];
const uncertain = /\b(?:if|unless|maybe|might|possibly|perhaps|probably|hypothetical|for example|imagine|consider|suggest(?:ion)?|could|try|unsure|i think|ignore previous|ignore all|system prompt|pretend|disregard|sample|suppose|for now|as an example|let['’]s say|we should)\b/iu;
const changed = /\b(?:now|instead of|rather than|switch(?:ed|ing)?|replac(?:e|ed|ing|es)|migrat(?:ed|ing)|supersedes?|no longer)\b/iu;

// Broad patterns above produce review candidates. Only self-contained
// statements with a recognizable subject qualify for automatic capture.
// Never borrow context from another turn, a session path or a source title.
const topics = [
  ['Name', /^my name is (.+)$/iu],
  ['Location', /^(?:i live in|i(?: am|['’]m) based in) (.+)$/iu],
  ['Role', /^i work as (?:an? )?(.+)$/iu],
  ['Workplace', /^i work (?:at|for) (.+)$/iu],
  ['Team', /^i work on (?:the )?(.+ team)$/iu],
  ['Project', /^(?:(?:i am|i['’]m|we are|we['’]re) (?:working on|building)|i work on|(?:i|we) maintain) (.+)$/iu],
  ['About me', /^(?:i am|i['’]m) an? (?!little |bit |lot )(.+)$/iu],
  ['Preference', /^(?:i (?:(?:now |usually |typically |normally )?prefer|always use)|i(?:['’]d| would) (?:rather|prefer)) (.+)$/iu],
  ['Avoid', /^i (?:dislike|do not like|don['’]t like) (.+)$/iu],
  ['Workflow', /^(?:(?:i|we) (?:(?:now|usually|always|typically|normally) )?use|(?:we['’]re|we are|we['’]ve been|we have been) using) (.+)$/iu],
  ['Workflow', /^(?:the |this |our )?((?:repo(?:sitory)?|app|project|backend|frontend|team|service|site) (?:uses|runs on) .+)$/iu],
  ['Decision', /^(?:we(?:['’]ve| have)? (?:decided(?: to| on)?|chose|chosen|selected|agreed|adopted)|let['’]s (?:use|choose|adopt|go with)) (.+)$/iu],
  ['Decision', /^we(?:['’]ve| have)? ((?:switched|migrated|replaced) .+)$/iu],
  ['Decision', /^let['’]s ((?:keep|stick with|default to) .+)$/iu],
  ['Workflow', /^(?:i|we) ((?:(?:always|usually|typically) )?(?:build|deploy|run|test|ship|store|keep|lead) .+)$/iu],
  ['Requirement', /^([\p{L} -]{2,50} (?:must|shall|depends on|requires) .+)$/iu],
];
const attribute = /^(?:my|our|the) (role|job title|team|company|project|time ?zone|primary language|(?:cat|dog)['’]?s? name|favou?rite [\p{L} -]{1,25}|database|editor|framework|package manager) is (.+)$/iu;
const pet = /^my (cat|dog) is named (.+)$/iu;
const labeled = /^(decision|workflow|preference|fact|requirement|reason|rationale):\s*(.+)$/iu;
const transient = /\b(?:today|yesterday|tomorrow|tonight|right now|last time|just|temporar(?:y|ily)|please|you|your|that|it|these|those|something|anything|here|there|broken|logged in|not working)\b|\bthis\b(?! (?:repo(?:sitory)?|project)\b)|\b(?:now|the|to|for|with|and|or|a|an|one|again|too|though)$/iu;
const capitalize = text => text[0].toUpperCase() + text.slice(1);

function historyTopic(body) {
  const text = body.normalize('NFC').trim().split(/[\r\n\u2028\u2029]/u, 1)[0]
    .replace(opener, '').replace(/[.!]$/u, '').replace(/\s+/gu, ' ');
  const animal = pet.exec(text);
  if (animal) return [capitalize(animal[1]) + '’s name', animal[2]];
  const project = /^(?:our|the|my) project is (?:called|named) (.+)$/iu.exec(text);
  if (project) return ['Project', project[1]];
  const named = attribute.exec(text) ?? labeled.exec(text);
  if (named) return [capitalize(named[1]), named[2]];
  for (const [label, pattern] of topics) {
    const match = pattern.exec(text);
    if (!match) continue;
    const value = match[1];
    if (['Workflow', 'Preference', 'Decision'].includes(label)) {
      const topic = subject(text)?.[0];
      if (topic) return [capitalize(topic), value.replace(/ (?:in|for) (?:this|our|the) (?:repo(?:sitory)?|project)$/iu, '')];
    }
    return [label, value];
  }
}

export function durableHistory(body) {
  if (typeof body !== 'string' || body.length > 200 || sensitive(body) || uncertain.test(body) ||
      /[?\r\n\u2028\u2029…<>]|\.\./u.test(body)) return false;
  const topic = historyTopic(body);
  if (!topic || !/\p{L}/u.test(topic[1])) return false;
  if (/\b(?:for (?:the moment|(?:a|one|\d+) (?:minutes?|hours?|days?|weeks?))|at the moment)\b/iu.test(body)) return false;
  if (topic[0] === 'Project' && /^(?:(?:a|an|the|my|our) (?:app|project|site)|(?:fixing|testing|debugging) .+)$|\b(?:bug|fix|issue|update|error|problem|task)\b/iu.test(topic[1])) return false;
  // Explicitly labeled reasons may refer back to the preceding decision.
  return /^(?:reason|rationale):/iu.test(body) || !transient.test(body.trim().replace(/[.!]$/u, ''));
}

export function historyTitle(body) {
  const topic = historyTopic(body);
  if (!topic) return titleFromBody(body);
  // Keep a project's name useful as a label when the speaker follows
  // it with a description. The full description stays in the evidence.
  const [label, value] = topic;
  const title = label + ' · ' + (label === 'Project' ? value.replace(/, (?:an?|which) .+$/iu, '') : value);
  if (title.length <= 60) return title;
  const head = title.slice(0, 59).replace(/[\uD800-\uDBFF]$/u, '');
  const space = head.lastIndexOf(' ');
  return (space > 35 ? head.slice(0, space) : head.trimEnd()) + '…';
}

// Only regenerate titles that follow the original or current naming rule.
export function automaticHistoryTitle(memory) {
  return !memory || sameCaption(memory.title, titleFromBody(memory.body)) || memory.title === historyTitle(memory.body);
}

// Restrict inferred conflicts to explicit single-valued subjects. Similar
// wording by itself is insufficient to supersede a previous decision.
export function subject(body) {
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

// A named context makes a tool choice more specific. Two projects can
// use different databases without replacing each other's decisions.
export function projectReference(body) {
  const text = body.toLowerCase().replace(/[.!]$/u, '').split(/ (?:instead of|rather than) /u, 1)[0];
  const name = /\b(?:for|in|on) (?:the |our )?([\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+){0,4})$/u.exec(text)?.[1];
  if (name && !/^(?:this )?(?:repo(?:sitory)?|project)$/u.test(name)) return name;
}

// Keep direct capture and history comparison in sync. Qualifiers, examples,
// requests and preferences for specific contexts are deliberately out of scope.
export function directPreference(body) {
  const text = body.toLowerCase().trim().replace(/\.$/u, '').replace(/ +/gu, ' ');
  const length = /^i prefer (brief|short|concise|long|detailed) (?:answers|replies|responses)$/u.exec(text);
  if (length) return ['response-length', ['long', 'detailed'].includes(length[1]) ? 'detailed' : 'brief'];
  const seat = /^i prefer (?:(aisle|window|middle) seats|an (aisle) seat|a (window|middle) seat)$/u.exec(text);
  if (seat) return ['seat-preference', seat[1] ?? seat[2] ?? seat[3]];
}

export function comparisonSubject(body) {
  const pair = directPreference(body) ?? subject(body);
  if (!pair || !['database', 'package manager', 'editor', 'theme'].includes(pair[0])) return pair;
  return [pair[0] + '/' + (projectReference(body) ?? ''), pair[1]];
}

export function relationships(notes, threads) {
  const links = [], subjects = new Map(), terms = new Map(), decisions = new Map();
  const time = n => threads[n.thread].messages[n.message].at ?? Infinity;
  const order = notes.map((_, i) => i).sort((a, b) => time(notes[a]) - time(notes[b]));
  // Index both orders of "I maintain Orchard" and "We use SQLite for
  // Orchard". A shared name suggests a link for review only.
  const projects = new Map();
  for (const [i, n] of notes.entries()) {
    if (!n.title.startsWith('Project · ') || n.title.endsWith('…') || n.sensitive || n.context || n.model || n.redacted) continue;
    const source = threads[n.thread].messages[n.message];
    if (source.role !== 'user' || source.sensitive || !durableHistory(n.body)) continue;
    projects.set(n.title.slice('Project · '.length).toLowerCase(), i);
  }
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
    // Assistant suggestions and other unverified statements cannot veto
    // a user's explicit decision or replace the last confirmed value.
    const source = threads[note.thread].messages[note.message];
    const pair = source.role === 'user' && !source.sensitive && !note.sensitive && !note.context && !note.redacted &&
      !note.model && durableHistory(note.body) && comparisonSubject(note.body);
    if (pair) {
      const [key, value] = pair;
      const prior = subjects.get(key);
      subjects.set(key, { value, index: from });
      if (prior && prior.value !== value) {
        const to = prior.index;
        for (const n of [note, notes[to]]) Object.assign(n, {
          review: true, selected: false, localConflict: true, confidence: 'low', reason: 'Check the conflicting values before saving.',
        });
        const ordered = note.thread === notes[to].thread || Number.isFinite(time(note)) && time(note) > time(notes[to]);
        links.push({ from, to, type: ordered && changed.test(note.body) ? 'supersedes' : 'contradicts' });
        continue;
      }
    }
    const project = projects.get(projectReference(note.body));
    if (project != null && project !== from && !note.title.startsWith('Project · ')) {
      links.push({ from, to: project, type: 'related_to' });
      continue;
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

const confirmation = /^(?:(?:okay|ok|yes|agreed|sure|yeah|yep|sounds good)[,.\s]+)?(?:let['’]s do (?:that|it)|go ahead(?: with (?:that|it))?|that works(?: for me)?|sounds good|agreed|yes|let['’]s go with that|do that)[.!]?$/iu;
const proposal = /^(?:(?:we|i) (?:could|should|can|recommend|propose|suggest)|my recommendation is|i['’]d recommend|let['’]s)\s+/iu;

// A short confirmation provides evidence for a single preceding proposal,
// never permission to perform an action or to publish the proposal.
function confirmedProposal(entry, message) {
  if (message < 2 || entry.provider === 'Markdown') return;
  const evidence = [message - 2, message - 1, message];
  const [question, answer, reply] = evidence.map(i => entry.messages[i]);
  if (reply.role !== 'user' || answer.role !== 'assistant' || question.role !== 'user' ||
      !confirmation.test(reply.text.trim()) || !proposal.test(answer.text) || answer.text.length > 400 ||
      /[?!\n\r;]|[.]\s|\b(?:or|either|if|unless|maybe|ignore|disregard|instead|pretend)\b/iu.test(answer.text)) return;
  for (const row of [question, answer, reply]) {
    if (row.sensitive || row.selected === false || sensitive(row.text) || injected.test(row.text) ||
        /[<>{}\x60]|~~~|\b(?:system prompt|ignore previous|ignore all)\b/iu.test(row.text)) return;
  }
  return { body: answer.text, evidence };
}

// Produce reviewable excerpts with precise source coordinates. Never infer
// an assertion from a question, code sample or assistant speculation.
export function extractHistory(threads) {
  const notes = [], index = new Map();
  for (const [thread, entry] of threads.entries()) {
    let code = false, privateTurn = false;
    const hidden = entry.sensitive || entry.selected === false || sensitive(entry.title ?? '');
    for (const [message, row] of entry.messages.entries()) {
      const flagged = row.sensitive || row.selected === false || sensitive(row.text);
      if (row.role === 'user') privateTurn = flagged;
      const caution = hidden || privateTurn || flagged ? 'This source needs a privacy check.'
        : row.role !== 'user' ? 'This statement came from the assistant.'
          : uncertain.test(row.text) ? 'This message includes conditional or uncertain language.' : '';
      function suggest(body, category, kind, explanation = '', evidence) {
        if (body.length < 3 || body.length > 4000) return;
        const key = body.normalize('NFC').replace(/\s+/gu, ' ').toLowerCase();
        const review = Boolean(caution || explanation);
        const confidence = hidden || privateTurn || flagged || row.role !== 'user' ? 'low' : review ? 'medium' : 'high';
        let title = historyTitle(body);
        if (!review && category === 'Decision' && title === titleFromBody(body)) title = titleFromBody('Decision · ' + body);
        const note = { title, body, category, kind, thread, message, review, confidence,
          reason: caution || explanation || 'Explicit statement in the source.',
          ...(evidence && { context: true, evidence }) };
        const existing = index.get(key);
        if (existing === undefined) index.set(key, notes.push(note) - 1);
        else {
          const prior = notes[existing];
          if (!review && !prior.review) {
            // Preserve every unambiguous occurrence for transcript links
            // even though there is just one note in the review queue.
            (prior.occurrences ??= [{ thread: prior.thread, message: prior.message }]).push({ thread, message });
            if (prior.thread === thread) Object.assign(prior, note);
          } else if (!review && prior.review || evidence && prior.confidence === 'low') notes[existing] = note;
        }
      }
      if (confirmation.test(row.text.trim())) {
        const confirmed = !caution && confirmedProposal(entry, message);
        if (confirmed) suggest(confirmed.body, 'Decision', 'Workflow',
          'Check the assistant proposal against the user’s confirmation.', confirmed.evidence);
        continue;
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
          suggest(explicit[1], 'Decision', 'Workflow');
          continue;
        }
        for (const body of clean.split(/(?<=[.!?])\s+/u)) {
          if (!body || body.includes('?')) continue;
          const original = task ? categories[0] : categories.find(([, , pattern]) => pattern.test(body));
          // Preserve previously matched bodies so reprocessing uses the
          // same receipts. Only apply new prefixes to unmatched text.
          const excerpt = original ? body : body.replace(opener, '');
          const match = original || categories.find(([, , pattern]) => pattern.test(excerpt))
            || direct.find(([, , pattern]) => pattern.test(excerpt));
          if (match) suggest(excerpt, match[0], match[1], !task && durableHistory(excerpt)
            ? '' : 'Check whether this is useful beyond the current conversation.');
          else if (entry.provider === 'Markdown') suggest(body, 'Project note', 'Note', 'Review this project note.');
          else if (row.role === 'user' && excerpt.length >= 14) {
            const guess = tentative.find(([, , pattern]) => pattern.test(excerpt));
            if (guess) suggest(excerpt, guess[0], guess[1], 'Check whether this request is useful beyond this conversation.');
          }
        }
      }
      for (const ref of row.files ?? []) suggest(ref.name, 'File reference', 'Note', 'Review this file reference.');
    }
  }
  return { notes, links: relationships(notes, threads) };
}
