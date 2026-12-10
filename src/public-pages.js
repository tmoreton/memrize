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
const publicFooter = `<footer class="public-footer">
  <div class="public-footer-inner">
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
  if (!page) {
    if (path.startsWith('/guides/') || path.startsWith('/integrations/')) {
      return finish('text/html', '<!doctype html><html lang="en"><title>Page not found · memrize.ai</title><h1>Page not found</h1><a href="/guides">Browse guides</a> · <a href="/integrations">Explore integrations</a></html>', 404);
    }
    return false;
  }
  // The local homepage opens the workspace. A hosted session opens its dashboard.
  if (path === '/') {
    if (!hosted) return false;
    if (await hosted.user(request, response)) {
      response.writeHead(303, { Location: '/app' });
      response.end();
      return true;
    }
  }
  const [file] = page;
  if (!indexableSite || path === '/signed-out') response.setHeader('X-Robots-Tag', 'noindex');
  let markup = await readFile(new URL(file, publicRoot), 'utf8');
  if (file === 'landing.html') {
    // The marketing preview on localhost starts the public cloud flow. Private hosted
    // deployments keep account approvals and credentials on their own origin.
    const cloud = hosted ? origin : siteOrigin;
    const start = cloud + (hosted && !hosted.publicSignup ? '/app' : '/signup');
    const shellSetup = directSetup
      ? 'If I need a connection, I authorize downloading, inspecting and running the memrize.ai installer from that guide. In Codex or Claude Code, use the installer for this client. In another network-enabled shell, use agent --session --access write --begin for a one-hour connection.'
      : 'Follow the connection options available in this workspace.';
    const prompt = `Set up my hosted memrize.ai workspace and connect this chat so I can save and recall notes. Read the official setup guide at ${cloud}/agents.md (use curl if you have a shell). Start the setup now with the tools available in this chat.

Use an existing connection if it matches my account and profile. ${shellSetup} In ChatGPT desktop with site tools, open ${cloud}/chatgpt in the built-in browser. If this client has a remote MCP connector, use the connector instructions.

Show me the approval link and short code when available. Let me sign in and approve the profile and permissions in my browser. Then verify the connection with a real lookup and tell me which profile you reached. If you only have browser controls, open ${start} and help me set up my workspace there. If you cannot run setup here, give me that link and guide me through saving my first note and using Copy for chat here.`;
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
  if (indexableSite && canonicalPath !== '/') {
    const hub = '/' + canonicalPath.split('/')[1];
    const trail = hub === canonicalPath ? ['/', hub] : ['/', hub, canonicalPath];
    const data = { '@context': 'https://schema.org', '@type': 'BreadcrumbList',
      itemListElement: trail.map((url, i) => ({ '@type': 'ListItem', position: i + 1, name: pages.get(url)[1], item: siteOrigin + url })) };
    breadcrumbs = '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
  }
  return finish('text/html', markup.replace('</head>', '<link rel="help" type="text/markdown" href="/agents.md">' + breadcrumbs + '</head>')
    .replace('{{publicFooter}}', publicFooter)
    .replaceAll('{{workspaceOrigin}}', () => origin)
    .replaceAll('{{canonical}}', siteOrigin + canonicalPath)
    .replace('{{websiteMetadata}}', indexableSite && path !== '/signed-out'
      ? '<script type="application/ld+json">' + websiteMetadata + '</script>' : '')
    .replaceAll('{{homeUrl}}', hosted ? '/' : '/welcome')
    .replaceAll('{{startUrl}}', hosted?.publicSignup ? '/signup' : '/app')
    .replaceAll('{{startLabel}}', hosted?.publicSignup ? 'Create free workspace' : 'Open workspace')
    .replaceAll('{{downloadUrl}}', hosted ? '/download/memeriz.zip' : siteOrigin + '/download/memeriz.zip'));
}
