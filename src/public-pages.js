import { readFile } from 'node:fs/promises';
import { pages, publicMetadata, siteOrigin } from './public-metadata.js';

const publicRoot = new URL('../public/', import.meta.url);

function publicHeader(path) {
  function sectionLink(url, label) {
    const current = path === url ? ' aria-current="page"' : path.startsWith(url + '/') ? ' aria-current="location"' : '';
    return `<a href="${url}"${current}>${label}</a>`;
  }
  return `<canvas id="memory-network" aria-hidden="true" width="0" height="0"></canvas>
  <a class="skip-to-main" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="public-wrap masthead">
      <a class="wordmark" href="{{homeUrl}}"${path === '/' ? ' aria-current="page"' : ''}><span class="brand-mark" aria-hidden="true"></span>memrize.ai</a>
      <nav aria-label="Main navigation">
        ${sectionLink('/integrations', 'Integrations')}
        ${sectionLink('/guides', 'Guides')}
        <a href="/app">Sign in</a>
      </nav>
      <a class="button primary header-action" href="{{startUrl}}">{{startLabel}}</a>
    </div>
  </header>`;
}
const publicFooter = `<footer class="public-footer">
  <div class="public-wrap public-footer-inner" data-nosnippet>
    <a class="wordmark" href="{{homeUrl}}"><span class="brand-mark" aria-hidden="true"></span>memrize.ai</a>
    <nav aria-label="Explore memrize.ai"><h2>Explore</h2>
      <a href="/integrations">Integrations</a><a href="/guides">Guides</a><a href="/guides/agent-data-access">Agent permissions</a><a href="/agents.md">Agent instructions</a></nav>
    <nav id="public-resources" aria-label="Project resources"><h2>Resources</h2>
      <a href="/llms.txt">Documentation index</a><a href="https://github.com/tmoreton/memrize">Source on GitHub</a><a href="https://www.apache.org/licenses/LICENSE-2.0">Apache 2.0 license</a>
      {{analyticsSettings}}
      <button id="network-motion" class="network-motion" type="button" hidden>Pause background animation</button></nav>
  </div>
</footer>`;

const analyticsSettings = `<a href="/privacy/analytics">Public website privacy</a>
      <button type="button" id="analytics-settings" aria-controls="analytics-choice" hidden>Analytics settings</button>`;
const analyticsChoice = `<aside id="analytics-choice" aria-label="Analytics cookies" hidden>
  <div class="public-wrap" data-nosnippet>
    <p>Allow Google Analytics cookies to measure visits, setup clicks and downloads on public pages? You can change your choice in the footer. <a href="/privacy/analytics" target="_blank" rel="noopener noreferrer">Privacy policy</a></p>
    <div class="analytics-actions">
      <button type="button" class="button secondary" id="analytics-decline">Decline</button>
      <button type="button" class="button secondary" id="analytics-allow">Allow</button>
    </div>
  </div>
</aside>`;

export async function servePublicPage(request, response, path, hosted, origin) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const indexableSite = hosted?.origin === siteOrigin && hosted.publicSignup;

  function finish(type, body, status = 200) {
    response.statusCode = status;
    response.setHeader('Content-Type', type + '; charset=utf-8');
    response.end(request.method === 'HEAD' ? undefined : body);
    return true;
  }

  if (path === '/robots.txt') {
    const rules = indexableSite
      ? 'User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /mcp\n\nSitemap: ' + siteOrigin + '/sitemap.xml\n'
      : 'User-agent: *\nDisallow: /\n';
    return finish('text/plain', rules);
  }
  if (path === '/sitemap.xml') {
    if (!indexableSite) return finish('text/plain', 'Sitemap unavailable.', 404);
    const urls = Array.from(pages.keys(), route => '  <url><loc>' + siteOrigin + route + '</loc></url>');
    return finish('application/xml', [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls,
      '</urlset>\n',
    ].join('\n'));
  }

  const directSetup = !hosted || (hosted.remote && hosted.agentSetup);
  if (path === '/agents.md' || path === '/llms.txt') {
    if (!indexableSite) response.setHeader('X-Robots-Tag', 'noindex');
    if (path === '/llms.txt') {
      const sections = ['# memrize.ai', '> Open-source memory MCP server for Claude Code and Codex. Each connection can read all notes in its approved profile.',
        '## Start here', '- [Agent setup and MCP tools](' + origin + '/agents.md)'];
      for (const hub of ['/integrations', '/guides']) {
        sections.push('## ' + pages.get(hub).label);
        sections.push(Array.from(pages).filter(([url]) => url.startsWith(hub + '/'))
          .map(([url, { label }]) => '- [' + label + '](' + origin + url + ')').join('\n'));
      }
      return finish('text/plain', sections.join('\n\n') + '\n');
    }
    let instructions = await readFile(new URL('agents.md', publicRoot), 'utf8');
    if (!directSetup) {
      const setup = hosted.remote
        ? 'In [Agent connections]({{workspaceOrigin}}/app), choose New connection, select the agent and profile, then run the provided setup command on the computer hosting the agent.'
        : 'This installation offers [Copy for chat]({{workspaceOrigin}}/app) to share a selected note. Open the note in the workspace and paste the copied text into the receiving chat.';
      instructions = instructions.replace(/<!-- direct setup -->[\s\S]*?<!-- end direct setup -->/u, setup);
    } else {
      instructions = instructions.replace(/<!-- (?:end )?direct setup -->\n?/gu, '');
    }
    return finish('text/markdown', instructions.replaceAll('{{workspaceOrigin}}', () => origin));
  }
  const unslashed = path.slice(0, -1);
  if (path.endsWith('/') && pages.has(unslashed)) {
    response.writeHead(308, { Location: unslashed + new URL(request.url, origin).search });
    response.end();
    return true;
  }
  const canonicalPath = path === '/welcome' || path === '/signed-out' ? '/' : path;
  const page = pages.get(canonicalPath);
  const privacy = indexableSite && path === '/privacy/analytics';
  if (!page && !privacy && !path.startsWith('/guides/') && !path.startsWith('/integrations/')) return false;
  // The local homepage opens the workspace. A hosted session opens its dashboard.
  if (path === '/') {
    if (!hosted) return false;
    if (await hosted.user(request, response)) {
      response.writeHead(303, { Location: '/app' });
      response.end();
      return true;
    }
  }
  const file = privacy ? 'analytics-privacy.html' : page?.file ?? 'page-not-found.html';
  const publicPage = indexableSite && page && path === canonicalPath;
  const analytics = publicPage && /^G-[A-Z0-9]{10}$/u.test(hosted.ga4Id ?? '');
  if (analytics) {
    // Keep the default first-party policy on every other response, including auth and errors.
    const policy = response.getHeader('Content-Security-Policy');
    const tag = 'https://www.googletagmanager.com';
    const collection = 'https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com';
    response.setHeader('Content-Security-Policy',
      `${policy}; script-src 'self' ${tag}; connect-src 'self' ${tag} ${collection}; img-src 'self' ${tag} https://*.google-analytics.com`);
  }
  if (!page || !indexableSite || path === '/signed-out') response.setHeader('X-Robots-Tag', 'noindex');
  let markup = await readFile(new URL(file, publicRoot), 'utf8');
  if (file === 'landing.html') {
    // The marketing preview on localhost starts the public cloud flow. Private hosted
    // deployments keep account approvals and credentials on their own origin.
    const cloud = hosted ? origin : siteOrigin;
    const start = cloud + (hosted && !hosted.publicSignup ? '/app' : '/signup');
    const shellSetup = directSetup
      ? 'If I need a new connection, you can use the official installer for my coding agent or a one-hour session in another shell.'
      : 'Use the connection options available in my workspace.';
    const prompt = `Please set up my hosted memrize.ai workspace so I can save and recall notes from this chat. Read the setup guide at ${cloud}/agents.md and get started using the tools you have. ${shellSetup}

Show me the approval link and matching code if needed. I’ll sign in and choose my profile and permissions in the browser. Once connected, try a lookup and tell me which profile you reached.

If I’m using ChatGPT desktop with site tools, open ${cloud}/chatgpt. If you can’t connect directly, give me ${start} and help me save my first note and bring it back here with Copy for chat.`;
    markup = markup.replaceAll('{{cloudStartUrl}}', () => start).replace('{{cloudPrompt}}', () => prompt);
  }
  if (file === 'guide-share-memory-claude-code-codex.html') {
    if (directSetup) {
      markup = markup.replace('{{whereToConnect}}', hosted
          ? 'Run setup on each computer that runs an agent. Both computers need access to this workspace’s HTTPS address. You can open the printed approval link in a browser on another device.'
          : 'This workspace listens on loopback. Run both agents on the computer hosting it and open the approval link there. For a handoff between computers, use one HTTPS workspace reachable from both.')
        .replace('{{accountStep}}', hosted?.publicSignup && hosted.emailLinks
          ? 'Open the sign-in email on this device or your phone. The link takes you to the approval screen. You can also enter the email code in the tab where you started.'
          : hosted ? 'Sign in with an account on this workspace.' : 'Sign in with the local account from your workspace invitation.');
    } else {
      const fallback = hosted.remote
        ? 'This installation starts connections in the dashboard. In <a href="/app">Agent connections</a>, choose <strong>New connection</strong>, select your agent, and copy its setup command to the computer running it. Repeat for the receiver using the same profile.'
        : 'Open a note in <a href="/app">your workspace</a>, choose <strong>Copy for chat</strong>, and paste it into the receiving chat. Ask your workspace administrator about enabling remote MCP connections for shared access.';
      markup = markup.replace(/<!-- direct agent setup -->[\s\S]*?<!-- end direct agent setup -->/u, '<p>' + fallback + '</p>');
    }
  }
  const script = analytics ? `  <script type="module" src="/analytics.js" data-measurement-id="${hosted.ga4Id}"></script>\n` : '';
  const head = '  <link rel="help" type="text/markdown" href="/agents.md">\n' +
    '  <script type="module" src="/memory-network.js"></script>\n' + script;
  return finish('text/html', markup.replace('</head>', head + '</head>')
    .replace('{{publicHeader}}', publicHeader(page ? canonicalPath : ''))
    .replace('{{publicFooter}}', publicFooter + (analytics ? '\n  ' + analyticsChoice : ''))
    .replace('{{analyticsSettings}}', analytics ? analyticsSettings : '')
    .replaceAll('{{workspaceOrigin}}', () => origin)
    .replace('{{pageMetadata}}', () => publicMetadata(canonicalPath, publicPage))
    .replaceAll('{{homeUrl}}', hosted ? '/' : '/welcome')
    .replaceAll('{{startUrl}}', hosted?.publicSignup ? '/signup' : '/app')
    .replaceAll('{{startLabel}}', hosted?.publicSignup ? 'Create free workspace' : 'Open workspace')
    .replaceAll('{{downloadUrl}}', hosted ? '/download/memeriz.zip' : siteOrigin + '/download/memeriz.zip'), page || privacy ? 200 : 404);
}
