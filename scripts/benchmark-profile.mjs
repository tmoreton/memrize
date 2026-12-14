// Each explicit model makes two billable requests, or one with --challenge.
// Score only the grounded model output, before the overview's local fallback.
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { organizeWithBedrock } from '../src/profile-model.js';

// This US inference profile is for synthetic tests only. Ergo rejects
// temperature, shares the token budget with reasoning and returns a
// separate reasoning block. Keep the ordinary answer validation intact.
function benchmarkClient(modelId) {
  if (modelId !== 'us.amazon.ergo-1.0') return;
  const runtime = new BedrockRuntimeClient({ maxAttempts: 2 });
  return { async send(command, options) {
    command.input.inferenceConfig = { maxTokens: 8192 };
    const response = await runtime.send(command, options);
    const message = response.output?.message;
    if (Array.isArray(message?.content)) {
      message.content = message.content.filter(block => !(block.reasoningContent && Object.keys(block).length === 1));
    }
    return response;
  } };
}

const fixtures = [
  {
    bodies: ['I maintain Orchard.', 'We use SQLite for Orchard.', 'I work on Orchard.', 'My name is Avery.',
      'I prefer dark mode.', 'I am building Atlas.', 'We use PostgreSQL for Atlas.', 'Please change the background today.'],
    noise: [7],
    // Both Orchard statements identify the same target. Count its link once.
    links: [[1, [0, 2]], [6, [5]]],
  },
  {
    bodies: ['I am working on Redwood.', 'My role is lead designer.', 'I use Figma for Redwood.', 'What about tomorrow?',
      'I prefer concise responses.', 'I work on Marigold.', 'We use Figma for Marigold.', 'I live in Denver.',
      'We chose SQLite for Marigold.', 'Next step please.'],
    noise: [3, 9],
    links: [[2, [0]], [6, [5]], [8, [5]]],
  },
];

// No project names from the prompt example. Check that the shorter name
// and a tool used on multiple projects don't merge two distinct projects.
const challenge = {
  bodies: ['My name is Jordan.', 'I am building Cedar.', 'We use SQLite for Cedar.', 'I work on Cedar Studio.',
    'We use SQLite for Cedar Studio.', 'I maintain Windward.', 'We use Figma for Windward.',
    'We chose PostgreSQL for Windward.', 'We use Figma for Cedar.', 'I work on Cedar.',
    'My role is product designer.', 'I prefer concise answers.', 'I live in Lisbon.',
    'We need to just test it.', 'Can you connect the database?', 'Maybe we could use Redis for Cedar.',
    'Next steps one by one.', 'I want to hold the button.'],
  noise: [13, 14, 15, 16, 17],
  links: [[2, [1, 9]], [4, [3]], [6, [5]], [7, [5]], [8, [1, 9]]],
};

async function measure(modelId, samples) {
  const client = benchmarkClient(modelId);
  const score = { modelId, correctLinks: 0, expectedLinks: 0, wrongLinks: 0, groupedItems: 0, relevantItems: 0,
    noiseIncluded: 0, noiseItems: 0, groups: 0, sentenceLabels: 0, failedProfiles: 0, latencyMs: [] };
  for (const { bodies, noise, links } of samples) {
    score.expectedLinks += links.length;
    score.relevantItems += bodies.length - noise.length;
    score.noiseItems += noise.length;
    const entries = bodies.map(body => ({ body, title: 'Imported note',
      kind: body.includes('prefer') ? 'Preference' : body.includes('use ') || body.includes('chose') ? 'Workflow' : 'Fact' }));
    const start = performance.now();
    let result;
    try {
      result = await organizeWithBedrock(entries, { modelId, client });
    } catch {
      score.failedProfiles++;
      continue;
    } finally {
      score.latencyMs.push(Math.round(performance.now() - start));
    }
    // A correct link can still be hard to read if the label repeats
    // the complete source sentence, even without its punctuation.
    const plain = s => s.trim().toLowerCase().replace(/[.!?]$/u, '');
    for (const group of result.groups) {
      score.groups++;
      const value = plain(group.title.split(' · ').at(-1));
      if (group.members.some(i => value === plain(bodies[i]))) score.sentenceLabels++;
    }
    for (const id of new Set(result.groups.flatMap(g => g.members))) {
      if (noise.includes(id)) score.noiseIncluded++;
      else score.groupedItems++;
    }
    const found = new Set();
    for (const { from, to, type } of result.edges) {
      const match = links.findIndex(([source, targets]) => type === 'part_of' && from === source && targets.includes(to));
      if (match < 0 || found.has(match)) score.wrongLinks++;
      else found.add(match);
    }
    score.correctLinks += found.size;
  }
  return score;
}

const models = process.argv.slice(2);
if (models[0] === '--') models.shift();
const samples = models[0] === '--challenge' ? [challenge] : fixtures;
if (samples !== fixtures) models.shift();
if (!models.length || models.some(id => !/^[a-z0-9][a-z0-9._-]{1,125}(?::\d+)?$/u.test(id))) {
  console.error('Usage: node scripts/benchmark-profile.mjs [--challenge] MODEL_ID [MODEL_ID ...]');
  console.error('Tests are billable. The Ergo US profile can route across US Regions.');
  process.exitCode = 2;
} else {
  for (const modelId of new Set(models)) {
    const score = await measure(modelId, samples);
    console.log(JSON.stringify(score));
    if (score.failedProfiles) process.exitCode = 1;
  }
}
