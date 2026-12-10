import { readFile } from 'node:fs/promises';

const publicRoot = new URL('../public/', import.meta.url);
const siteOrigin = 'https://memrize.ai';
const pages = new Map([
  ['/', 'landing.html'],
  ['/guides', 'guides.html'],
  ['/guides/share-memory-claude-code-codex', 'guide-share-memory-claude-code-codex.html'],
  ['/guides/separate-project-memories', 'guide-separate-project-memories.html'],
  ['/guides/run-ai-memory-locally', 'guide-run-ai-memory-locally.html'],
  ['/guides/share-project-brief-chatgpt-claude-code-codex', 'guide-share-project-brief-chatgpt-claude-code-codex.html'],
  ['/guides/agents-md-claude-md-handoff-shared-memory', 'guide-agents-md-claude-md-handoff-shared-memory.html'],
]);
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

  const canonicalPath = path === '/welcome' || path === '/signed-out' ? '/' : path;
  const file = pages.get(canonicalPath);
  if (!file) {
    if (path.startsWith('/guides/')) {
      return finish('text/html', '<!doctype html><html lang="en"><title>Guide not found · memrize.ai</title><h1>Guide not found</h1><a href="/guides">Browse the guides</a></html>', 404);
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
  if (!indexableSite || path === '/signed-out') response.setHeader('X-Robots-Tag', 'noindex');
  let markup = await readFile(new URL(file, publicRoot), 'utf8');
  if (file === 'guide-share-memory-claude-code-codex.html') {
    const directSetup = !hosted || (hosted.remote && hosted.agentSetup);
    if (directSetup) {
      markup = markup.replaceAll('{{workspaceOrigin}}', () => origin)
        .replace('{{whereToConnect}}', hosted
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
  return finish('text/html', markup.replaceAll('{{canonical}}', siteOrigin + canonicalPath)
    .replace('{{websiteMetadata}}', indexableSite && path !== '/signed-out'
      ? '<script type="application/ld+json">' + websiteMetadata + '</script>' : '')
    .replaceAll('{{homeUrl}}', hosted ? '/' : '/welcome')
    .replaceAll('{{startUrl}}', hosted?.publicSignup ? '/signup' : '/app')
    .replaceAll('{{startLabel}}', hosted?.publicSignup ? 'Create free workspace' : 'Open workspace')
    .replaceAll('{{downloadUrl}}', hosted ? '/download/memeriz.zip' : siteOrigin + '/download/memeriz.zip'));
}
