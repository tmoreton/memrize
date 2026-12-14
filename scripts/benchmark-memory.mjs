// Exercise the public MCP tools against a new local workspace. No model or cloud calls.
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getEncoding } from 'js-tiktoken';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { StashNotes } from '../src/stash-notes.js';
import { Store } from '../src/store.js';

// Each question has a different answer in each profile. The optional final pair
// replaces both decisions only after measuring the original corpus.
const decisions = [
  ['Launch rehearsal', 'What is the launch rehearsal callsign?',
    ['The rehearsal callsign is Copper Finch.', 'The rehearsal callsign is Ivory Harbor.'],
    ['The rehearsal callsign is Coral Bay.', 'The rehearsal callsign is Silver Pine.']],
  ['Release window', 'When is the release window?',
    ['Release on Tuesday at noon UTC.', 'Release on Wednesday at noon UTC.'],
    ['Release on Friday at noon UTC.', 'Release on Monday at noon UTC.']],
  ['Pilot database', 'Which database does the pilot use?',
    ['Run the pilot on SQLite.', 'Run the pilot on MariaDB.'],
    ['Run the pilot on Postgres.', 'Run the pilot on MySQL.']],
  ['Package manager', 'How do I install dependencies?',
    ['Use npm for all packages.', 'Use yarn for all packages.'],
    ['Use pnpm for all packages.', 'Use bun for all packages.']],
  ['Deployment approval', 'Who signs off on production deployments?',
    ['Production requires the release lead.', 'Production requires the QA lead.']],
  ['Invoice approvals', 'Who approves invoices?',
    ['Send invoices to Finance.', 'Send invoices to Operations.']],
  ['Design repository', 'Where is the design repo?',
    ['Design files live on GitHub.', 'Design files live on GitLab.']],
  ['Editor preference', 'Which editor theme should I use?',
    ['Set the editor to dark mode.', 'Set the editor to light mode.']],
  ['Welcome guide audience', 'Who reads the welcome guide?',
    ['The audience is first-time visitors.', 'The audience is museum staff.']],
  ['Welcome guide voice', 'What tone should the welcome guide use?',
    ['Use a calm, practical tone.', 'Use an upbeat, informal tone.']],
  ['Catalog layout', 'How many columns are in the catalog layout?',
    ['Use twelve columns on desktop.', 'Use eight columns on desktop.']],
  ['Support coverage', 'When is support available?',
    ['Support is available every weekday.', 'Support is available on weekends.']],
  ['Test runner', 'How do we run unit tests?',
    ['Run unit tests with Vitest.', 'Run unit tests with Jest.']],
  ['Asset delivery', 'Where do we host static assets?',
    ['Host static assets on CloudFront.', 'Host static assets on Fastly.']],
  ['Customer onboarding', 'Who helps new customers get started?',
    ['The onboarding lead is Arun.', 'The onboarding lead is Jules.']],
  ['Backup retention', 'How long do we keep snapshots?',
    ['Retain daily database backups for 30 days.', 'Retain daily database backups for 60 days.']],
];

const distractors = [
  ['Release checklist', 'Review database changes before a release.'],
  ['Website voice', 'Use a conversational tone on the website.'],
  ['Catalog images', 'Resize catalog images before delivery.'],
  ['Design approval', 'The art director signs off on illustrations.'],
];
const rounds = 10;
const limit = 5;
const encoding = 'cl100k_base';

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { samples: sorted.length, p50: percentile(0.5), p95: percentile(0.95) };
}

async function connect(store, profile, permission, endpoint, clients) {
  const label = permission === 'edit' ? 'Sender' : 'Receiver';
  const bearer = 'mem_' + token();
  const now = Date.now();
  store.createGrant(profile.id, { label, permission, autoSave: false }, digest(bearer), now, now + 600_000);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
  }));
  return client;
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError || !result.structuredContent) throw new Error('MCP tool failed: ' + name);
  return result.structuredContent;
}

async function seed(store, endpoint, clients) {
  const now = Date.now();
  const invite = digest(token());
  store.initialInvite('benchmark@example.test', invite, now, now + 60_000);
  const owner = store.acceptInvite(invite, 'unused', digest(token()), now, now + 60_000);
  const groups = [];
  for (const [index, profile] of store.profiles(owner.id).entries()) {
    const sender = await connect(store, profile, 'edit', endpoint, clients);
    const receiver = await connect(store, profile, 'read', endpoint, clients);
    const saved = new Map();
    async function save(title, body) {
      // Ranking breaks ties by recency and then by random ID. Keep timestamps distinct.
      await delay(2);
      const input = { title, body, kind: 'Fact', deduplicate: true };
      const { memory } = await call(sender, 'remember', input);
      if (memory.body !== body || memory.title !== title) throw new Error('Unexpected saved decision.');
      saved.set(memory.id, body);
      return memory.id;
    }
    const cases = [];
    for (const [title, question, answers, replacements] of decisions) {
      const id = await save(title, answers[index]);
      cases.push({ title, question, id, replacement: replacements?.[index], latencyMs: [] });
    }
    for (const pair of distractors) await save(...pair);
    groups.push({ profile, sender, receiver, saved, cases, save });
  }
  return groups;
}

async function measure(groups) {
  const samples = [];
  // One untimed pass primes each receiver. Keep tokenization outside the timed loop.
  for (let round = 0; round <= rounds; round++) {
    for (const { receiver, cases } of groups) {
      for (const item of cases) {
        const request = { name: 'search_memory', arguments: { query: item.question, limit } };
        const start = performance.now();
        const result = await receiver.callTool(request);
        const elapsed = performance.now() - start;
        if (result.isError || !result.structuredContent) throw new Error('Search failed.');
        if (round === 0) continue;
        const sample = { elapsed, text: result.content[0].text };
        item.latencyMs.push(+elapsed.toFixed(3));
        samples.push(sample);
        // Repeated measurements are not independent accuracy questions.
        if (round === 1) {
          item.search = result.structuredContent;
          item.sample = sample;
        } else if (sample.text !== item.sample.text || JSON.stringify(result.structuredContent) !== JSON.stringify(item.search)) {
          throw new Error('Search results changed between timed rounds.');
        }
      }
    }
  }
  const tokenizer = getEncoding(encoding);
  for (const sample of samples) sample.tokens = tokenizer.encode(sample.text).length;
  return samples;
}

async function evaluate(groups) {
  const cases = [];
  for (const { profile, sender, receiver, saved, cases: items } of groups) {
    const other = groups.find(group => group.profile.id !== profile.id);
    const scoped = page => page.profile.id === profile.id && page.profile.name === profile.name &&
      page.results.every(row => saved.has(row.id) && saved.get(row.id) === row.preview);
    for (const item of items) {
      const { title, question, id } = item;
      const exact = await call(receiver, 'search_memory', { query: title, limit });
      const handoff = await call(sender, 'prepare_handoff', { id });
      const { memory } = await call(receiver, 'get_memory', { id: handoff.id });
      const foreign = await other.receiver.callTool({ name: 'get_memory', arguments: { id } });
      item.report = {
        profile: profile.name, question, expected: title, expectedBody: saved.get(id),
        returned: item.search.results.map(row => row.title), resultTokens: item.sample.tokens, latencyMs: item.latencyMs,
        top1: item.search.results[0]?.id === id && item.search.results[0].preview === saved.get(id),
        handoff: handoff.id === id && handoff.profile.id === profile.id && handoff.prompt.includes(id) &&
          memory.id === id && memory.body === saved.get(id),
        isolated: scoped(item.search) && scoped(exact) && exact.results.some(row => row.id === id),
        denied: foreign.isError === true && !foreign.structuredContent && foreign.content.length === 1 &&
          foreign.content[0].text === 'Memory not found in this connection’s profile.',
      };
      cases.push(item.report);
    }
  }
  // Only change the corpus after testing both profiles against the original decisions.
  for (const { sender, receiver, saved, cases: items, save } of groups) {
    for (const { title, question, id, replacement, report } of items) {
      if (!replacement) continue;
      const next = await save(title, replacement);
      const result = await call(sender, 'supersede_memory', { previousId: id, replacementId: next });
      if (!result.ok) throw new Error('Replacement failed.');
      const current = await call(receiver, 'search_memory', { query: question, limit });
      const historical = await call(receiver, 'search_memory', { query: 'Previous ' + title, limit });
      const { memory: prior } = await call(receiver, 'get_memory', { id });
      report.replacementBody = replacement;
      report.replacement = current.results[0]?.id === next && current.results[0].preview === replacement;
      report.stale = current.results.some(row => row.id === id || row.status === 'superseded' || row.preview === saved.get(id));
      report.history = historical.results.some(row => row.id === id && row.status === 'superseded') &&
        prior.id === id && prior.status === 'superseded' && prior.body === saved.get(id);
    }
  }
  return cases;
}

function report(store, groups, samples, cases) {
  function score(key) {
    const measured = cases.filter(item => key in item);
    return { count: measured.filter(item => item[key]).length, total: measured.length };
  }
  const metrics = {
    top1: score('top1'), handoffs: score('handoff'), isolated: score('isolated'), denied: score('denied'),
    replacements: score('replacement'), stale: score('stale'), history: score('history'),
    latencyMs: distribution(samples.map(sample => sample.elapsed)),
    resultTokens: distribution(samples.map(sample => sample.tokens)),
  };
  return {
    recordedAt: new Date().toISOString(),
    environment: {
      node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
      storage: store.notes ? 'SQLite + Stash' : 'SQLite', transport: 'Streamable HTTP on loopback',
    },
    corpus: {
      profiles: groups.length, decisionsPerProfile: decisions.length, distractorsPerProfile: distractors.length,
      searchLimit: limit, warmupRounds: 1, measuredRounds: rounds, encoding, tokenSource: 'search_memory content[0].text',
    },
    metrics, cases,
  };
}

async function benchmark(sqliteOnly) {
  const root = await mkdtemp(join(tmpdir(), 'memrize-benchmark-'));
  const clients = [];
  let notes, store, server;
  try {
    if (!sqliteOnly) notes = new StashNotes(join(root, 'stash'));
    store = new Store(join(root, 'memory.sqlite'), notes);
    server = createApp(store).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = new URL('http://127.0.0.1:' + server.address().port + '/mcp');
    const groups = await seed(store, endpoint, clients);
    const samples = await measure(groups);
    return report(store, groups, samples, await evaluate(groups));
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    store?.close();
    try {
      // A failed first save can leave a daemon running with no active mounts.
      if (notes) notes.run(['daemon', 'stop']);
    } finally {
      if (notes) await rm(notes.env.STASH_CONTROL_ROOT, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  }
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--sqlite')) {
  console.error('Usage: node scripts/benchmark-memory.mjs [--sqlite]');
  process.exitCode = 1;
} else {
  try {
    const report = await benchmark(args.includes('--sqlite'));
    console.log(JSON.stringify(report, null, 2));
    const { handoffs, isolated, denied, replacements, stale, history } = report.metrics;
    if (stale.count || [handoffs, isolated, denied, replacements, history].some(m => m.count !== m.total)) {
      process.exitCode = 1;
    }
  } catch (error) {
    // Never print SDK request details or local Stash paths.
    console.error('Benchmark failed (' + error.name + '). Check npm ci and loopback access. Use --sqlite without native Stash.');
    process.exitCode = 1;
  }
}
