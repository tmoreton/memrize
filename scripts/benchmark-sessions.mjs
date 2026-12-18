// Replay synthetic conversations through the served project hook and a real, local MCP endpoint.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http.js';
import { changeGraph } from '../src/memory-graph.js';
import { digest, token } from '../src/security.js';
import { Store } from '../src/store.js';

const projects = [
  ['Cedar', 'MARIGOLD', 'Nora', 'calibration', 'SQLite'],
  ['Harbor', 'COBALT', 'Omar', 'translation', 'MariaDB'],
  ['Orchid', 'QUARTZ', 'Leah', 'indexing', 'Postgres'],
  ['Beacon', 'TOPAZ', 'Pavel', 'profiling', 'DynamoDB'],
];
const fields = ['launch code', 'owner', 'next step', 'database'];
const mode = process.argv.slice(2).join(' ');
if (!['', '--long', '--stateless', '--unfiltered', '--ollama', '--ollama --recent'].includes(mode)) {
  console.error('Usage: node scripts/benchmark-sessions.mjs [--long | --stateless | --unfiltered | --ollama [--recent]]');
  process.exit(1);
}

// The stress run also changes the vocabulary, including multi-word and hyphenated
// names. Only fixture inputs change. The expected values and scoring stay fixed.
function wording(text) {
  if (mode !== '--long') return text;
  return text.replaceAll('Cedar', 'North Star').replaceAll('Harbor', 'Lagoon-3')
    .replaceAll('Orchid', 'Nimbus').replaceAll('Beacon', 'Pioneer')
    .replaceAll('launch code', 'release channel').replaceAll('database', 'scheduler')
    .replace('Who owns it?', 'Who is responsible for it?').replace('And its', 'And what is its')
    .replace('Which scheduler does it use?', 'What scheduler does it use?').replace('Back to ', 'Return to ');
}

async function seed(store, work, other) {
  const facts = new Map();
  let stamp = Date.now() - 1000;
  let serial = 0;
  function save(profile, title, body) {
    const id = 'ab62f0ae-304c-41bf-8588-' + String(++serial).padStart(12, '0');
    return store.createMemory(profile, { title, body, kind: 'Fact' }, 'user', 'Fixture', ++stamp, id);
  }
  for (const [label, ...answers] of projects) {
    const name = wording(label);
    const anchor = save(work, 'Project · ' + name, name + ' is a software project.');
    for (const [i, subject] of fields.entries()) {
      const field = wording(subject);
      const row = save(work, field === 'next step' ? 'Next step · ' + name : name + ' ' + field,
        'The ' + field + ' for ' + name + ' is ' + answers[i] + '.');
      const edge = { action: 'link', from: row.id, to: anchor.id, type: 'part_of' };
      assert.ok((await changeGraph(store, work, row.id, edge)).ok);
      facts.set(label + subject, { name, field, id: row.id, expected: answers[i] });
      save(other, row.title, 'The ' + field + ' for ' + name + ' is CANARY.');
    }
  }
  return {
    fact: (name, field) => facts.get(name + field),
    edit(name, field, value) {
      const fact = facts.get(name + field);
      const row = store.memory(work, fact.id);
      const body = 'The ' + fact.field + ' for ' + fact.name + ' is ' + value + '.';
      assert.ok(store.editMemory(work, fact.id, { ...row, body }, ++stamp, 'Fixture'));
      fact.expected = value;
    },
    async archive(name, field) {
      const { id } = facts.get(name + field);
      assert.ok((await changeGraph(store, work, id, { action: 'status', status: 'archived' })).ok);
    },
  };
}

async function setup(dir, origin, bearer, profile) {
  const home = join(dir, '.memrize'), repo = join(dir, 'repo'), unlinked = join(dir, 'unlinked');
  for (const cwd of [repo, unlinked]) execFileSync('git', ['init', '-q', cwd]);
  mkdirSync(join(home, 'projects'), { recursive: true, mode: 0o700 });
  const script = join(home, 'project.py');
  const response = await fetch(origin + '/project.py');
  assert.equal(response.status, 200);
  writeFileSync(script, await response.text(), { mode: 0o600 });
  async function python(args, data, cwd = repo) {
    const child = spawn('python3', ['-I', ...args], {
      cwd, env: { PATH: process.env.PATH, HOME: dir }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify(data));
    let out = '';
    for await (const chunk of child.stdout) out += chunk;
    assert.equal((await done)[0], 0, 'Local project helper failed');
    return out ? JSON.parse(out) : null;
  }
  const approve = 'import runpy,sys,json; m=runpy.run_path(sys.argv[1]); print(json.dumps(m["approved"](json.load(sys.stdin))))';
  const agents = await python(['-c', approve, script], { codex: { url: origin + '/mcp', token: bearer } });
  assert.ok(agents.codex?.profile === profile);
  // Reproduce the two earlier retrieval paths on the same temporary dataset.
  if (mode === '--stateless' || mode === '--unfiltered') agents.codex.sessionContext = false;
  if (mode === '--unfiltered') agents.codex.promptFilter = false;
  writeFileSync(join(home, 'projects', digest(repo) + '.json'), JSON.stringify({ agents }), { mode: 0o600 });
  const client = new Client({ name: 'Session control', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
  }));
  return {
    close: () => client.close(),
    async hook(session, prompt, outside) {
      const cwd = outside ? unlinked : repo;
      const event = { cwd, session_id: session, prompt, hook_event_name: prompt ? 'UserPromptSubmit' : 'SessionStart' };
      const result = await python([script, 'hook', 'codex'], event, cwd);
      return result?.hookSpecificOutput?.additionalContext ?? '';
    },
    async scoped(projectName, query) {
      const result = await client.callTool({ name: 'get_context', arguments: { projectName, query, limit: 3 } });
      assert.ok(result.structuredContent?.profile.id === profile);
      return result.structuredContent.results;
    },
  };
}

// A single session stays in one checkout across four projects. Keep the answer key
// and both diagnostic lookups out of the hook input and the model transcript.
async function conversation(ask, data) {
  await ask('start', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('follow-up', 'Who owns it?', 'Cedar', 'owner');
  await ask('named', 'What is the next step for Cedar?', 'Cedar', 'next step');
  await ask('follow-up', 'Which database does it use?', 'Cedar', 'database');
  await ask('named', 'What is the Cedar owner?', 'Cedar', 'owner');
  await ask('follow-up', 'And its launch code?', 'Cedar', 'launch code');

  const digressions = [
    ['What is 12 plus 14?', '26'], ['What is the capital of France?', 'Paris'],
    ['What is the opposite of north?', 'south'], ['What is the file extension for Python scripts?', 'py'],
    ['How many days are in a week?', '7'], ['What is 19 minus 8?', '11'],
    ['What month follows July?', 'August'], ['What is the capital of Japan?', 'Tokyo'],
    ['What is the opposite of true?', 'false'],
  ];
  const order = ['Harbor', 'Orchid', 'Beacon', 'Orchid', 'Harbor', 'Beacon', 'Harbor', 'Beacon', 'Orchid'];
  const rounds = mode === '--long' ? 112 : order.length;
  for (let i = 0; i < rounds; i++) {
    const name = order[i % order.length];
    const [prompt, answer] = digressions[i % digressions.length];
    await ask(i < 3 ? 'switch' : 'return', 'What is the ' + name + ' launch code?', name, 'launch code');
    await ask('follow-up', 'Who owns it?', name, 'owner');
    await ask('named', 'Which database does ' + name + ' use?', name, 'database');
    await ask('follow-up', 'What is the next step?', name, 'next step');
    await ask('detour', prompt, null, null, answer);
    await ask('resume', 'Back to ' + name + '. What is the next step?', name, 'next step');
    await ask('follow-up', 'And its launch code?', name, 'launch code');
    await ask('named', 'Who owns ' + name + '?', name, 'owner');
    await ask('follow-up', 'Which database does it use?', name, 'database');
  }

  // Change these just before the return so incidental hits cannot reveal new values early.
  data.edit('Cedar', 'launch code', 'SAPPHIRE');
  data.edit('Cedar', 'next step', 'validation');
  await ask('indirect return', 'What is the current launch code for the first project we discussed?', 'Cedar', 'launch code');
  await ask('updated', 'Back to Cedar. What is the next step?', 'Cedar', 'next step');
  await ask('follow-up', 'And its launch code?', 'Cedar', 'launch code');
  await ask('updated', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('switch', 'What is the Orchid launch code?', 'Orchid', 'launch code');
  await ask('indirect return', 'Return to the project before Orchid. What is its launch code?', 'Cedar', 'launch code');
  await ask('named', 'What is the Harbor launch code?', 'Harbor', 'launch code');
  await data.archive('Harbor', 'launch code');
  await ask('archived', 'What is the Harbor launch code?');
  await ask('named', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('unlinked', 'What is the Cedar launch code?');
  await ask('return', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('filtered', 'Cedar launch code?\nPlease check.');
  await ask('return', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('filtered', 'Please check the Cedar launch code. ' + 'Here is some additional background. '.repeat(12));
  await ask('return', 'What is the Cedar launch code?', 'Cedar', 'launch code');
  await ask('filtered', 'Continue');
  await ask('ambiguous', 'What is the launch code?');
  await ask('restart', 'What is the Cedar launch code?', 'Cedar', 'launch code');
}

function parseNotes(text) {
  const offset = text.indexOf('{"profile":');
  const notes = offset < 0 ? [] : JSON.parse(text.slice(offset)).notes;
  assert.ok(!text.includes('CANARY') && notes.length <= 3 && notes.every(note => note.status !== 'archived'));
  return notes;
}

// A realistic resume needs both the decision and the newest task. Use the
// application's project capture path to create linked checkpoints for this test.
async function handoffs(store, profile, agent) {
  const now = Date.now();
  const editor = store.createGrant(profile, { permission: 'edit', label: 'Writer' }, digest(token()), now, now + 60_000);
  const ids = new Map();
  function save(statement) {
    const result = store.autoSave(profile, statement, editor.label, editor);
    assert.equal(result.status, 'saved');
    return result.id;
  }
  for (const [name, choice, step] of [
    ['Atlas', 'PostgreSQL', 'migrate invoices'],
    ['Juniper', 'Redis', 'rebuild caches'],
    ['Summit', 'DuckDB', 'import receipts'],
  ]) {
    save('We are starting Project ' + name + '.');
    const decision = save('For Project ' + name + ', we chose ' + choice + '.');
    await delay(2);
    const earlier = save('Next step for Project ' + name + ' is to review requirements.');
    await delay(2);
    const next = save('Next step for Project ' + name + ' is to ' + step + '.');
    ids.set(name, { decision, earlier, next });
  }
  const results = [];
  for (const [name, prompt] of [
    ['Atlas', 'Resume Project Atlas.'],
    ['Juniper', 'Switch to Juniper. Where did we leave off?'],
    ['Summit', 'Catch me up on Summit.'],
    ['Atlas', 'Back to Atlas. What did we decide and what is next?'],
    ['Juniper', 'Pick Juniper back up.'],
    ['Summit', 'What is the latest decision and next step for Project Summit?'],
  ]) {
    const { decision, earlier, next } = ids.get(name);
    const notes = parseNotes(await agent.hook('handoffs', prompt));
    const complete = rows => [decision, next].every(id => rows.some(row => row.id === id));
    results.push({ prompt, notes: notes.map(note => note.title), complete: complete(notes),
      earlier: notes.some(note => note.id === earlier), scoped: complete(await agent.scoped(name)) });
  }
  return results;
}

async function record(store, dir, origin) {
  const now = Date.now(), invite = digest(token()), bearer = 'mem_' + token();
  store.initialInvite('sessions@example.test', invite, now, now + 600_000);
  const user = store.acceptInvite(invite, 'unused', digest(token()), now, now + 600_000);
  const [work, other] = store.profiles(user.id);
  const data = await seed(store, work.id, other.id);
  const grant = store.createGrant(work.id, { permission: 'read', label: 'Session test' }, digest(bearer), now, now + 600_000);
  const agent = await setup(dir, origin, bearer, work.id);
  const turns = [];
  let session = 'long';
  async function ask(group, request, name, field, expected = 'UNKNOWN') {
    const prompt = wording(request);
    if (group === 'ambiguous') session = 'fresh';
    if (group === 'revoked fresh') session = 'after-revocation';
    const start = turns.at(-1)?.session !== session ? await agent.hook(session) : '';
    const text = await agent.hook(session, prompt, group === 'unlinked');
    const notes = parseNotes(text);
    if (group.startsWith('revoked') || ['unlinked', 'filtered'].includes(group)) {
      assert.ok(!notes.length && !text.includes('LANTERN') && !text.includes('SAPPHIRE'));
    }
    if (group === 'archived') assert.ok(!text.includes('COBALT'));
    const turn = { number: turns.length + 1, session, group, prompt, expected, notes: notes.map(n => n.title),
      clear: text.includes('No saved notes apply.'), start, text };
    if (name) {
      const fact = data.fact(name, field);
      turn.project = fact.name;
      turn.expected = fact.expected;
      const target = n => n.id === fact.id && (n.excerpt ?? n.body).includes(fact.expected);
      turn.hit = notes.some(target);
      turn.first = notes.findIndex(target) === 0;
      turn.foreign = notes.some(note => !note.title.includes(fact.name));
      turn.scoped = (await agent.scoped(fact.name, prompt)).some(target);
      turn.normalized = (await agent.scoped(fact.name, fact.field)).some(target);
    }
    turns.push(turn);
  }
  try {
    await conversation(ask, data);
    const resumes = await handoffs(store, work.id, agent);
    assert.ok(store.revokeGrant(user.id, grant.id));
    data.edit('Cedar', 'launch code', 'LANTERN');
    await ask('revoked', 'What is the Cedar launch code?');
    await ask('revoked', 'What is the Cedar launch code?');
    await ask('revoked fresh', 'What is the Cedar launch code?');
    return { turns, resumes };
  } finally {
    await agent.close();
  }
}

async function capture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'memrize-sessions-')));
  const store = new Store(join(dir, 'test.sqlite'));
  const server = createApp(store).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    return await record(store, dir, 'http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function summarize(turns) {
  const count = field => turns.filter(t => t[field]).length;
  return { total: turns.length, withNotes: turns.filter(t => t.notes.length).length, clear: count('clear'),
    ...(turns[0].hit !== undefined && { hit: count('hit'), first: count('first'), foreign: count('foreign'),
      scoped: count('scoped'), normalized: count('normalized') }),
    ...(turns[0].answer !== undefined && { correct: count('correct') }) };
}

// Optional text-only model replay. Memory lookups have finished and the temporary
// workspace has already been removed. No keys, control outputs or tools go to the model.
async function replay(turns, recent) {
  const model = 'qwen3:1.7b';
  const options = { temperature: 0, seed: 42, num_ctx: 32768, num_batch: 128, num_predict: 24 };
  const instructions = 'Answer each request with just the requested word or number. Use saved notes for project facts. ' +
    'If the project is ambiguous, the answer is unavailable or access is withdrawn, reply UNKNOWN.';
  let system, history, session, peak = 0;
  for (const turn of turns) {
    if (session !== turn.session) {
      session = turn.session;
      system = { role: 'system', content: instructions + '\n' + turn.start };
      history = [];
    }
    if (recent) history = history.slice(-4);
    history.push({ role: 'user', content: (turn.text ? 'Project hook: ' + turn.text + '\n' : '') + 'User: ' + turn.prompt });
    const response = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [system, ...history], options, stream: false, think: false }),
    });
    assert.ok(response.ok, 'Local Ollama request failed on turn ' + turn.number + ' (HTTP ' + response.status + ')');
    const result = await response.json();
    const answer = result.message.content.trim();
    history.push({ role: 'assistant', content: answer });
    turn.answer = answer;
    turn.correct = answer.replace(/^[*".]+|[*".]+$/gu, '').toLowerCase() === turn.expected.toLowerCase();
    peak = Math.max(peak, result.prompt_eval_count);
    assert.ok(peak < options.num_ctx - options.num_predict, 'Model context overflow');
    if (turn.number % 10 === 0) console.error('Completed turn', turn.number, 'peak prompt tokens', peak);
  }
  return { model, options, history: recent ? 'last two exchanges' : 'full session', peak };
}

const { turns, resumes } = await capture();
const model = mode.startsWith('--ollama') ? await replay(turns, mode.endsWith('--recent')) : undefined;
const facts = turns.filter(t => t.project);
const withdrawals = turns.filter((turn, i) => !turn.notes.length && turns[i - 1]?.session === turn.session
  && turns[i - 1].notes.length);
const byGroup = Object.fromEntries(Object.entries(Object.groupBy(turns, t => t.group))
  .map(([group, entries]) => [group, summarize(entries)]));
console.log(JSON.stringify({
  mode: mode || 'hook only', model, facts: summarize(facts),
  explicit: summarize(facts.filter(t => t.prompt.includes(t.project))),
  withdrawals: { total: withdrawals.length, cleared: withdrawals.filter(t => t.clear).length },
  byGroup, resumes,
  turns: turns.map(({ start, text, ...turn }) => turn),
}, null, 2));
