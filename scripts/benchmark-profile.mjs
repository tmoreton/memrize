// Each explicit model makes two billable Bedrock requests on synthetic data.
// Score only the grounded model output, before the overview's local fallback.
import { organizeWithBedrock } from '../src/profile-model.js';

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

async function measure(modelId) {
  const score = { modelId, correctLinks: 0, expectedLinks: 0, wrongLinks: 0, groupedItems: 0, relevantItems: 0,
    noiseIncluded: 0, noiseItems: 0, failedProfiles: 0, latencyMs: [] };
  for (const { bodies, noise, links } of fixtures) {
    score.expectedLinks += links.length;
    score.relevantItems += bodies.length - noise.length;
    score.noiseItems += noise.length;
    const entries = bodies.map(body => ({ body, title: 'Imported note',
      kind: body.includes('prefer') ? 'Preference' : body.includes('use ') || body.includes('chose') ? 'Workflow' : 'Fact' }));
    const start = performance.now();
    let result;
    try {
      result = await organizeWithBedrock(entries, { modelId });
    } catch {
      score.failedProfiles++;
      continue;
    } finally {
      score.latencyMs.push(Math.round(performance.now() - start));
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
if (!models.length || models.some(id => !/^[a-z0-9][a-z0-9._-]{1,125}(?::\d+)?$/u.test(id))) {
  console.error('Usage: node scripts/benchmark-profile.mjs [--] MODEL_ID [MODEL_ID ...]');
  console.error('Each model makes two billable requests in the configured AWS Region.');
  process.exitCode = 2;
} else {
  for (const modelId of new Set(models)) {
    const score = await measure(modelId);
    console.log(JSON.stringify(score));
    if (score.failedProfiles) process.exitCode = 1;
  }
}
