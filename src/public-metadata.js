export const siteOrigin = 'https://memrize.ai';

// The same catalog drives page routing, titles, breadcrumbs, the sitemap and llms.txt.
export const pages = new Map([
  ['/', {
    file: 'landing.html', label: 'memrize.ai',
    title: 'Shared project memory for Claude Code and Codex',
    description: 'Save a decision in Claude Code, open it in Codex and check which agent read it. Run the open-source Memrize MCP server locally or use the cloud.',
  }],
  ['/integrations', {
    file: 'integrations.html', label: 'Integrations',
    title: 'AI memory integrations for coding agents and ChatGPT',
    description: 'Connect Claude Code, Codex, Cursor or VS Code to a memory MCP server. Share a profile in ChatGPT desktop or copy one note to a text-only chat.',
  }],
  ['/integrations/mcp', {
    file: 'integration-mcp.html', label: 'Memory MCP server',
    title: 'Open-source memory MCP server for Claude Code and Codex',
    description: 'Connect Claude Code, Codex or another MCP client to Memrize. Run locally or use a hosted profile, choose permissions and verify a saved decision.',
  }],
  ['/integrations/cursor-vscode', {
    file: 'integration-cursor-vscode.html', label: 'Cursor and VS Code',
    title: 'Project memory in Cursor and VS Code with MCP',
    description: 'Configure Cursor or GitHub Copilot in VS Code to read a Memrize profile. Use separate tokens, try a sample lookup and check which editor opened the note.',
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
    description: 'Hand off decisions between Claude Code and Codex, review past chats, check agent permissions and keep client projects separate. Run locally or in the cloud.',
  }],
  ['/guides/share-memory-claude-code-codex', {
    file: 'guide-share-memory-claude-code-codex.html', label: 'Transfer a saved note between Codex and Claude Code',
    title: 'Share memory between Codex and Claude Code',
    description: 'Hand off a decision from Claude Code to Codex or back. Try the setup prompt and verify which connection opened the exact note in the right profile.',
  }],
  ['/guides/agent-data-access', {
    file: 'guide-agent-data-access.html', label: 'Check what an agent can read',
    title: 'Agent permissions and data access in Memrize',
    description: 'Check which notes, files and chats a connected agent can read. Compare local and hosted storage, review auto-save and learn how to revoke access.',
  }],
  ['/guides/review-ai-history', {
    file: 'guide-review-ai-history.html', label: 'Review decisions from Claude Code and Codex sessions',
    title: 'Import Claude Code and Codex decisions without full chats',
    description: 'Preview session files locally, select notes and replace an outdated decision. Try two sample chats and check what an agent finds with a history search.',
  }],
  ['/guides/separate-project-memories', {
    file: 'guide-separate-project-memories.html', label: 'Keep memories separate for different clients',
    title: 'Keep AI memories separate for each client project',
    description: 'Use separate memrize.ai profiles for client projects. Link each Git checkout, save two sample release rules and verify which rule each coding agent reads.',
  }],
  ['/guides/run-ai-memory-locally', {
    file: 'guide-run-ai-memory-locally.html', label: 'Run a local AI memory workspace',
    title: 'Run AI agent memory locally with Docker or Node.js',
    description: 'Run memrize.ai with Docker on Windows, macOS or Linux, or use Node.js on supported Macs and Linux systems. Test recall after a restart and back up your notes.',
  }],
  ['/guides/share-project-brief-chatgpt-claude-code-codex', {
    file: 'guide-share-project-brief-chatgpt-claude-code-codex.html', label: 'Reuse a project brief across ChatGPT, Claude Code and Codex',
    title: 'Share a brief across ChatGPT, Claude Code and Codex',
    description: 'Reuse the audience and tone of a project brief in ChatGPT, Claude Code and Codex. Try a live profile lookup or paste one saved note into a text-only chat.',
  }],
  ['/guides/agents-md-claude-md-handoff-shared-memory', {
    file: 'guide-agents-md-claude-md-handoff-shared-memory.html', label: 'Choose between AGENTS.md, CLAUDE.md, a handoff note and shared memory',
    title: 'AGENTS.md, CLAUDE.md, Codex import or shared memory?',
    description: 'Choose between repo instructions, a handoff note, Codex /import and shared project memory. See which approach fits the next task in Claude Code or Codex.',
  }],
  ['/guides/compare-mcp-memory-servers', {
    file: 'guide-compare-mcp-memory-servers.html', label: 'Compare Memrize, Mem0, Zep, Letta and MCP Memory',
    title: 'Compare MCP memory servers and agent memory tools',
    description: 'Compare Memrize, Mem0, Zep, Letta and the MCP reference memory server. Choose a tool by how your agents store, retrieve and update decisions.',
  }],
  ['/guides/memory-benchmark', {
    file: 'guide-memory-benchmark.html', label: 'Reproduce the Memrize MCP memory benchmark',
    title: 'MCP memory benchmark before and after search changes',
    description: 'Compare two local Memrize runs on 32 MCP cases and 36 separate questions. Download both results and inspect missed searches, false matches and latency.',
  }],
  ['/guides/claude-code-forgets', {
    file: 'guide-claude-code-forgets.html', label: 'Troubleshoot Claude Code memory',
    title: 'Why does Claude Code forget project decisions?',
    description: 'Check CLAUDE.md, auto memory and MCP access in a fresh Claude Code session. Find out whether a decision was saved, retrieved and used.',
  }],
  ['/guides/replace-outdated-decisions', {
    file: 'guide-replace-outdated-decisions.html', label: 'Replace outdated decisions in Claude Code and Codex',
    title: 'How to stop AI agents using outdated decisions',
    description: 'Replace a saved project rule, preserve the earlier decision and check what Claude Code or Codex retrieves from a fresh chat and an old handoff.',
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
      '<meta name="msvalidate.01" content="0C8F31956545F1ADDBDA51E79928229D">',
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
    if (path === '/guides/share-memory-claude-code-codex') head.push(structuredData({
      '@type': 'VideoObject', name: 'Watch Claude Code hand off a decision to Codex',
      description: 'An animated walkthrough of two project profiles, the answers Codex retrieved and the receipt for a saved note.',
      thumbnailUrl: siteOrigin + '/handoff-poster.jpg', contentUrl: siteOrigin + '/handoff-demo.mp4',
      uploadDate: '2026-12-13T20:00:00-05:00', duration: 'PT43S', inLanguage: 'en',
    }));
  }
  return head.join('\n  ');
}
