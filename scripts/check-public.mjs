import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { agentScript } from '../src/agent-scripts.js';
const origin = new URL(process.argv[2]).origin;
const privateSignup = process.argv.includes('--private');
const dashboard = process.argv.includes('--dashboard');
const start = privateSignup ? '/app' : '/signup';
async function check(path, status, method = 'GET') {
  const response = await fetch(origin + path, { method, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, status, method + ' ' + path);
  return response;
}
const home = await (await check('/', 200)).text();
const publicPages = new Map([['/', home]]);
function headerLayout(markup) {
  const header = markup.match(/<header class="site-header">[\s\S]*?<\/header>/u)?.[0];
  assert.ok(header?.includes('href="' + start + '"') && header.includes('href="/app"'), 'Public navigation needs workspace access');
  if (privateSignup) assert.ok(!header.includes('href="/signup"'));
  return header.replace(/ aria-current="(?:page|location)"/gu, '');
}
const expectedHeader = headerLayout(home);
assert.match(home, privateSignup ? /Open workspace/u : /Create free workspace/u);
assert.match(home, /href="\/guides"/u);
assert.match(home, /href="\/integrations"/u);
assert.match(home, /href="\/agents\.md"/u);
assert.ok(home.includes('href="/guides/share-memory-claude-code-codex#start-in-your-agent"'));
assert.ok(home.includes('href="/guides/share-memory-claude-code-codex#verified-handoff"'));
assert.match(home, /<dialog id="memory-demo"/u);
assert.ok(home.includes('src="/memory-demo.js"'));
assert.match((await check('/memory-demo.js', 200)).headers.get('content-type'), /^text\/javascript\b/u);
assert.match(home, /<link rel="icon" href="\/favicon.ico"/u);
const prompt = home.match(/<textarea id="cloud-setup-prompt"[^>]*>([^<]+)<\/textarea>/u)?.[1];
assert.ok(prompt?.includes(origin + '/agents.md') && prompt.includes(origin + '/chatgpt') && prompt.includes(origin + start));
assert.ok(prompt.includes(dashboard ? 'connection options available' : 'one-hour session') && prompt.includes('Copy for chat'));
assert.ok(home.includes('href="' + origin + start + '"') && home.includes('https://github.com/tmoreton/memrize#readme'));
const icon = await check('/favicon.ico', 200);
assert.equal(icon.headers.get('content-type'), 'image/vnd.microsoft.icon');
const ico = Buffer.from(await icon.arrayBuffer());
assert.equal(ico.readUInt32LE(0), 0x00010000);
assert.ok(ico.readUInt16LE(4) > 0);
await check('/favicon.ico', 200, 'HEAD');
await check('/', 200, 'HEAD');
const index = await (await check('/guides', 200)).text();
const guides = [
  '/guides/share-memory-claude-code-codex',
  '/guides/agent-data-access',
  '/guides/review-ai-history',
  '/guides/separate-project-memories',
  '/guides/run-ai-memory-locally',
  '/guides/share-project-brief-chatgpt-claude-code-codex',
  '/guides/agents-md-claude-md-handoff-shared-memory',
  '/guides/compare-mcp-memory-servers',
  '/guides/memory-benchmark',
  '/guides/claude-code-forgets',
  '/guides/replace-outdated-decisions',
];
const integrations = ['/integrations/mcp', '/integrations/cursor-vscode', '/integrations/codex', '/integrations/claude-code', '/integrations/chatgpt'];
const integrationIndex = await (await check('/integrations', 200)).text();
const clip = await fetch(origin + '/handoff-demo.mp4', {
  headers: { Range: 'bytes=0-7' }, redirect: 'error', signal: AbortSignal.timeout(15000),
});
assert.equal(clip.status, 206);
assert.equal(clip.headers.get('content-type'), 'video/mp4');
assert.equal(Buffer.from(await clip.arrayBuffer()).toString('ascii', 4), 'ftyp');
assert.equal((await check('/handoff-poster.jpg', 200)).headers.get('content-type'), 'image/jpeg');
publicPages.set('/guides', index);
publicPages.set('/integrations', integrationIndex);
assert.equal(headerLayout(integrationIndex), expectedHeader, '/integrations');
assert.equal(headerLayout(index), expectedHeader, '/guides');
for (const path of integrations) {
  assert.ok(integrationIndex.includes('href="' + path + '"'), path);
  const page = await (await check(path, 200)).text();
  publicPages.set(path, page);
  assert.equal(headerLayout(page), expectedHeader, path);
  assert.match(page, /<h1\b[^>]*>.+?<\/h1>/u);
  assert.match(page, /href="\/agents\.md"/u);
  assert.ok(!page.includes('{{'), path);
  await check(path, 200, 'HEAD');
}
for (const path of guides) {
  assert.ok(index.includes('href="' + path + '"'), path);
  const guide = await check(path, 200);
  const html = await guide.text();
  publicPages.set(path, html);
  assert.equal(headerLayout(html), expectedHeader, path);
  assert.match(guide.headers.get('content-type'), /^text\/html\b/u);
  assert.match(html, /<h1\b[^>]*>[^?]+\?\s*<\/h1>/u);
  assert.ok(!html.includes('{{'), path);
  await check(path, 200, 'HEAD');
}
const report = publicPages.get('/guides/memory-benchmark');
async function benchmarkInputs(path, prefix) {
  assert.ok(report.includes(`href="${path}" download`), path);
  const benchmark = await check(path, 200);
  assert.match(benchmark.headers.get('content-type'), /^application\/json\b/u);
  const { metrics, cases, corpus } = await benchmark.json();
  assert.equal(cases.length, metrics.top1.total, path);
  assert.ok(report.includes(`data-metric="${prefix}top1">${metrics.top1.count} / ${metrics.top1.total}<`), path);
  return { corpus, cases: cases.map(c => [c.profile, c.question, c.expected, c.expectedBody, c.replacementBody]) };
}
assert.deepEqual(await benchmarkInputs('/memory-benchmark.json', ''),
  await benchmarkInputs('/memory-benchmark-baseline.json', 'baseline.'), 'Benchmark inputs changed between runs');
for (const path of ['/orchard-claude-code.jsonl', '/orchard-codex.jsonl']) {
  assert.ok(publicPages.get('/guides/review-ai-history').includes('href="' + path + '" download'), path);
  const sample = await check(path, 200);
  assert.match(sample.headers.get('content-type'), /^application\/x-ndjson\b/u);
  const lines = (await sample.text()).trim().split('\n');
  assert.ok(lines.some(line => line.includes('Orchard pilot database')), path);
  for (const line of lines) JSON.parse(line);
}
for (const path of ['/guides/missing', '/integrations/missing']) {
  const page = await check(path, 404);
  assert.equal(headerLayout(await page.text()), expectedHeader, path);
  assert.match(page.headers.get('x-robots-tag'), /\bnoindex\b/iu);
}
const instructions = await check('/agents.md', 200);
assert.match(instructions.headers.get('content-type'), /^text\/markdown/u);
const agentText = await instructions.text();
assert.ok(agentText.includes('prepare_handoff') && !agentText.includes('{{'));
if (dashboard) assert.ok(agentText.includes('[Agent connections](' + origin + '/app)'));
else assert.ok(agentText.includes(origin + '/connect.py') && agentText.includes('agent --session') && agentText.includes('Other MCP client'));
const directory = await check('/llms.txt', 200);
assert.match(directory.headers.get('content-type'), /^text\/plain/u);
const machineIndex = await directory.text();
for (const path of ['/agents.md', ...integrations, ...guides]) assert.ok(machineIndex.includes('(' + origin + path + ')'), path);
await check('/agents.md', 200, 'HEAD');
await check('/llms.txt', 200, 'HEAD');
const robots = await check('/robots.txt', 200);
assert.match(robots.headers.get('content-type'), /^text\/plain\b/u);
if (origin === 'https://memrize.ai') {
  const id = home.match(/data-measurement-id="(G-[A-Z0-9]{10})"/u)?.[1];
  if (process.env.MEMRIZE_GA4_ID !== undefined) assert.equal(id ?? '', process.env.MEMRIZE_GA4_ID);
  for (const [path, html] of publicPages) {
    assert.ok(html.includes('rel="canonical" href="' + origin + path + '"'), path);
    assert.ok(html.includes('property="og:url" content="' + origin + path + '"'), path);
    assert.ok(html.includes('property="og:image" content="' + origin + '/social-preview.png"'), path);
    assert.equal(html.includes('name="google-site-verification"'), path === '/', path);
    assert.equal(html.includes('name="msvalidate.01"'), path === '/', path);
    assert.equal(html.includes('src="/analytics.js"'), Boolean(id), path);
    assert.equal(html.match(/data-measurement-id="([^"]+)"/u)?.[1], id, path);
    assert.doesNotMatch(html, /src="https:\/\/www\.googletagmanager\.com/u);
  }
  console.log('Public pages checked. GA4 consent controls ' + (id ? 'enabled for ' + id : 'disabled') + '.');
  const privacy = await check('/privacy/analytics', 200);
  assert.match(privacy.headers.get('x-robots-tag'), /\bnoindex\b/iu);
  assert.doesNotMatch(await privacy.text(), /analytics\.js|googletagmanager|\{\{/u);
  const siteData = home.match(/<script type="application\/ld\+json">([^<]+)<\/script>/u);
  assert.ok(siteData, 'Expected site-name metadata on the public homepage');
  const website = JSON.parse(siteData[1]);
  assert.equal(website['@type'], 'WebSite');
  assert.equal(website.name, 'memrize.ai');
  assert.equal(website.url, origin + '/');
  assert.match(await robots.text(), /^Sitemap:\s*https:\/\/memrize\.ai\/sitemap\.xml\s*$/imu);
  const sitemap = await check('/sitemap.xml', 200);
  assert.match(sitemap.headers.get('content-type'), /\bxml\b/u);
  const locations = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/gu)].map(match => match[1]).sort();
  assert.deepEqual(locations, ['/', '/guides', ...guides, '/integrations', ...integrations].map(path => origin + path).sort());
} else {
  for (const html of publicPages.values()) assert.doesNotMatch(html, /application\/ld\+json|analytics\.js|google-site-verification|msvalidate\.01/u);
  assert.match(await robots.text(), /^Disallow:\s*\/\s*$/imu);
  await check('/sitemap.xml', 404);
}
assert.equal((await (await check('/health', 200)).json()).status, 'ok');
const setupPage = await (await check('/connect', 200)).text();
assert.equal(setupPage.includes('data-direct-setup'), !dashboard);
assert.ok(setupPage.includes('id="connect-page"'));
const installer = await (await check('/connect.py', 200)).text();
assert.ok(installer.includes('ORIGIN = ' + JSON.stringify(origin)));
assert.ok((await (await check('/skill.py', 200)).text()).includes('ORIGIN = ' + JSON.stringify(origin)));
const projectInstaller = await (await check('/project.py', 200)).text();
assert.ok(projectInstaller.includes('ORIGIN = ' + JSON.stringify(origin)) && projectInstaller.includes('UserPromptSubmit'));
assert.match(await (await check('/chatgpt', 200)).text(), /Share in this tab/u);
for (const path of ['/chatgpt.js', '/site-tools.js', '/handoff.js', '/memory-text.js', '/memory-graph.js', '/skill-bundle.js', '/app.js', '/ui.js', '/connections.js', '/history-ui.js', '/styles.css', '/history.css', '/landing.css', '/guides.css', '/guide-handoff.js', '/landing.js', '/setup.js', '/account.css', '/account.js', '/account-client.js', '/email-link.js']) await check(path, 200);
for (const path of ['/login', '/signup', '/verify-email', '/forgot-password', '/reset-password']) {
  if (privateSignup && path === '/signup') {
    await check(path, 404);
    continue;
  }
  const page = await check(path, 200);
  const html = await page.text();
  assert.match(html, /id="account-form"/u);
  if (privateSignup && path === '/login') assert.match(html, /data-signup="false"/u);
  assert.doesNotMatch(html, /analytics\.js|googletagmanager/u);
  assert.match(page.headers.get('x-robots-tag'), /\bnoindex\b/iu);
}
assert.equal((await check('/app', 303)).headers.get('location'), '/login');
for (const path of ['/api/profiles', '/api/profile-settings', '/api/agent/profile', '/mcp']) await check(path, 401);
await check('/oauth/token', 405);
const privateGrant = await fetch(origin + '/oauth/token', { method: 'POST', redirect: 'error',
  body: new URLSearchParams({ grant_type: 'client_credentials' }), signal: AbortSignal.timeout(15000) });
assert.equal(privateGrant.status, 401);
assert.equal(privateGrant.headers.get('cache-control'), 'no-store');
assert.deepEqual(await privateGrant.json(), { error: 'invalid_client' });
const metadata = await (await check('/.well-known/oauth-protected-resource/mcp', 200)).json();
assert.equal(metadata.resource, origin + '/mcp');
const source = Buffer.from(await (await check('/download/memeriz.zip', 200)).arrayBuffer());
if (process.env.MEMRIZE_EXPECTED_CREW_SHA256 !== undefined) {
  const path = '/download/memrize-kiro-crew.zip';
  assert.ok(publicPages.get('/integrations/mcp').includes(path));
  assert.ok(publicPages.get('/integrations/mcp').includes('https://memrize.ai/connect#kiro-crew'));
  const setup = await check('/crew-setup.js', 200);
  assert.match(setup.headers.get('content-type'), /^text\/javascript/u);
  assert.equal(await setup.text(), await readFile(new URL('../public/crew-setup.js', import.meta.url), 'utf8'),
    'Live Crew setup differs from the tested release');
  const crew = await check(path, 200);
  assert.equal(crew.headers.get('content-type'), 'application/zip');
  assert.equal(crew.headers.get('content-disposition'), 'attachment; filename="memrize-kiro-crew.zip"');
  const bytes = Buffer.from(await crew.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), process.env.MEMRIZE_EXPECTED_CREW_SHA256,
    'Live Kiro Crew download differs from the packaged release');
}
if (process.env.MEMRIZE_EXPECTED_SOURCE_SHA256 !== undefined) {
  const helperDigest = text => createHash('sha256').update(text).digest('hex');
  assert.equal(helperDigest(installer), helperDigest(await agentScript('connect.py', origin)),
    'Live agent installer differs from the tested release');
  assert.equal(helperDigest(projectInstaller), helperDigest(await agentScript('project.py', origin)),
    'Live project hook differs from the tested release');
  assert.equal(createHash('sha256').update(source).digest('hex'), process.env.MEMRIZE_EXPECTED_SOURCE_SHA256,
    'Live source download differs from the packaged release');
}
for (const path of ['/email-wordmark.png', '/recall-receipt.png', '/social-preview.png']) {
  const image = await check(path, 200);
  assert.equal(image.headers.get('content-type'), 'image/png', path);
  assert.equal(Buffer.from(await image.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a', path);
}
for (const path of ['/memory-network.js', '/memory-map.js', '/map-layout.js', '/files.js', '/capture-ui.js', '/organizer.js',
  '/profiles.js', '/projects.js', '/review-index.js', '/discovery.js', '/backup.js', '/sources.js',
  '/automatic-memory.js', '/profile-search.js', '/profile-transfer.js', '/skills.js']) {
  assert.match((await check(path, 200)).headers.get('content-type'), /^text\/javascript\b/u, path);
}
assert.match((await check('/analytics.js', 200)).headers.get('content-type'), /^text\/javascript\b/u);
assert.match((await check('/public-site.css', 200)).headers.get('content-type'), /^text\/css\b/u);
assert.equal(source.readUInt32LE(0), 0x04034b50);
console.log('Homepage, guides, integrations, agent instructions, search discovery, account screens, private routes, assets and ZIP passed.');
