import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createGatewayHandler } from '../src/gateway.js';
import { hostedAuthentication } from '../src/hosted-auth.js';

const origin = 'https://memory.example.test';
const apiDomain = 'origin.memory.example.test';
const apiId = 'workspace';
const domain = 'https://memory.auth.us-west-2.amazoncognito.com';
const session = '__Host-memory-session=fixture';
const user = { id: '4640d0e0-849d-46d1-a057-a890127313f5', email: 'member@example.test', role: 'member' };
const auth = hostedAuthentication({
  origin, domain, clientId: 'browser', userPoolId: 'us-west-2_fixture', desktopClientId: 'desktop',
});
const handler = createGatewayHandler({
  apiId, apiDomain, hosted: {
    ...auth, publicSignup: true,
    user: request => request.headers.cookie?.split('; ').includes(session) ? user : null,
    store: () => ({
      createProfile: (_userId, name) => ({ name }),
    }),
  },
});

function event(url, { method = 'GET', cookies, body, headers = {} } = {}) {
  const target = new URL(url, origin);
  return {
    version: '2.0',
    rawPath: target.pathname,
    rawQueryString: target.search.slice(1),
    headers: { host: apiDomain, 'x-forwarded-proto': 'https', ...headers },
    requestContext: { apiId, domainName: apiDomain, stage: '$default', http: { method, sourceIp: '192.0.2.1' } },
    cookies,
    body,
    isBase64Encoded: body !== undefined,
  };
}

const backgroundScript = '<script type="module" src="/memory-network.js"></script>';
function assertBackground(html, path) {
  assert.equal(html.split(backgroundScript).length - 1, 1, path);
  assert.equal(html.match(/<canvas id="memory-network" aria-hidden="true"/gu)?.length, 1, path);
  assert.match(html, /<button [^>]*class="network-motion" type="button" hidden>/u, path);
}

test('HTTP API requests preserve the workspace login gate and Cognito redirect', async () => {
  const direct = event('/health');
  direct.requestContext.domainName = 'workspace.execute-api.us-west-2.amazonaws.com';
  assert.equal((await handler(direct)).statusCode, 403);

  const unknownApi = event('/api/session', { cookies: [session] });
  unknownApi.requestContext.apiId = 'unrelated';
  assert.equal((await handler(unknownApi)).statusCode, 403);

  const profiles = await handler(event('/api/profiles'));
  assert.equal(profiles.statusCode, 401);
  assert.match(profiles.headers['www-authenticate'], /Workspace/u);
  assert.equal(profiles.headers['cache-control'], 'no-store');

  const agent = await handler(event('/api/agent/profile', { headers: { authorization: 'Bearer invalid' } }));
  assert.equal(agent.statusCode, 401);
  assert.match(agent.headers['www-authenticate'], /Bearer/u);
  const config = await handler(event('/.well-known/memory-workspace'));
  assert.equal(config.statusCode, 200);
  assert.deepEqual(JSON.parse(config.body), { domain, clientId: 'desktop' });
  const landing = await handler(event('/'));
  assert.equal(landing.statusCode, 200);
  assert.match(landing.body, /Create free workspace/u);
  assert.doesNotMatch((await handler(event('/connect'))).body, /data-direct-setup/u);
  assert.equal((await handler(event('/app'))).headers.location, '/login');
  for (const path of ['/login', '/signup', '/verify-email', '/forgot-password', '/reset-password', '/new-password']) {
    const page = await handler(event(path));
    assert.equal(page.statusCode, 200, path);
    assertBackground(page.body, path);
    assert.match(page.body, /id="account-form"/u);
    assert.match(page.headers['content-security-policy'], /connect-src 'self' https:\/\/cognito-idp.us-west-2.amazonaws.com/u);
    assert.ok(!page.body.includes('{{'));
  }
  assert.equal((await handler(event('/login', { cookies: [session] }))).headers.location, '/app');
  const login = await handler(event('/auth/managed'));
  const redirect = new URL(login.headers.location);
  assert.equal(redirect.origin, domain);
  assert.equal(redirect.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
  assert.equal(redirect.searchParams.get('code_challenge_method'), 'S256');
  assert.match(login.cookies[0], /^__Host-memory-login=.*; Secure; HttpOnly;/u);

  const callback = await handler(event('/auth/callback?code=ignored&state=incorrect', {
    cookies: [login.cookies[0].split(';')[0]],
  }));
  assert.equal(callback.headers.location, '/signed-out');
  assert.match(callback.cookies[0], /^__Host-memory-login=; .*Max-Age=0$/u);
});

test('HTTP API forwards authenticated cookies and decodes JSON bodies', async () => {
  const signedIn = await handler(event('/api/session', {
    cookies: ['unrelated=fixture', session],
    headers: { host: 'spoofed.example.test', 'x-forwarded-proto': 'http' },
  }));
  assert.equal(signedIn.statusCode, 200);
  assert.deepEqual(JSON.parse(signedIn.body), { user });

  const create = { method: 'POST', cookies: [session], body: Buffer.from('{"name":"Café"}').toString('base64'),
    headers: { origin, 'content-type': 'application/json' } };
  const profile = await handler(event('/api/profiles', create));
  assert.equal(profile.statusCode, 201);
  assert.deepEqual(JSON.parse(profile.body), { profile: { name: 'Café' } });

  const otherOrigin = await handler(event('/api/profiles', {
    ...create, headers: { ...create.headers, origin: 'https://other.example.test' },
  }));
  assert.equal(otherOrigin.statusCode, 403);
});

test('public search pages are discoverable on the official host and keep session routes separate', async () => {
  const official = 'https://memrize.ai';
  const serve = createGatewayHandler({ apiId, apiDomain: 'memrize.ai', hosted: {
    ...auth, origin: official, publicSignup: true, emailLinks: {}, remote: {}, agentSetup: {}, ga4Id: 'G-0123456789',
    user: request => request.headers.cookie?.split('; ').includes(session) ? user : null,
    store: () => ({}),
  } });
  function get(path, options) {
    const request = event(path, options);
    request.requestContext.domainName = 'memrize.ai';
    return serve(request);
  }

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
  const pages = ['/', '/guides', ...guides, '/integrations', ...integrations];
  const titles = new Set();
  const descriptions = new Set();
  const home = await get('/');
  const header = html => html.match(/<header class="site-header">[\s\S]*?<\/header>/u)?.[0];
  const homeHeader = header(home.body);
  assert.ok(homeHeader?.includes('Create free workspace') && homeHeader.includes('href="/signup"'));
  const layout = markup => markup?.replace(/ aria-current="(?:page|location)"/gu, '');
  for (const path of pages) {
    const page = await get(path + '?utm_source=example');
    assert.equal(page.statusCode, 200, path);
    assertBackground(page.body, path);
    assert.match(page.headers['content-type'], /^text\/html\b/u);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.doesNotMatch(page.headers['x-robots-tag'] ?? '', /noindex/iu);
    assert.doesNotMatch(page.body, /\{\{|<meta\b[^>]*\bnoindex\b/iu);
    assert.deepEqual([...page.body.matchAll(/<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/gu)].map(m => m[1]), [official + path]);
    const title = page.body.match(/<title>([^<]+)<\/title>/u)?.[1];
    const description = page.body.match(/<meta\b[^>]*name="description"[^>]*content="([^"]+)"/u)?.[1];
    assert.ok(title && description, path);
    assert.equal(page.body.match(/<h1\b/gu)?.length, 1, path);
    assert.equal(page.body.match(/<meta property="og:url" content="([^"]+)"/u)?.[1], official + path);
    assert.equal(page.body.match(/<meta property="og:description" content="([^"]+)"/u)?.[1], description);
    assert.ok(page.body.includes('property="og:image" content="' + official + '/social-preview.png"'), path);
    assert.match(page.body, /name="twitter:card" content="summary_large_image"/u);
    assert.equal(page.body.includes('name="google-site-verification"'), path === '/', path);
    assert.equal(page.body.includes('name="msvalidate.01"'), path === '/', path);
    assert.equal(page.body.match(/src="\/analytics.js" data-measurement-id="G-0123456789"/gu)?.length, 1, path);
    assert.match(page.body, /id="analytics-settings"/u);
    assert.match(page.body, /href="\/privacy\/analytics"/u);
    assert.match(page.body, /id="analytics-choice"[^>]+hidden/u);
    assert.doesNotMatch(page.body, /googletagmanager|google-analytics\.com|utm_source=example/u);
    const policy = page.headers['content-security-policy'];
    assert.equal(policy.match(/\bimg-src\b/gu)?.length, 1, path);
    assert.match(policy, /script-src 'self' https:\/\/www\.googletagmanager\.com;/u);
    assert.match(policy, /connect-src [^;]*https:\/\/\*\.google-analytics\.com/u);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|doubleclick/u);
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    titles.add(title);
    descriptions.add(description);
    const pageHeader = header(page.body);
    assert.equal(layout(pageHeader), layout(homeHeader), path);
    if (path !== '/') {
      const section = '/' + path.split('/')[1];
      const active = pageHeader.match(/<a\b[^>]* aria-current="(page|location)"[^>]*>/gu) ?? [];
      assert.equal(active.length, 1, path);
      assert.ok(active[0].includes('href="' + section + '"'), path);
      assert.ok(active[0].includes('aria-current="' + (section === path ? 'page' : 'location') + '"'), path);
    }
    assert.match(page.body, /href="\/public-site\.css"/u);
    if (path === '/guides' || path === '/integrations') {
      assert.match(page.body, /<ul class="directory-list"/u, path);
    } else if (path !== '/') {
      assert.match(page.body, /<article class="[^"]*\bguide-layout\b/u, path);
      assert.match(page.body, /<nav class="related-reading"/u, path);
      const article = [...page.body.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/gu)]
        .map(match => JSON.parse(match[1])).find(item => item['@type'] === 'Article');
      assert.equal(article?.mainEntityOfPage, official + path);
      assert.equal(article?.headline + ' · memrize.ai', title);
      assert.equal(article?.description, description);
    }
    assert.match(page.body, /href="\/guides"/u);
    assert.match(page.body, /<footer class="public-footer">/u);
    assert.match(page.body, /href="\/agents\.md"/u);
    if (path !== '/') {
      const crumb = [...page.body.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/gu)]
        .map(match => JSON.parse(match[1])).find(item => item['@type'] === 'BreadcrumbList');
      assert.equal(crumb?.itemListElement.at(-1).item, official + path);
    }
    if (path === '/guides') {
      for (const guide of guides) assert.ok(page.body.includes('href="' + guide + '"'), guide);
    } else if (guides.includes(path)) {
      assert.match(page.body, /<h1\b[^>]*>[^?]+\?\s*<\/h1>/u);
      assert.ok(guides.some(guide => guide !== path && page.body.includes('href="' + guide + '"')), path);
    } else if (path === '/integrations') {
      for (const route of integrations) assert.ok(page.body.includes('href="' + route + '"'), route);
      assert.ok(page.body.includes('href="/integrations/mcp#kiro-crew"'));
    } else if (path === '/integrations/mcp') {
      assert.ok(page.body.includes('id="kiro-crew"'));
      assert.ok(page.body.includes('href="' + official + '/connect#kiro-crew"'));
      assert.ok(page.body.includes('href="' + official + '/download/memrize-kiro-crew.zip" download'));
    }
    const head = await get(path, { method: 'HEAD' });
    assert.equal(head.statusCode, 200, path);
    assert.equal(head.headers['content-type'], page.headers['content-type']);
    assert.equal(head.body ?? '', '', path);
  }
  assert.equal(titles.size, pages.length);
  assert.equal(descriptions.size, pages.length);
  for (const route of pages.slice(1)) assert.ok(home.body.includes('href="' + route), route);
  const hero = home.body.match(/<section class="public-wrap hero"[\s\S]*?<\/section>/u)?.[0];
  const handoff = await get('/guides/share-memory-claude-code-codex');
  assert.match(handoff.body, /<video id="handoff-demo"[^>]+src="\/handoff-demo\.mp4"/u);
  const editors = await get('/integrations/cursor-vscode');
  const examples = [...editors.body.matchAll(/<pre [^>]*><code>([^<]+)<\/code>/gu)]
    .map(match => JSON.parse(match[1]).mcpServers.memrize);
  assert.deepEqual(examples.map(entry => entry.headers.Authorization), ['${env:MEMRIZE_CURSOR_AUTH}', '${MEMRIZE_COPILOT_AUTH}']);
  assert.ok(examples.every(entry => entry.url === official + '/mcp'));
  for (const anchor of ['start-in-your-agent', 'verified-handoff', 'demo']) {
    assert.ok(hero?.includes('href="/guides/share-memory-claude-code-codex#' + anchor + '"'));
    assert.ok(handoff.body.includes('id="' + anchor + '"'));
  }
  for (const answer of ['Copper Finch', 'Ivory Harbor']) {
    assert.ok(hero.includes(answer) && handoff.body.includes(answer));
  }
  assert.match(hero, /href="\/guides\/agent-data-access"/u);
  assert.match(hero, /href="\/guides\/run-ai-memory-locally"/u);
  assert.match(home.body, /<dialog id="memory-demo"[^>]+aria-describedby="demo-disclosure"/u);
  assert.ok(home.body.includes('src="/memory-demo.js"'));
  assert.match((await get('/memory-demo.js')).headers['content-type'], /^text\/javascript\b/u);
  const report = (await get('/guides/memory-benchmark')).body;
  async function verifyBenchmark(path, prefix) {
    assert.ok(report.includes(`href="${path}" download`), path);
    const benchmark = await get(path);
    assert.equal(benchmark.statusCode, 200, path);
    assert.match(benchmark.headers['content-type'], /^application\/json\b/u);
    assert.equal(benchmark.headers['cache-control'], 'public, max-age=300');
    assert.equal(benchmark.body, await readFile(new URL('../public' + path, import.meta.url), 'utf8'));
    const { metrics, cases, corpus } = JSON.parse(benchmark.body);
    assert.equal(cases.length, corpus.profiles * corpus.decisionsPerProfile);
    assert.deepEqual(metrics.top1, { count: cases.filter(item => item.top1).length, total: cases.length });
    for (const [key, score] of Object.entries(metrics)) {
      const metric = prefix + key;
      if (score.total) {
        assert.ok(report.includes(`data-metric="${metric}">${score.count} / ${score.total}<`), metric);
      } else {
        for (const percentile of ['p50', 'p95']) {
          const value = score[percentile] + (key === 'latencyMs' ? ' ms' : '');
          assert.ok(report.includes(`data-metric="${metric}.${percentile}">${value}<`), metric);
        }
      }
    }
    for (const miss of cases.filter(item => !item.top1)) assert.ok(report.includes(miss.question), miss.question);
    return { corpus, cases: cases.map(c => [c.profile, c.question, c.expected, c.expectedBody, c.replacementBody]) };
  }
  assert.deepEqual(await verifyBenchmark('/memory-benchmark.json', ''),
    await verifyBenchmark('/memory-benchmark-baseline.json', 'baseline.'), 'Benchmark inputs changed between runs');
  const history = await get('/guides/review-ai-history');
  for (const path of ['/orchard-claude-code.jsonl', '/orchard-codex.jsonl']) {
    assert.ok(history.body.includes('href="' + path + '" download'));
    const sample = await get(path);
    assert.equal(sample.statusCode, 200);
    assert.match(sample.headers['content-type'], /^application\/x-ndjson\b/u);
    assert.equal(sample.body, await readFile(new URL('../public' + path, import.meta.url), 'utf8'));
  }
  const social = await get('/social-preview.png');
  assert.equal(social.headers['content-type'], 'image/png');
  const preview = Buffer.from(social.body, 'base64');
  assert.equal(preview.readUInt32BE(16), 1200);
  assert.equal(preview.readUInt32BE(20), 630);
  assert.match((await get('/analytics.js')).headers['content-type'], /^text\/javascript\b/u);
  for (const asset of ['/public-site.css', '/guides.css', '/landing.js', '/memory-demo.js', '/social-preview.png']) {
    assert.equal((await get(asset)).headers['cache-control'], 'public, max-age=300');
  }

  const siteData = home.body.match(/<script type="application\/ld\+json">([^<]+)<\/script>/u);
  assert.ok(siteData, 'Site name must be visible in the homepage HTML');
  assert.deepEqual(JSON.parse(siteData[1]), { '@context': 'https://schema.org', '@type': 'WebSite', name: 'memrize.ai', url: official + '/' });
  assert.match(home.body, /<link rel="icon" href="\/favicon.ico"/u);
  const icon = await get('/favicon.ico');
  assert.equal(icon.statusCode, 200);
  assert.equal(icon.headers['content-type'], 'image/vnd.microsoft.icon');
  assert.equal(icon.isBase64Encoded, true);
  assert.deepEqual(Buffer.from(icon.body, 'base64'), await readFile(new URL('../public/favicon.ico', import.meta.url)));
  const sitemap = await get('/sitemap.xml');
  assert.equal(sitemap.statusCode, 200);
  assert.match(sitemap.headers['content-type'], /\bxml\b/u);
  const locations = [...sitemap.body.matchAll(/<loc>([^<]+)<\/loc>/gu)].map(match => match[1]).sort();
  assert.deepEqual(locations, pages.map(path => official + path).sort());
  const robots = await get('/robots.txt');
  assert.equal(robots.statusCode, 200);
  assert.match(robots.headers['content-type'], /^text\/plain\b/u);
  const defaultPolicy = robots.body.split(/(?=^User-agent:)/imu)
    .find(group => /^User-agent:\s*\*\s*$/imu.test(group));
  assert.ok(defaultPolicy);
  assert.doesNotMatch(defaultPolicy, /^Disallow:\s*\/\s*$/imu);
  assert.match(robots.body, /^Sitemap:\s*https:\/\/memrize\.ai\/sitemap\.xml\s*$/imu);
  const setup = await get('/connect');
  assert.equal(setup.statusCode, 200);
  assert.match(setup.body, /<body data-direct-setup>/u);
  assert.match(setup.body, /id="search"[\s\S]*?id="view-menu"[\s\S]*?id="list-view"[\s\S]*?id="graph"/u);
  assert.match(setup.body, /id="organizer"[^>]*>Activity<[\s\S]*?id="file-menu"[\s\S]*?id="projects"[\s\S]*?id="transfer"[\s\S]*?id="settings"/u);
  const instructions = await get('/agents.md');
  assert.equal(instructions.statusCode, 200);
  assert.match(instructions.headers['content-type'], /^text\/markdown/u);
  assert.ok(instructions.body.includes(official + '/connect.py') && instructions.body.includes('prepare_handoff'));
  assert.ok(instructions.body.includes('manage_memory') && instructions.body.includes('--repair-capture'));
  const installerDigest = createHash('sha256').update((await get('/connect.py')).body).digest('hex');
  assert.ok(instructions.body.includes('if actual != "' + installerDigest + '":'));
  const guide = await readFile(new URL('../docs/agents.md', import.meta.url), 'utf8');
  assert.ok(guide.includes('checksum of `' + official + '/connect.py` is `' + installerDigest + '`'), 'Update the public cloud checksum when the installer changes');
  assert.doesNotMatch(instructions.body, /\{\{|<!--/u);
  const directory = await get('/llms.txt');
  assert.equal(directory.statusCode, 200);
  assert.match(directory.headers['content-type'], /^text\/plain/u);
  for (const path of ['/agents.md', ...integrations, ...guides]) assert.ok(directory.body.includes('(' + official + path + ')'), path);
  for (const [path, resource] of [['/agents.md', instructions], ['/llms.txt', directory], ['/robots.txt', robots], ['/sitemap.xml', sitemap], ['/favicon.ico', icon]]) {
    const head = await get(path, { method: 'HEAD' });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers['content-type'], resource.headers['content-type']);
    assert.equal(head.body ?? '', '');
  }
  for (const path of ['/signed-out', '/connect', '/app', '/chatgpt', '/login', '/signup', '/email-link', '/verify-email', '/forgot-password', '/reset-password', '/new-password', '/privacy/analytics']) {
    const screen = await get(path, path === '/app' ? { cookies: [session] } : {});
    assert.equal(screen.statusCode, 200, path);
    assertBackground(screen.body, path);
    assert.match(screen.headers['x-robots-tag'], /\bnoindex\b/iu, path);
    assert.equal(screen.headers['cache-control'], 'no-store', path);
    assert.doesNotMatch(screen.body, /"@type":"WebSite"/u);
    assert.doesNotMatch(screen.body, /analytics\.js|analytics-choice|google-site-verification|G-0123456789/u);
    assert.doesNotMatch(screen.headers['content-security-policy'], /googletagmanager|google-analytics/u);
  }
  const privacy = await get('/privacy/analytics');
  assert.match(privacy.body, /policies\.google\.com\/technologies\/partner-sites/u);
  assert.doesNotMatch(privacy.body.replace(backgroundScript, ''), /\{\{|data-measurement-id|<script/u);
  for (const path of ['/welcome', '/guides/missing', '/integrations/missing', '/app', '/api/profiles', '/agents.md', '/llms.txt']) {
    const result = await get(path);
    if (result.headers['content-type']?.startsWith('text/html')) assertBackground(result.body, path);
    assert.doesNotMatch(result.body, /analytics\.js|analytics-choice|google-site-verification|G-0123456789/u);
    assert.doesNotMatch(result.headers['content-security-policy'], /googletagmanager|google-analytics/u);
  }
  assert.match((await get('/welcome')).body, /rel="canonical"[^>]*href="https:\/\/memrize\.ai\/"/u);
  for (const path of ['/welcome', '/signed-out']) {
    assert.equal(header((await get(path)).body), homeHeader, path);
  }
  assert.match((await get('/public-site.css')).headers['content-type'], /^text\/css\b/u);
  const cloudPrompt = home.body.match(/<textarea id="cloud-setup-prompt"[^>]*>([^<]+)<\/textarea>/u)?.[1];
  assert.ok(cloudPrompt?.includes(official + '/agents.md') && cloudPrompt.includes(official + '/signup'));
  assert.ok(cloudPrompt.includes('one-hour session') && cloudPrompt.includes('Copy for chat'));
  assert.match(hero, /href="#single-agent">Connect an agent</u);
  const starter = async path => (await get('/integrations/' + path)).body
    .match(/<p id="handoff-setup-prompt">([^<]+)<\/p>/u)?.[1];
  const prompt = await starter('codex');
  assert.equal(prompt, await starter('claude-code'));
  assert.ok(prompt.includes(official + '/agents.md') && prompt.includes('clickable link') && prompt.includes('matching code'));
  assert.doesNotMatch(prompt, /Terminal|curl|python3|--begin|--resume/u);
  assert.match(home.body, /href="https:\/\/github\.com\/tmoreton\/memrize#readme"/u);
  assert.ok(!home.body.includes('local-install') && !home.body.includes('{{cloudPrompt}}'));
  for (const method of ['GET', 'HEAD']) {
    const redirect = await get('/', { method, cookies: [session] });
    assert.equal(redirect.statusCode, 303);
    assert.equal(redirect.headers.location, '/app');
    assert.match(redirect.headers['cache-control'], /no-store/u);
    assert.equal((await get('/guides/missing', { method })).statusCode, 404);
    assert.equal((await get('/integrations/missing', { method })).statusCode, 404);
    const slash = await get('/integrations/codex/?from=agent', { method });
    assert.equal(slash.statusCode, 308);
    assert.equal(slash.headers.location, '/integrations/codex?from=agent');
  }
  assert.equal((await get('/api/profiles')).statusCode, 401);
});

test('the demo supports byte-range playback and stays within the hosted response limit', async () => {
  const path = '/handoff-demo.mp4';
  const movie = await readFile(new URL('../public' + path, import.meta.url));
  const video = await handler(event(path));
  assert.equal(video.headers['content-type'], 'video/mp4');
  assert.equal(video.isBase64Encoded, true);
  assert.ok(video.body.length < 6_000_000);
  assert.deepEqual(Buffer.from(video.body, 'base64'), movie);
  assert.equal(movie.toString('ascii', 4, 8), 'ftyp');
  const head = await handler(event(path, { method: 'HEAD' }));
  assert.equal(head.statusCode, 200);
  assert.equal(head.body ?? '', '');
  for (const [range, start, end] of [['bytes=0-1', 0, 1], ['bytes=-8', movie.length - 8, movie.length - 1],
    ['bytes=' + (movie.length - 4) + '-', movie.length - 4, movie.length - 1]]) {
    const response = await handler(event(path, { headers: { range } }));
    assert.equal(response.statusCode, 206);
    assert.equal(response.headers['content-range'], `bytes ${start}-${end}/${movie.length}`);
    assert.deepEqual(Buffer.from(response.body, 'base64'), movie.subarray(start, end + 1));
  }
  assert.equal((await handler(event(path, { headers: { range: 'bytes=' + movie.length + '-' } }))).statusCode, 416);
  const poster = await handler(event('/handoff-poster.jpg'));
  assert.equal(poster.headers['content-type'], 'image/jpeg');
  assert.equal(Buffer.from(poster.body, 'base64').readUInt16BE(0), 0xffd8);
});

test('a valid GA4 ID is required and cannot opt other hosts or private workspaces into tracking', async () => {
  for (const [host, publicSignup, ga4Id] of [
    ['memrize.ai', true, undefined], ['memrize.ai', true, ''], ['memrize.ai', true, 'G-0123456789" onload="bad'],
    ['memrize.ai', false, 'G-0123456789'], ['other.example.test', true, 'G-0123456789'],
  ]) {
    const serve = createGatewayHandler({ apiId, apiDomain: host, hosted: {
      ...auth, origin: 'https://' + host, publicSignup, ga4Id, user: () => null,
    } });
    const request = event('/?utm_source=example');
    request.requestContext.domainName = host;
    const page = await serve(request);
    assert.equal(page.statusCode, 200);
    assert.doesNotMatch(page.body, /analytics\.js|analytics-settings|analytics-choice|G-0123456789/u);
    assert.doesNotMatch(page.headers['content-security-policy'], /googletagmanager|google-analytics/u);
    assert.equal(page.body.includes('name="google-site-verification"'), host === 'memrize.ai' && publicSignup);
  }
});

test('self-hosted workspaces can read guides without advertising their installation to crawlers', async () => {
  const guide = await handler(event('/guides'));
  assert.equal(guide.statusCode, 200);
  assert.match(guide.headers['x-robots-tag'], /\bnoindex\b/iu);
  const robots = await handler(event('/robots.txt'));
  assert.equal(robots.statusCode, 200);
  assert.match(robots.body, /^Disallow:\s*\/\s*$/imu);
  assert.equal((await handler(event('/sitemap.xml'))).statusCode, 404);
  assert.doesNotMatch((await handler(event('/'))).body, /application\/ld\+json/u);
  const privateHandler = createGatewayHandler({ apiId, apiDomain, hosted: { ...auth, publicSignup: false, user: () => null } });
  const privateHome = (await privateHandler(event('/'))).body;
  assert.ok(privateHome.includes(origin + '/agents.md') && privateHome.includes('href="' + origin + '/app"'));
  assert.ok(!privateHome.includes('one-hour session') && !privateHome.includes('https://memrize.ai/signup'));
  const instructions = await handler(event('/agents.md'));
  assert.match(instructions.headers['x-robots-tag'], /noindex/iu);
  assert.ok(instructions.body.includes(origin + '/app') && !instructions.body.includes('/connect.py'));
  const directory = await handler(event('/llms.txt'));
  assert.match(directory.headers['x-robots-tag'], /noindex/iu);
  assert.ok(directory.body.includes('(' + origin + '/guides/run-ai-memory-locally)'));
});

test('handoff commands use the serving workspace and only offer supported setup paths', async () => {
  const path = '/guides/share-memory-claude-code-codex';
  const requestGuide = features => createGatewayHandler({ apiId, apiDomain,
    hosted: { ...auth, ...features } })(event(path));
  const direct = await requestGuide({ remote: {}, agentSetup: {} });
  assert.equal(direct.statusCode, 200);
  assert.ok(direct.body.includes(origin + path + '#start-in-your-agent'));
  assert.equal(direct.body.split(origin + '/connect.py').length - 1, 2);
  assert.match(direct.body, /claude --profile 'Handoff trial' --access write --begin/u);
  assert.match(direct.body, /codex --profile 'Handoff trial' --access read --begin/u);
  assert.ok(direct.body.includes('href="https://memrize.ai' + path + '"'));
  assert.doesNotMatch(direct.body, /https:\/\/memrize\.ai\/connect\.py|\{\{|sign-in email/u);
  const dashboard = await requestGuide({ remote: {} });
  assert.match(dashboard.body, /starts connections in the dashboard/u);
  const manual = await requestGuide({});
  assert.match(manual.body, /Copy for chat/u);
  for (const page of [dashboard, manual]) assert.doesNotMatch(page.body, /connect\.py|id="handoff-setup-prompt"|\{\{/u);
});

test('browser session handoff requires same-origin JSON and a valid ID token', async () => {
  const post = { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ idToken: 'invalid' })).toString('base64') };
  assert.equal((await handler(event('/api/auth/session', post))).statusCode, 401);
  assert.equal((await handler(event('/api/auth/session', { ...post, headers: { 'content-type': 'application/json' } }))).statusCode, 403);
  assert.equal((await handler(event('/api/auth/session', { ...post, headers: { origin, 'content-type': 'text/plain' } }))).statusCode, 415);
});

test('regional sign-in limits use the verified CloudFront viewer, with a safe direct-origin fallback', async () => {
  const regional = 'https://memory.test';
  const token = 'a'.repeat(64);
  const ips = [];
  const emailLinks = { start: async (_address, ip) => { ips.push(ip); } };
  const serve = createGatewayHandler({ apiDomain, apiId, hosted: { ...auth, emailLinks },
    publicWorkspace: { ...auth, origin: regional, emailLinks }, regionalEdgeToken: token });
  async function signIn(address, key, direct = false) {
    const request = event('/api/auth/email/start', { method: 'POST', headers: {
      origin: direct ? origin : regional, 'content-type': 'application/json',
      'x-memory-source-ip': '198.51.100.9', 'x-forwarded-for': '198.51.100.9',
      'x-memrize-edge': key, 'cloudfront-viewer-address': address,
    }, body: Buffer.from('{"email":"user@example.test"}').toString('base64') });
    if (!direct) request.requestContext.domainName = 'memory.test';
    assert.equal((await serve(request)).statusCode, 202);
    return ips.at(-1);
  }
  assert.equal(await signIn('198.51.100.2:52001', token), '198.51.100.2');
  assert.equal(await signIn('198.51.100.2:52002', token), '198.51.100.2');
  assert.equal(await signIn('[2001:db8::7]:54321', token), '2001:db8::7');
  assert.equal(await signIn('2001:db8::7:443', token), '2001:db8::7');
  assert.equal(await signIn('198.51.100.2:443', token, true), '192.0.2.1');
  for (const key of [undefined, 'fake', 'b'.repeat(64)]) {
    assert.equal(await signIn('198.51.100.2:443', key), '192.0.2.1');
  }
  for (const invalid of [undefined, 'bad:443', '192.0.2.2', '192.0.2.2:65536', '192.0.2.2:1,192.0.2.3:2']) {
    assert.equal(await signIn(invalid, token), '192.0.2.1');
  }
});

test('regional domain serves its own setup and discovery while existing clients keep their original audience', async () => {
  const regional = 'https://memory.test';
  const setup = address => hostedAuthentication({ origin: address, domain, clientId: 'browser', userPoolId: 'us-west-2_fixture', remoteClientId: 'remote' });
  const serve = createGatewayHandler({ apiDomain, apiId, hosted: setup(origin), publicWorkspace: setup(regional) });
  function at(host, path) {
    const request = event(path, { headers: { host: 'spoofed.test' } });
    request.requestContext.domainName = host;
    return serve(request);
  }
  for (const [host, address] of [[apiDomain, origin], ['memory.test', regional]]) {
    const discovery = await at(host, '/.well-known/oauth-protected-resource/mcp');
    assert.equal(JSON.parse(discovery.body).resource, address + '/mcp');
    const login = await at(host, '/auth/managed');
    assert.equal(new URL(login.headers.location).searchParams.get('redirect_uri'), address + '/auth/callback');
    const installer = await at(host, '/connect.py');
    assert.ok(installer.body.includes('ORIGIN = ' + JSON.stringify(address)));
    assert.equal((await at(host, '/mcp')).statusCode, 401);
  }
  const www = await at('www.memory.test', '/app?next=example');
  assert.equal(www.statusCode, 308);
  assert.equal(www.headers.location, regional + '/app?next=example');
  assert.equal((await at('unknown.test', '/health')).statusCode, 403);
});

test('the private AWS installer verifies the generated address, dashboard setup and closed signup', async t => {
  const workspace = hostedAuthentication({
    origin, domain, clientId: 'browser', userPoolId: 'us-west-2_fixture', desktopClientId: 'desktop', remoteClientId: 'remote',
  });
  const privateGateway = createGatewayHandler({
    apiId, apiDomain, hosted: { ...workspace, publicSignup: false, user: async () => null },
  });
  const visited = new Set();
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET', headers, body } = {}) => {
    assert.equal(new URL(url).origin, origin);
    const path = new URL(url).pathname;
    visited.add(path);
    // The source ZIP is added by the Lambda packager, outside of the checkout.
    if (path === '/download/memeriz.zip') return new Response(Buffer.from('504b0304', 'hex'));
    const values = Object.fromEntries(new Headers(headers));
    if (body) values['content-type'] = 'application/x-www-form-urlencoded';
    const result = await privateGateway(event(path, { method, headers: values,
      body: body && Buffer.from(String(body)).toString('base64') }));
    const bytes = Buffer.from(result.body ?? '', result.isBase64Encoded ? 'base64' : 'utf8');
    return new Response(bytes, { status: result.statusCode, headers: result.headers });
  });
  const args = process.argv;
  try {
    process.argv = [process.execPath, 'scripts/check-public.mjs', origin, '--dashboard', '--private'];
    await import('../scripts/check-public.mjs?private');
  } finally {
    process.argv = args;
  }
  for (const path of ['/signup', '/app', '/api/profiles', '/mcp', '/health', '/connect', '/connect.py']) assert.ok(visited.has(path));
});
