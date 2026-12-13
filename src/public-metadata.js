export const siteOrigin = 'https://memrize.ai';

// The same catalog drives page routing, titles, breadcrumbs, the sitemap and llms.txt.
export const pages = new Map([
  ['/', {
    file: 'landing.html', label: 'memrize.ai',
    title: 'Shared AI memory for Codex, Claude Code and ChatGPT',
    description: 'Save a project decision in Claude Code, recall it in Codex and reuse the brief in ChatGPT. Share selected notes through one open-source memory workspace.',
  }],
  ['/integrations', {
    file: 'integrations.html', label: 'Integrations',
    title: 'AI memory integrations for Codex, Claude Code and ChatGPT',
    description: 'Connect Codex or Claude Code over MCP, share a profile in ChatGPT desktop, or bring one saved note to a text-only chat. Choose your setup guide.',
  }],
  ['/integrations/codex', {
    file: 'integration-codex.html', label: 'Shared memory in Codex',
    title: 'Codex memory across sessions with MCP',
    description: 'Connect OpenAI Codex to a shared memory profile over MCP. Recall a project decision in a fresh chat, open a handoff by ID and verify which profile Codex used.',
  }],
  ['/integrations/claude-code', {
    file: 'integration-claude-code.html', label: 'Shared memory in Claude Code',
    title: 'Claude Code project memory with MCP',
    description: 'Connect Claude Code to memrize.ai over MCP. Save a project decision, verify the wording and hand off the note to Codex or a later Claude Code session.',
  }],
  ['/integrations/chatgpt', {
    file: 'integration-chatgpt.html', label: 'Shared memory in ChatGPT',
    title: 'Use shared project notes in ChatGPT',
    description: 'Use ChatGPT desktop site tools to read an approved memrize.ai profile, or paste one saved note into a web or mobile chat with Copy for chat.',
  }],
  ['/guides', {
    file: 'guides.html', label: 'Guides',
    title: 'Shared AI memory guides and project handoffs',
    description: 'Use saved decisions in ChatGPT, Claude Code and Codex. Learn when to use instruction files, keep client profiles separate and run memory locally.',
  }],
  ['/guides/share-memory-claude-code-codex', {
    file: 'guide-share-memory-claude-code-codex.html', label: 'Transfer a saved note between Codex and Claude Code',
    title: 'Share memory between Codex and Claude Code',
    description: 'Transfer a saved memory from Codex to Claude Code or back. Start setup in chat, approve access and retrieve the exact note on another computer.',
  }],
  ['/guides/separate-project-memories', {
    file: 'guide-separate-project-memories.html', label: 'Keep memories separate for different clients',
    title: 'Keep AI memories separate for each client project',
    description: 'Use separate memrize.ai profiles for client projects. Link each Git checkout, save two sample release rules and verify which rule each coding agent reads.',
  }],
  ['/guides/run-ai-memory-locally', {
    file: 'guide-run-ai-memory-locally.html', label: 'Run a local AI memory workspace',
    title: 'Run AI agent memory locally on macOS or Linux',
    description: 'Install memrize.ai on Apple silicon macOS or Linux, connect your coding agent, check that a note survives a restart and back up local memory files.',
  }],
  ['/guides/share-project-brief-chatgpt-claude-code-codex', {
    file: 'guide-share-project-brief-chatgpt-claude-code-codex.html', label: 'Reuse a project brief across ChatGPT, Claude Code and Codex',
    title: 'Share a brief across ChatGPT, Claude Code and Codex',
    description: 'Reuse the audience and tone of a project brief in ChatGPT, Claude Code and Codex. Try a live profile lookup or paste one saved note into a text-only chat.',
  }],
  ['/guides/agents-md-claude-md-handoff-shared-memory', {
    file: 'guide-agents-md-claude-md-handoff-shared-memory.html', label: 'Choose between AGENTS.md, CLAUDE.md, a handoff note and shared memory',
    title: 'AGENTS.md vs CLAUDE.md vs shared memory',
    description: 'Decide where to keep repo rules, unfinished work and preferences. Compare AGENTS.md, CLAUDE.md, handoff notes and shared memory with concrete examples.',
  }],
]);

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
}

function structuredData(data) {
  const json = JSON.stringify({ '@context': 'https://schema.org', ...data }).replaceAll('<', '\\u003c');
  return '<script type="application/ld+json">' + json + '</script>';
}

export function publicMetadata(path, indexable) {
  const { title, description } = pages.get(path);
  const url = siteOrigin + path;
  const head = [
    `<title>${escapeHtml(title)} · memrize.ai</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<link rel="canonical" href="${url}">`,
  ];
  if (!indexable) return head.join('\n  ');

  const hub = '/' + path.split('/')[1];
  const article = path !== hub;
  head.push(
    '<meta name="robots" content="max-image-preview:large">',
    '<meta property="og:site_name" content="memrize.ai">',
    `<meta property="og:type" content="${article ? 'article' : 'website'}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:image" content="${siteOrigin}/social-preview.png">`,
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="memrize.ai shares project memory across Claude Code, Codex and ChatGPT.">',
    '<meta name="twitter:card" content="summary_large_image">',
  );
  if (path === '/') {
    head.push(
      '<meta name="google-site-verification" content="6xIEy_XPEZGwpprLGh8GAMH6G8Uzrl90sPQnw6h9KV8">',
      structuredData({ '@type': 'WebSite', name: 'memrize.ai', url }),
    );
  } else {
    const trail = article ? ['/', hub, path] : ['/', hub];
    head.push(structuredData({
      '@type': 'BreadcrumbList',
      itemListElement: trail.map((route, i) => ({
        '@type': 'ListItem', position: i + 1, name: pages.get(route).label, item: siteOrigin + route,
      })),
    }));
    if (article) head.push(structuredData({
      '@type': 'Article', mainEntityOfPage: url, headline: title, description, inLanguage: 'en',
      publisher: { '@type': 'Organization', name: 'memrize.ai', url: siteOrigin + '/' },
    }));
  }
  return head.join('\n  ');
}
