import { readFile } from 'node:fs/promises';

const publicRoot = new URL('../public/', import.meta.url);
const siteOrigin = 'https://memrize.ai';
const pages = new Map([
  ['/', ['landing.html', 'memrize.ai']],
  ['/integrations', ['integrations.html', 'Integrations']],
  ['/integrations/codex', ['integration-codex.html', 'Shared memory in Codex']],
  ['/integrations/claude-code', ['integration-claude-code.html', 'Shared memory in Claude Code']],
  ['/integrations/chatgpt', ['integration-chatgpt.html', 'Shared memory in ChatGPT']],
  ['/guides', ['guides.html', 'Guides']],
  ['/guides/share-memory-claude-code-codex', ['guide-share-memory-claude-code-codex.html', 'Transfer a saved note between Codex and Claude Code']],
  ['/guides/separate-project-memories', ['guide-separate-project-memories.html', 'Keep memories separate for different clients']],
  ['/guides/run-ai-memory-locally', ['guide-run-ai-memory-locally.html', 'Run a local AI memory workspace']],
  ['/guides/share-project-brief-chatgpt-claude-code-codex', ['guide-share-project-brief-chatgpt-claude-code-codex.html', 'Reuse a project brief across ChatGPT, Claude Code and Codex']],
  ['/guides/agents-md-claude-md-handoff-shared-memory', ['guide-agents-md-claude-md-handoff-shared-memory.html', 'Choose between AGENTS.md, CLAUDE.md, a handoff note and shared memory']],
]);
function publicHeader(path) {
  function sectionLink(url, label) {
    const current = path === url ? ' aria-current="page"' : path.startsWith(url + '/') ? ' aria-current="location"' : '';
    return `<a href="${url}"${current}>${label}</a>`;
  }
  return `<a class="skip-to-main" href="#main">Skip to content</a>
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
  <div class="public-wrap public-footer-inner">
    <a class="wordmark" href="{{homeUrl}}"><span class="brand-mark" aria-hidden="true"></span>memrize.ai</a>
    <nav aria-label="Explore memrize.ai"><h2>Explore</h2>
      <a href="/integrations">Integrations</a><a href="/guides">Guides</a><a href="/agents.md">Agent instructions</a></nav>
    <nav aria-label="Project resources"><h2>Resources</h2>
      <a href="/llms.txt">Documentation index</a><a href="https://github.com/tmoreton/memrize">Source on GitHub</a><a href="https://www.apache.org/licenses/LICENSE-2.0">Apache 2.0 license</a></nav>
  </div>
</footer>`;
const websiteMetadata = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: 'memrize.ai',
  url: siteOrigin + '/',
});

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
      const sections = ['# memrize.ai', '> A shared memory workspace for selected notes, preferences and project decisions.',
        '## Start here', '- [Agent setup and MCP tools](' + origin + '/agents.md)'];
      for (const hub of ['/integrations', '/guides']) {
        sections.push('## ' + pages.get(hub)[1]);
        sections.push(Array.from(pages).filter(([url]) => url.startsWith(hub + '/'))
          .map(([url, [, title]]) => '- [' + title + '](' + origin + url + ')').join('\n'));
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
  if (!page && !path.startsWith('/guides/') && !path.startsWith('/integrations/')) return false;
  // The local homepage opens the workspace. A hosted session opens its dashboard.
  if (path === '/') {
    if (!hosted) return false;
    if (await hosted.user(request, response)) {
      response.writeHead(303, { Location: '/app' });
      response.end();
      return true;
    }
  }
  const file = page?.[0] ?? 'page-not-found.html';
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
  let breadcrumbs = '';
  if (page && indexableSite && canonicalPath !== '/') {
    const hub = '/' + canonicalPath.split('/')[1];
    const trail = hub === canonicalPath ? ['/', hub] : ['/', hub, canonicalPath];
    const data = { '@context': 'https://schema.org', '@type': 'BreadcrumbList',
      itemListElement: trail.map((url, i) => ({ '@type': 'ListItem', position: i + 1, name: pages.get(url)[1], item: siteOrigin + url })) };
    breadcrumbs = '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
  }
  return finish('text/html', markup.replace('</head>', '<link rel="help" type="text/markdown" href="/agents.md">' + breadcrumbs + '</head>')
    .replace('{{publicHeader}}', publicHeader(page ? canonicalPath : ''))
    .replace('{{publicFooter}}', publicFooter)
    .replaceAll('{{workspaceOrigin}}', () => origin)
    .replaceAll('{{canonical}}', siteOrigin + canonicalPath)
    .replace('{{websiteMetadata}}', indexableSite && path !== '/signed-out'
      ? '<script type="application/ld+json">' + websiteMetadata + '</script>' : '')
    .replaceAll('{{homeUrl}}', hosted ? '/' : '/welcome')
    .replaceAll('{{startUrl}}', hosted?.publicSignup ? '/signup' : '/app')
    .replaceAll('{{startLabel}}', hosted?.publicSignup ? 'Create free workspace' : 'Open workspace')
    .replaceAll('{{downloadUrl}}', hosted ? '/download/memeriz.zip' : siteOrigin + '/download/memeriz.zip'), page ? 200 : 404);
}
