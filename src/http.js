import { connectionLifetime } from '../public/capture-scope.js';
import { historyImport } from './history-import.js';
import { approveCapture, approveProjectSaves, approveTabSaves, captureApproval, captureAvailable, captureChange,
  ownerCapture, projectCatalog, submitAutoSave, withCaptureDefaults, withCaptureHealth } from './capture.js';
import { correctionFor, modelName, organizer, readOverview, recentChanges } from './consolidation.js';
import { captureModel } from './consolidation-model.js';
import { attributeUsage } from './usage.js';
import { manageProfile, profileAction } from './profiles.js';
import { changeTrash, deletion, listTrash, pruneTrash, removeMemory, trashAction } from './trash.js';
import { sources, syncSource, syncLinkedSource } from './sources.js';
import { reviewQueue, reviewInput, approveReview, reviewPage } from './review.js';
import { readHistory, attachReceipts, recordGraphResults, recordOpen, recordResults } from './read-history.js';
import { backupRoute } from './backup.js';
import { teamRequest, TeamError, recordActivity } from './teams.js';
import { serveOcrAsset } from './ocr-assets.js';
import { searchWorkspace } from './workspace-search.js';
import { skillName, skillVersion, publishableSkill } from './skills.js';
import { FileError, library } from './files.js';
import { agentScript } from './agent-scripts.js';
import { agentClientNames, validSessionMode } from '../public/setup.js';
import { servePublicPage } from './public-pages.js';
import { siteOrigin } from './public-metadata.js';
import { importMarkdownNote, markdownNoteInput } from './markdown-import.js';
import { listProjects, projectBrief } from './projects.js';
import { captureId, projectSubject } from './auto-save.js';
import { projectPage } from './project-membership.js';
import { changeGraph, importGraph, namedProject, projectContext, relatedMemories, searchNotes } from './memory-graph.js';
import { EmailLinkError } from './email-links.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { email, password, secret, id, query, kind, profileInput, memoryInput, editInput, grantInput,
  desktopMemory, desktopSearch, desktopProfile, searchInput, remoteConnectionInput,
  projectCreate, graphAction, graphImport, neighborhood, projectOutput, relatedOutput } from './contracts.js';
import { LOCAL_HOST } from './local-config.js';
import { token, digest, verifyPassword, hashPassword, browserToken, agentToken, sessionCookie,
  SESSION_SECONDS, INVITE_MS, GRANT_MS } from './security.js';
import { contentKey, recallChallenge, testLookup } from './workspace-records.js';
import { serveHostedMcp, serveMcp } from './mcp.js';
import { installation, issueAccessToken } from './service-connection.js';
import { activeRemoteConnection, authorizedRemoteConnection, setupReference, publicConnection, remoteMcpPath, remoteMetadataPath } from './remote-connection.js';

const root = new URL('../public/', import.meta.url);
// Only static files shared across public page visits. Keep HTML and session responses uncached.
const publicAssets = new Set([
  '/styles.css', '/public-site.css', '/guides.css', '/landing.css', '/landing.js', '/analytics.js',
  '/memory-network.js', '/memory-demo.js', '/guide-handoff.js', '/setup.js', '/favicon.ico', '/social-preview.png', '/recall-receipt.png',
  '/handoff-demo.mp4', '/handoff-poster.jpg', '/memory-benchmark.json', '/memory-benchmark-baseline.json',
]);
// Explicit allowlist. Never map an arbitrary request path to the filesystem.
function staticFiles(extension, type, names) {
  return names.map(name => {
    const file = name + '.' + extension;
    return ['/' + file, [file, type + '; charset=utf-8']];
  });
}
const assets = new Map([
  ['/app', ['index.html', 'text/html; charset=utf-8']],
  ['/connect', ['index.html', 'text/html; charset=utf-8']],
  ['/chatgpt', ['chatgpt.html', 'text/html; charset=utf-8']],
  ...staticFiles('js', 'text/javascript', [
    'account', 'account-client', 'analytics', 'app', 'automatic-memory', 'backup', 'capture-scope', 'capture-ui', 'chatgpt', 'connections', 'crew-setup',
    'discovery', 'email-link', 'files', 'guide-handoff', 'handoff', 'history-archive', 'history-plan',
    'history-read', 'history-review', 'history-ui', 'landing', 'map-layout', 'map-overview', 'memory-demo', 'memory-graph', 'memory-map',
    'memory-network', 'memory-text', 'review-index', 'setup', 'site-tools', 'skill-bundle', 'sources', 'teams',
    'organizer', 'profile-overview', 'profile-search', 'profile-transfer', 'profiles', 'projects', 'skills', 'ui',
  ]),
  ...staticFiles('css', 'text/css', [
    'account', 'guides', 'history', 'landing', 'public-site', 'styles', 'teams',
  ]),
  ...staticFiles('jsonl', 'application/x-ndjson', ['orchard-claude-code', 'orchard-codex']),
  ...staticFiles('json', 'application/json', ['memory-benchmark', 'memory-benchmark-baseline']),
  ['/email-wordmark.png', ['email-wordmark.png', 'image/png']],
  ['/recall-receipt.png', ['recall-receipt.png', 'image/png']],
  ['/handoff-demo.mp4', ['handoff-demo.mp4', 'video/mp4']],
  ['/handoff-poster.jpg', ['handoff-poster.jpg', 'image/jpeg']],
  ['/social-preview.png', ['social-preview.png', 'image/png']],
  ['/favicon.ico', ['favicon.ico', 'image/vnd.microsoft.icon']],
]);

// Safari probes the first two bytes before playing. Other clients can seek by offset.
async function serveDemo(request, response, file) {
  const video = await readFile(new URL(file, root));
  const size = video.length;
  response.setHeader('Accept-Ranges', 'bytes');
  const range = request.method === 'GET' && /^bytes=(\d*)-(\d*)$/u.exec(request.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + size });
      return response.end();
    }
    response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return response.end(video.subarray(start, end + 1));
  }
  response.setHeader('Content-Length', size);
  return response.end(request.method === 'HEAD' ? undefined : video);
}

const accountHeadings = new Map([
  ['/login', 'Welcome back'], ['/signup', 'Create your workspace'], ['/verify-email', 'Check your email'],
  ['/forgot-password', 'Forgot your password?'], ['/reset-password', 'Reset your password'], ['/new-password', 'Choose a password'],
]);
const hostedSessionInput = z.union([
  z.strictObject({ idToken: z.string().min(1).max(3900) }),
  z.strictObject({ refreshToken: z.string().min(1).max(3900) }),
]);
const maxBytes = 32 * 1024;
const approvalLimit = 64 * 1024; // Up to 120 Unicode labels, project IDs and the selection.
const uploadLimit = 4 * 1024 * 1024 + 256 * 1024;
const conversationLimit = 256 * 1024;
const loginInput = z.strictObject({ email, password });
const invitePassword = z.strictObject({ token: secret, password });
const invitationInput = z.strictObject({ email });
const invitationToken = z.strictObject({ token: secret });
const desktopSettings = z.strictObject({ profileId: id.nullable() });
const desktopQuery = searchInput.extend({ limit: z.coerce.number().int().min(1).max(20).default(10) });
const projectApproval = z.strictObject({
  // Cognito subjects are opaque identifiers and can use non-RFC UUID variant bits.
  owner: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u), profileId: id, project: profileInput.shape.name, deadline: z.number().int().safe(),
  modelAutoSave: grantInput.shape.modelAutoSave,
  agents: z.array(z.strictObject({ client: z.enum(['codex', 'claude']), id, hash: z.string().regex(/^[a-f0-9]{64}$/u),
    permission: grantInput.shape.permission, autoSave: grantInput.shape.autoSave })).min(1).max(2),
});
const agentRequestFields = {
  id, hash: z.string().regex(/^[a-f0-9]{64}$/u), deadline: z.number().int().safe(),
  client: z.enum(Object.keys(agentClientNames)), account: email.optional(), session: z.boolean().optional(),
};
const emailStart = z.strictObject({ email, agent: z.strictObject({
  ...agentRequestFields, profile: profileInput.shape.name.optional(), access: grantInput.shape.permission,
  projects: projectCatalog.optional(),
}).refine(validSessionMode, 'A generic assistant needs a temporary session.').optional() });
const agentApproval = z.strictObject({
  ...agentRequestFields, profileId: id, permission: grantInput.shape.permission, requestedProfile: profileInput.shape.name.optional(),
  autoSave: grantInput.shape.autoSave, modelAutoSave: grantInput.shape.modelAutoSave, capture: captureApproval.optional(),
}).refine(validSessionMode, 'A generic assistant needs a temporary session.');
const empty = z.object({});
const listOptions = z.object({
  q: query.optional(),
  kind: kind.optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assert(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue.path[0];
  throw new HttpError(400, field ? `Check ${String(field)}. ${issue.message}` : 'Check the request fields.');
}

async function readBody(request, limit) {
  assert(Number(request.headers['content-length'] ?? 0) <= limit, 413, 'The request is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    assert(size <= limit, 413, 'The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request, limit = maxBytes) {
  assert(request.headers['content-type']?.split(';')[0].trim() === 'application/json', 415, 'Use application/json.');
  const body = await readBody(request, limit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new HttpError(400, 'The request needs valid UTF-8 JSON.');
  }
}

async function readMcp(request) {
  const input = await readJson(request, uploadLimit);
  const name = input?.method === 'tools/call' && input?.params?.name;
  const limit = ['save_file', 'upload_file_chunk'].includes(name) ? uploadLimit
    : ['save_conversation', 'ingest_memory'].includes(name) ? conversationLimit : maxBytes;
  assert(Buffer.byteLength(JSON.stringify(input)) <= limit, 413, 'The request is too large.');
  return input;
}

async function fileRoute(request, response, url, parts, store, user, profileId, origin) {
  const api = library(store, profileId);
  const method = request.method;
  const [, , , collection, resource, version] = parts;
  const query = url.searchParams.get('query') ?? '';
  if (method !== 'GET') assert(request.headers.origin === origin, 403, 'Make changes from your workspace.');
  async function changed(status, action, result) {
    await recordActivity(store, profileId, { action, resourceId: result?.file?.id ?? result?.conversation?.id ?? resource });
    return send(response, status, result);
  }
  if (collection === 'file-uploads') {
    if (parts.length === 4 && method === 'POST') return send(response, 201, await api.beginUpload(await readJson(request)));
    if (parts.length === 5 && method === 'POST') return send(response, 200, await api.uploadChunk(resource, await readJson(request, uploadLimit)));
    if (parts.length === 5 && method === 'DELETE') return send(response, 200, await api.cancelUpload(resource));
    if (parts.length === 6 && version === 'complete' && method === 'POST') {
      return await changed(201, 'file.saved', await api.finishUpload(resource));
    }
  }
  if (parts.length === 4) {
    if (collection === 'file-graph' && method === 'GET') return send(response, 200, await api.graph());
    if (collection === 'file-settings' && ['GET', 'PUT'].includes(method)) {
      return send(response, 200, await api.settings(user.id, method === 'PUT' ? await readJson(request) : undefined));
    }
    if (collection === 'files') {
      if (method === 'GET') return send(response, 200, await api.files(query));
      if (method === 'POST') return await changed(201, 'file.saved', await api.saveFile(await readJson(request, uploadLimit)));
    }
    if (collection === 'conversations') {
      if (method === 'GET') return send(response, 200, await api.conversations(query));
      if (method === 'POST') return await changed(201, 'conversation.saved', await api.saveConversation(await readJson(request, conversationLimit)));
    }
  }
  if (collection === 'files' && parts.length === 5) {
    if (method === 'GET') return send(response, 200, await api.history(resource));
    if (method === 'PATCH') return await changed(200, 'file.linked', await api.link(resource, await readJson(request)));
    if (method === 'DELETE') return await changed(200, 'file.deleted', await api.removeFile(resource));
  }
  if (collection === 'files' && parts.length === 6) {
    if (method === 'GET') return send(response, 200, await api.downloadPart(resource, Number(version), Number(url.searchParams.get('part') ?? 0)));
    if (method === 'POST' && version === 'reindex') return await changed(200, 'file.indexed', await api.reindex(resource, await readJson(request, uploadLimit)));
  }
  if (collection === 'conversations' && parts.length === 5) {
    if (method === 'GET') return send(response, 200, await api.conversation(resource));
    if (method === 'DELETE') return await changed(200, 'conversation.deleted', await api.removeConversation(resource));
  }
  throw new HttpError(404, 'Library route not found.');
}

function send(response, status, data) {
  response.statusCode = status;
  if (data === undefined) return response.end();
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(data));
}

function setHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
}

function validatedHost(request, server, hosted) {
  assert(request.url.startsWith('/') && !request.url.startsWith('//'), 400, 'Invalid request path.');
  const origin = request.headers.origin;
  if (hosted) {
    assert(request.headers.host === new URL(hosted.origin).host
      && request.headers['x-forwarded-proto'] === 'https', 403, 'Use the workspace HTTPS address.');
    assert(!origin || origin === hosted.origin, 403, 'Request origin is not allowed.');
    return hosted.origin;
  }
  // Bind loopback and reject other Host and Origin values, including DNS rebindings.
  const { port } = server.address();
  const allowed = new Set([`${LOCAL_HOST}:${port}`, `localhost:${port}`]);
  const host = request.headers.host;
  assert(allowed.has(host), 403, 'This preview runs on localhost.');
  const expected = `http://${host}`;
  assert(!origin || origin === expected, 403, 'Request origin is not allowed.');
  return expected;
}

function assertAgentAccess(response, access) {
  if (!access) response.setHeader('WWW-Authenticate', 'Bearer realm="memory-dashboard"');
  assert(access, 401, 'A valid agent connection token is required.');
}

async function requireAgentAccess(request, response, store) {
  const value = agentToken(request);
  const hash = value && digest(value);
  const grant = hash && await store.grant(hash, Date.now());
  assertAgentAccess(response, grant);
  return { grant, hash };
}

function queryOptions(url) {
  const { q, ...options } = parse(listOptions, Object.fromEntries(url.searchParams));
  return { ...options, query: q };
}

function browserSession(store, request) {
  const value = browserToken(request);
  return value ? store.session(digest(value), Date.now()) : null;
}

function cookieFor(response, session) {
  response.setHeader('Set-Cookie', sessionCookie(session));
}

async function serveDesktopApi(request, response, url, hosted) {
  const subject = await hosted.agentSubject(request);
  const operation = url.pathname === '/api/agent/profile' ? 'profile'
    : url.pathname === '/api/agent/memories' ? 'search' : 'get';
  // record the scope and outcome without logging memory contents.
  response.once('finish', () => console.info(JSON.stringify({
    event: 'desktop_memory_access', actor: subject, operation, status: response.statusCode,
  })));
  if (!subject) response.setHeader('WWW-Authenticate', 'Bearer realm="Memory Workspace Desktop"');
  assert(subject, 401, 'Sign in using the memrize.ai desktop helper.');
  assert(request.method === 'GET', 405, 'The desktop connection is read-only.');
  const store = hosted.store(subject);
  attributeUsage(subject);
  // resolve the owner and profile on the server for every call.
  const profile = await store.agentProfile();
  assert(profile, 403, 'Share a profile from Agent connections in the workspace first.');
  if (operation === 'profile') return send(response, 200, { profile: desktopProfile.parse(profile) });
  const related = /^\/api\/agent\/memories\/([^/]+)\/related$/u.exec(url.pathname);
  if (related || url.pathname === '/api/agent/project-context') {
    const data = related ? await relatedMemories(store, profile.id, parse(id, related[1]))
      : await projectContext(store, profile.id, parse(desktopQuery, Object.fromEntries(url.searchParams)));
    assert(data, 404, 'Memory not found in the shared profile.');
    assert(await recordGraphResults(store, null, profile.id, data), 403, 'The shared profile changed.');
    return send(response, 200, (related ? relatedOutput : projectOutput).parse({ profile, ...data }));
  }
  if (operation === 'search') {
    const options = parse(desktopQuery, Object.fromEntries(url.searchParams));
    const probe = testLookup(profile.id, 'desktop', options.query);
    const page = probe ? { items: probe } : await store.listMemories(profile.id, { ...options, offset: 0 });
    assert(await recordResults(store, null, profile.id, page.items, probe?.[0]?.id), 403, 'The shared profile changed.');
    return send(response, 200, desktopSearch.parse({ profile, results: page.items }));
  }
  const memoryPath = /^\/api\/agent\/memories\/([^/]+)$/u.exec(url.pathname);
  assert(memoryPath, 404, 'Route not found.');
  const memory = await store.memory(profile.id, parse(id, memoryPath[1]));
  assert(memory, 404, 'Memory not found in the shared profile.');
  assert(await recordOpen(store, null, profile.id, memory), 403, 'The shared profile changed.');
  return send(response, 200, { memory: desktopMemory.parse(memory) });
}

async function serviceToken(request, response, url, hosted) {
  response.setHeader('Pragma', 'no-cache');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return send(response, 405, { error: 'invalid_request' });
  }
  if (url.search || request.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
    return send(response, 400, { error: 'invalid_request' });
  }
  const form = new URLSearchParams((await readBody(request, 1024)).toString('utf8'));
  if (form.size !== 1 || !form.has('grant_type')) return send(response, 400, { error: 'invalid_request' });
  if (form.get('grant_type') !== 'client_credentials') return send(response, 400, { error: 'unsupported_grant_type' });
  const result = await issueAccessToken(hosted, request.headers.authorization);
  if (!result) {
    response.setHeader('WWW-Authenticate', 'Basic realm="Memrize agent"');
    return send(response, 401, { error: 'invalid_client' });
  }
  return send(response, result.error ? 429 : 200, result);
}

async function remoteMcp(request, response, hosted, deviceOnly = false) {
  const bearer = /^Bearer (mz|mzd|mza)_([a-f0-9-]{36})\.([a-f0-9-]{36}\.[\w-]{43})$/iu.exec(request.headers.authorization ?? '');
  if (deviceOnly && bearer?.[1] !== 'mzd') {
    response.setHeader('WWW-Authenticate', 'Bearer realm="memrize.ai devices"');
    throw new HttpError(401, 'Pair this device in memrize.ai.');
  }
  const subject = bearer ? bearer[2] : await hosted.remote.subject(request);
  response.once('finish', () => console.info(JSON.stringify({
    event: 'remote_mcp_access', actor: subject, status: response.statusCode,
  })));
  if (!subject) {
    response.setHeader('WWW-Authenticate', `Bearer resource_metadata="${hosted.origin}${remoteMetadataPath}", scope="openid ${hosted.remote.resource}/connect"`);
  }
  assert(subject, 401, 'Sign in to the workspace through your MCP client.');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return send(response, 405);
  }
  const store = hosted.store(subject);
  const connectionKey = bearer ? bearer[3] : request.headers['x-memory-connection'];
  const authentication = bearer ? { mz: 'token', mzd: 'device', mza: 'access' }[bearer[1].toLowerCase()] : 'oauth';
  const canRead = () => authorizedRemoteConnection(store, connectionKey, authentication);
  const connection = await canRead();
  assert(connection, 403, 'Use an active connection from Agent connections in the workspace.');
  const payload = await readMcp(request);
  attributeUsage(subject, payload?.method === 'tools/call' ? payload.params?.name : undefined);
  return await serveHostedMcp(request, response, payload, store, connection, canRead, hosted.origin);
}

async function remoteConnections(request, response, parts, store, user, remote, now) {
  if (parts.length === 2 && request.method === 'GET') {
    return send(response, 200, { connections: await withCaptureHealth(store, (await store.remoteConnections()).map(publicConnection)) });
  }
  if (parts.length === 2 && request.method === 'POST') {
    const input = parse(remoteConnectionInput, await readJson(request));
    if (input.modelAutoSave) assert(request.headers.origin === new URL(remote.resource).origin, 403, 'Approve auto-save from your workspace.');
    const renewable = input.authentication === 'client_credentials';
    if (renewable) assert(request.headers.origin === new URL(remote.resource).origin, 403, 'Approve renewal from your workspace.');
    assert(await store.profile(user.id, input.profileId), 404, 'Profile not found.');
    const key = token();
    const connection = input.modelAutoSave ? await approveCapture(store, { ...input, hash: digest(key) }, now, now + GRANT_MS)
      : await store.createRemoteConnection(input, digest(key), now, now + GRANT_MS);
    assert(connection, 409, 'Try creating the connection again.');
    if (renewable) return send(response, 201, installation(connection, user.id, key, request.headers.origin));
    return send(response, 201, {
      connection: publicConnection(connection), key: `${input.authentication === 'token' ? 'mz_' + user.id + '.' : ''}${connection.id}.${key}`, setup: { ...remote.setup, reference: setupReference(connection) },
    });
  }
  if (parts.length === 4 && parts[3] === 'renewal' && request.method === 'POST') {
    assert(request.headers.origin === new URL(remote.resource).origin, 403, 'Approve renewal from your workspace.');
    parse(z.strictObject({}), await readJson(request));
    const key = token();
    const connection = await store.enableRenewal(parse(id, parts[2]), digest(key), Date.now());
    assert(connection, 409, 'Choose an active, unpaired bearer connection.');
    return send(response, 201, installation(connection, user.id, key, request.headers.origin));
  }
  if (parts.length === 4 && parts[3] === 'setup' && request.method === 'GET') {
    const connection = await store.remoteConnection(parse(id, parts[2]));
    assert(activeRemoteConnection(connection) && connection.authentication !== 'client_credentials', 404, 'This connection is unavailable.');
    return send(response, 200, { connection: publicConnection(connection), setup: { ...remote.setup, reference: setupReference(connection) } });
  }
  if (parts.length === 4 && parts[3] === 'devices' && request.method === 'POST') {
    assert(request.headers.origin === new URL(remote.resource).origin, 403, 'Approve this device in memrize.ai.');
    const { hash, deadline } = parse(z.strictObject({
      hash: z.string().regex(/^[a-f0-9]{64}$/u), deadline: z.number().int().safe(),
    }), await readJson(request));
    assert(deadline > now && deadline <= now + 6 * 60_000, 410, 'This setup request expired. Run the command again.');
    const connectionId = parse(id, parts[2]);
    assert(activeRemoteConnection(await store.remoteConnection(connectionId)), 404, 'This connection is unavailable.');
    assert(await store.approveDevice(connectionId, hash, now), 409, 'This connection cannot accept another device. Create a new connection for it.');
    return send(response, 204);
  }
  if (parts.length === 3 && request.method === 'DELETE') {
    assert(await store.revokeRemoteConnection(parse(id, parts[2]), now), 404, 'Connection not found.');
    return send(response, 204);
  }
  throw new HttpError(404, 'Connection route not found.');
}

export function createApp(defaultStore, { hosted } = {}) {
  const directSetup = !hosted || Boolean(hosted.remote && hosted.agentSetup);
  let authWindow = 0;
  let authAttempts = 0;
  function limitAuth() {
    const now = Date.now();
    if (now >= authWindow) {
      authWindow = now + 120_000;
      authAttempts = 0;
    }
    authAttempts += 1;
    assert(authAttempts <= 25, 429, 'Too many sign-in attempts. Try again in two minutes.');
  }

  const server = createServer(async (request, response) => {
    setHeaders(response);
    try {
      if (hosted && request.method === 'GET' && request.url === '/health') return send(response, 200, { status: 'ok' });
      const origin = validatedHost(request, server, hosted);
      const url = new URL(request.url, origin);
      const path = url.pathname;
      if (['/app', '/connect'].includes(path) || (!hosted && path === '/')) {
        response.setHeader('Content-Security-Policy', response.getHeader('Content-Security-Policy') + "; img-src 'self' blob:");
      }
      const parts = path.split('/').slice(1);
      const method = request.method;
      const now = Date.now();
      let store = defaultStore;
      let hostedUser;
      if (hosted) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
      if (method === 'GET' && path.startsWith('/ocr/') && await serveOcrAsset(path, response)) return;
      if (await servePublicPage(request, response, path, hosted, origin)) return;
      if (accountHeadings.has(path) || ['/app', '/connect', '/chatgpt', '/email-link'].includes(path) || (!hosted && path === '/')) {
        response.setHeader('X-Robots-Tag', 'noindex');
      }
      if (method === 'GET' && (path === '/skill.py' || ((!hosted || hosted.remote) && ['/connect.py', '/project.py'].includes(path)))) {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return response.end(await agentScript(path.slice(1), origin));
      }
      if (method === 'GET' || method === 'HEAD') {
        if (hosted && ['/download/memeriz.zip', '/download/memrize-kiro-crew.zip'].includes(path)) {
          const filename = parts.at(-1);
          const body = await readFile(new URL(filename, root));
          response.setHeader('Content-Type', 'application/zip');
          response.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
          response.setHeader('Content-Length', body.length);
          return response.end(method === 'HEAD' ? undefined : body);
        }
        const asset = assets.get(!hosted && path === '/' ? '/app' : path);
        if (asset && (!hosted || path !== '/app')) {
          if (hosted?.origin === siteOrigin && hosted.publicSignup && publicAssets.has(path)) {
            response.setHeader('Cache-Control', 'public, max-age=300');
          }
          response.setHeader('Content-Type', asset[1]);
          if (asset[1] === 'video/mp4') return await serveDemo(request, response, asset[0]);
          // The setup prompt is public. Keep account config and the approval
          // itself behind sign-in, including on older hosts without receipts.
          if (method === 'GET' && path === '/connect' && directSetup) {
            const page = await readFile(new URL(asset[0], root), 'utf8');
            return response.end(page.replace('<body>', '<body data-direct-setup>'));
          }
          return response.end(method === 'HEAD' ? undefined : await readFile(new URL(asset[0], root)));
        }
      }
      if (method === 'POST' && ['/api/history-sync', '/api/source-sync'].includes(path)) {
        assert(!request.headers.origin, 403, 'Use the local sync helper.');
        let grant, current;
        if (hosted) {
          const bearer = /^Bearer (mz|mza)_([a-f0-9-]{36})\.([a-f0-9-]{36}\.[\w-]{43})$/u.exec(request.headers.authorization ?? '');
          assert(hosted.remote && bearer, 401, 'Use a file or background connection.');
          store = hosted.store(bearer[2]);
          current = () => authorizedRemoteConnection(store, bearer[3], bearer[1] === 'mz' ? 'token' : 'access');
          grant = await current();
          assert(grant, 403, 'Use an active connection.');
          attributeUsage(bearer[2]);
        } else {
          const access = await requireAgentAccess(request, response, store);
          grant = access.grant;
          current = () => store.grant(access.hash, Date.now());
        }
        const profile = await store.profile(store.userId ?? grant.userId, grant.profileId);
        assert(profile, 403, 'Check the profile.');
        if (path === '/api/source-sync') {
          const result = await syncLinkedSource(store, grant, await readJson(request, 8192), current);
          if (result.changed) await recordActivity(store, profile.id, { action: 'file.synced', resourceId: result.id, connectionId: grant.id });
          return send(response, 200, result);
        }
        return send(response, 200, await historyImport(store, profile, await readJson(request, uploadLimit), grant));
      }
      if (hosted?.remote && hosted.agentSetup && method === 'POST' && path === '/api/crew-setup/status') {
        const { id: requestId, proof } = parse(z.strictObject({ id, proof: secret }), await readJson(request));
        const hash = digest(proof);
        const receipt = await hosted.agentSetup.lookup(requestId, digest('crew:' + hash), now);
        if (!receipt) return send(response, 202, {});
        const grant = await hosted.store(receipt.owner).remoteConnection(requestId);
        assert(grant?.client === 'kiro' && grant.authentication === 'client_credentials' &&
          grant.permission === 'read' && !grant.revokedAt && !grant.autoSave && grant.expiresAt > now &&
          grant.tokenHash === hash, 403, 'This connection is no longer active.');
        return send(response, 200, { owner: receipt.owner, profileId: grant.profileId });
      }
      if ((!hosted || hosted.remote) && method === 'POST' && path === '/api/agent-setup/status') {
        const { id: requestId, proof, account } = parse(z.strictObject({ id, proof: secret, account: email.optional() }), await readJson(request));
        let owner;
        if (hosted) {
          assert(hosted.agentSetup, 404, 'This workspace requires a setup command from Agent connections.');
          const record = await hosted.agentSetup.lookup(requestId, digest(proof), now);
          assert(!record || !account || record.accountHash === digest(account), 409, 'The approving account does not match.');
          owner = record?.owner;
        } else {
          const grant = store.grant(digest('mem_' + proof), now);
          if (grant?.id === requestId) {
            assert(!account || store.userByEmail(account)?.id === grant.userId, 409, 'The approving account does not match.');
            owner = grant.userId;
          }
        }
        return owner ? send(response, 200, { owner }) : send(response, 202, {});
      }
      if (hosted) {
        if (hosted.remote && method === 'GET' && path === remoteMetadataPath) {
          return send(response, 200, {
            resource: hosted.remote.resource, authorization_servers: [hosted.remote.issuer],
            scopes_supported: ['openid', `${hosted.remote.resource}/connect`], bearer_methods_supported: ['header'],
          });
        }
        if (hosted.remote && path === '/oauth/token') return await serviceToken(request, response, url, hosted);
        if (hosted.remote && path === remoteMcpPath + '/device') return await remoteMcp(request, response, hosted, true);
        if (hosted.remote && path === remoteMcpPath) return await remoteMcp(request, response, hosted);
        if (method === 'GET' && path === '/.well-known/memory-workspace') {
          assert(hosted.desktopSignIn, 404, 'Desktop sign-in is unavailable.');
          return send(response, 200, hosted.desktopSignIn);
        }
        if (hosted.desktopEnabled && parts[0] === 'api' && parts[1] === 'agent') {
          return await serveDesktopApi(request, response, url, hosted);
        }
        if (hosted.emailLinks && method === 'POST' && ['/api/auth/email/start', '/api/auth/email/finish'].includes(path)) {
          assert(request.headers.origin === origin, 403, 'Use the workspace sign-in page.');
          const ip = request.headers['x-memory-source-ip'] || 'unknown';
          if (path.endsWith('/start')) {
            const { email: address, agent } = parse(emailStart, await readJson(request, approvalLimit));
            if (agent) {
              assert(hosted.agentSetup, 404, 'Agent setup is unavailable in this workspace.');
              assert(agent.deadline > now && agent.deadline <= now + 16 * 60_000, 410, 'The setup link expired. Run setup again in your agent.');
              assert(!agent.account || agent.account === address, 400, 'Use the email address requested by your agent.');
            }
            await hosted.emailLinks.start(address, ip, agent);
            return send(response, 202);
          }
          const data = parse(z.strictObject({ email, code: z.string().regex(/^[0-9]{6,8}$/u), agentId: id.optional() }), await readJson(request));
          const current = await hosted.user(request, response);
          assert(!current || current.email.toLowerCase() === data.email, 409, 'Sign out of your current account, then reopen this email link.');
          const { cookie, agent, expiredAgentId } = await hosted.emailLinks.finish(data.email, data.code, ip, data.agentId);
          response.setHeader('Set-Cookie', cookie);
          if (expiredAgentId) return send(response, 200, { expiredAgentId });
          return agent ? send(response, 200, { agent }) : send(response, 204);
        }
        if (method === 'GET' && (accountHeadings.has(path) || (hosted.emailLinks && path === '/email-link'))) {
          assert(path !== '/signup' || hosted.publicSignup, 404, 'Public signup is closed.');
          if ((path === '/login' || path === '/signup') && await hosted.user(request, response)) {
            response.writeHead(303, { Location: '/app' });
            return response.end();
          }
          if (hosted.emailLinks && path !== '/new-password') {
            response.setHeader('Content-Type', 'text/html; charset=utf-8');
            response.setHeader('Referrer-Policy', 'no-referrer');
            return response.end(await readFile(new URL('email-link.html', root)));
          }
          const { clientId, endpoint } = hosted.browserClient;
          const markup = await readFile(new URL('account.html', root), 'utf8');
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.setHeader('Referrer-Policy', 'same-origin');
          response.setHeader('Content-Security-Policy', `${response.getHeader('Content-Security-Policy')}; connect-src 'self' ${endpoint}`);
          return response.end(markup.replaceAll('{{heading}}', accountHeadings.get(path))
            .replace('{{client}}', clientId).replace('{{endpoint}}', endpoint).replace('{{signup}}', String(hosted.publicSignup)));
        }
        if (method === 'GET' && path === '/auth/managed') return hosted.signIn(response);
        if (method === 'POST' && path === '/api/auth/session') {
          assert(request.headers.origin === origin, 403, 'Use the workspace sign-in page.');
          const credentials = parse(hostedSessionInput, await readJson(request));
          const cookie = credentials.refreshToken ? await hosted.sessionFromRefresh(credentials.refreshToken)
            : await hosted.sessionCookieFor(credentials.idToken);
          assert(cookie, 401, 'Sign in with a verified workspace account.');
          response.setHeader('Set-Cookie', cookie);
          return send(response, 204);
        }
        if (method === 'GET' && path === '/auth/callback') return await hosted.finishSignIn(request, response, url);
        if (method === 'POST' && path === '/api/auth/logout') {
          parse(empty, await readJson(request));
          assert(request.headers.origin === origin, 403, 'Sign out from your workspace.');
          await hosted.signOut(request, response);
          return send(response, 200, { logoutUrl: hosted.logoutUrl });
        }
        hostedUser = await hosted.user(request, response);
        if (!hostedUser && method === 'GET' && path === '/app') {
          response.writeHead(303, { Location: '/login' });
          return response.end();
        }
        if (!hostedUser) response.setHeader('WWW-Authenticate', 'Workspace realm="Memory Workspace"');
        assert(hostedUser, 401, 'Sign in to continue.');
        if (method === 'POST' && path === '/api/invitations') {
          assert(hostedUser.role === 'admin', 403, 'An administrator can invite users.');
          const input = parse(invitationInput, await readJson(request));
          assert(await hosted.invite(input.email), 409, 'This account already exists.');
          return send(response, 201, { invited: true });
        }
        assert(path !== '/mcp' && parts[1] !== 'agent' && parts[1] !== 'invitations'
          && !parts.includes('connections'), 404, 'Route not found.');
        store = hosted.store(hostedUser.id);
        attributeUsage(hostedUser.id);
      }
      if (method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        const body = await readFile(new URL(file, root));
        response.setHeader('Content-Type', type);
        return response.end(body);
      }
      if (method === 'GET' && path === '/health') return send(response, 200, { status: 'ok' });
      if (method === 'GET' && path === '/api/config') return send(response, 200, {
        directSetup,
        capture: captureAvailable(store), captureModel: modelName(captureModel()),
        files: Boolean(store?.db || store?.fileStorage),
        hosted: Boolean(hosted), skills: Boolean(store?.skills), desktop: Boolean(hosted?.desktopEnabled), remote: Boolean(hosted?.remote),
      });
      if (path === '/mcp') {
        const { grant, hash } = await requireAgentAccess(request, response, store);
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST');
          return send(response, 405);
        }
        const payload = await readMcp(request);
        return await serveMcp(request, response, payload, store, grant, hash, origin);
      }
      if (parts[0] === 'api' && parts[1] === 'agent' && parts[2] === 'memories') {
        const { grant, hash } = await requireAgentAccess(request, response, store);
        if (method === 'GET' && parts.length === 3) {
          const options = queryOptions(url);
          const probe = testLookup(grant.profileId, grant.id, options.query);
          const page = probe ? { items: probe, nextOffset: null } : await store.listMemories(grant.profileId, options);
          assertAgentAccess(response, await recordResults(store, grant.id, grant.profileId, page.items,
            probe?.[0]?.id));
          return send(response, 200, { ...page, profile: { id: grant.profileId, name: grant.profileName } });
        }
        if (method === 'GET' && parts.length === 4) {
          const memory = await store.memory(grant.profileId, parse(id, parts[3]));
          assert(memory, 404, 'Memory not found.');
          assertAgentAccess(response, await recordOpen(store, grant.id, grant.profileId, memory));
          return send(response, 200, { memory });
        }
        if (method === 'POST' && parts.length === 3) {
          assert(['write', 'edit'].includes(grant.permission), 403, 'This connection has read access.');
          const input = parse(memoryInput, await readJson(request));
          const memory = await store.createAgentMemory(hash, input);
          assertAgentAccess(response, memory);
          return send(response, 201, { memory });
        }
        throw new HttpError(404, 'This agent route does not exist.');
      }
      if (!hosted && method === 'POST' && path === '/api/invitations/lookup') {
        const input = parse(invitationToken, await readJson(request));
        const found = store.lookupInvite(digest(input.token), now);
        assert(found, 404, 'This invitation is invalid, expired, or already used.');
        return send(response, 200, { email: found.email });
      }
      if (!hosted && method === 'POST' && path === '/api/invitations/accept') {
        limitAuth();
        const input = parse(invitePassword, await readJson(request));
        const hash = digest(input.token);
        assert(store.lookupInvite(hash, now), 404, 'This invitation is invalid, expired, or already used.');
        const session = token();
        const passwordHash = await hashPassword(input.password);
        const acceptedAt = Date.now();
        const user = store.acceptInvite(hash, passwordHash, digest(session), acceptedAt, acceptedAt + SESSION_SECONDS * 1000);
        assert(user, 409, 'This invitation is invalid, expired, or already used.');
        const prior = browserToken(request);
        if (prior) store.deleteSession(digest(prior));
        cookieFor(response, session);
        return send(response, 201, { user });
      }
      if (!hosted && method === 'POST' && path === '/api/auth/login') {
        limitAuth();
        const input = parse(loginInput, await readJson(request));
        const account = store.userByEmail(input.email);
        assert(await verifyPassword(input.password, account?.passwordHash), 401, 'Email or password is incorrect.');
        const session = token();
        const prior = browserToken(request);
        if (prior) store.deleteSession(digest(prior));
        const { id, email, role } = account;
        store.addSession(id, digest(session), Date.now() + SESSION_SECONDS * 1000);
        cookieFor(response, session);
        return send(response, 200, { user: { id, email, role } });
      }
      if (!hosted && method === 'POST' && path === '/api/auth/logout') {
        parse(empty, await readJson(request));
        const session = browserToken(request);
        if (session) store.deleteSession(digest(session));
        response.setHeader('Set-Cookie', sessionCookie('', 0));
        return send(response, 204);
      }
      assert(parts[0] === 'api', 404, 'Page not found.');
      const user = hosted ? hostedUser : browserSession(store, request);
      assert(user, 401, 'Sign in to continue.');
      if (parts[1] === 'teams') {
        if (method !== 'GET') assert(request.headers.origin === origin, 403, 'Make changes from your workspace.');
        const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readJson(request) : undefined;
        return send(response, 200, await teamRequest(store, user, method, parts.slice(2), body));
      }
      if (hosted?.remote && hosted.agentSetup && method === 'POST' && path === '/api/crew-setup/approve') {
        assert(request.headers.origin === origin, 403, 'Approve from your workspace.');
        const input = parse(z.strictObject({ id, profileId: id, hash: agentRequestFields.hash,
          deadline: agentRequestFields.deadline }), await readJson(request));
        assert(input.deadline > now && input.deadline <= now + 16 * 60000, 410, 'This request expired. Start again in Crew.');
        assert(await store.profile(user.id, input.profileId), 403, 'Choose an available profile.');
        const receipt = hosted.agentSetup.write(input.id, digest('crew:' + input.hash), user.id,
          digest(user.email.toLowerCase()), input.deadline);
        const grant = { profileId: input.profileId, label: 'Kiro Crew', client: 'kiro',
          authentication: 'client_credentials', permission: 'read', autoSave: false };
        assert(await store.createRemoteConnection(grant, input.hash, now, now + GRANT_MS, input.id, receipt),
          409, 'Already approved. Return to Crew to finish.');
        return send(response, 204);
      }
      if ((!hosted || hosted.remote) && method === 'POST' && path === '/api/agent-setup/approve') {
        assert(request.headers.origin === origin, 403, 'Approve from your workspace.');
        const input = parse(agentApproval, await readJson(request, approvalLimit));
        assert(input.deadline > now && input.deadline <= now + 16 * 60_000, 410, 'The setup link expired. Run setup again in your agent.');
        const profile = await store.profile(user.id, input.profileId);
        assert(profile && (!input.account || input.account === user.email.toLowerCase()) &&
          (!input.requestedProfile || input.requestedProfile.toLowerCase() === profile.name.toLowerCase()), 403, 'Choose the requested account and profile.');
        const label = agentClientNames[input.client] + (input.session ? ' session · ' : ' · ') + profile.name;
        const expiresAt = now + (input.session ? 60 * 60_000 : GRANT_MS);
        const grant = { ...input, label, authentication: 'token' };
        if (hosted) assert(hosted.agentSetup, 404, 'This workspace requires a setup command from Agent connections.');
        const receipt = hosted?.agentSetup.write(input.id, input.hash, user.id, digest(user.email.toLowerCase()), input.deadline);
        if (input.capture || input.modelAutoSave) {
          await approveCapture(store, grant, now, expiresAt, receipt);
          return send(response, 204);
        }
        if (hosted) {
          assert(await store.createRemoteConnection(grant, input.hash, now, expiresAt, input.id, receipt),
            409, 'This request was already approved. Return to your agent.');
        } else {
          assert(store.createProjectGrants(profile.id, [grant], now, expiresAt), 409, 'This request was already approved. Return to your agent.');
        }
        return send(response, 204);
      }
      if ((!hosted || hosted.remote) && method === 'POST' && path === '/api/project-approval') {
        assert(request.headers.origin === origin, 403, 'Approve from your workspace.');
        const { owner, profileId, project, deadline, agents, modelAutoSave } = parse(projectApproval, await readJson(request));
        assert(owner === user.id && await store.profile(user.id, profileId), 403, 'Choose a profile in this account.');
        assert(deadline > now && deadline <= now + 360_000, 410, 'Run setup again to get a fresh request.');
        for (const key of ['client', 'id', 'hash']) {
          assert(new Set(agents.map(agent => agent[key])).size === agents.length, 400, 'Duplicate agent in request.');
        }
        const grants = agents.map(agent => ({ ...agent, label: (agent.client === 'codex' ? 'Codex' : 'Claude Code') + ' · ' + project }));
        if (modelAutoSave) await approveProjectSaves(store, profileId, grants, now, now + GRANT_MS);
        else assert(await store.createProjectGrants(profileId, grants, now, now + GRANT_MS), 409, 'This request was already used. Check your terminal.');
        return send(response, 204);
      }
      if (method === 'PATCH' && parts.length === 3 && parts[1] === (hosted?.remote ? 'remote-connections' : 'connections')) {
        assert(request.headers.origin === origin, 403, 'Update access from your workspace.');
        const { autoSave } = parse(z.strictObject({ autoSave: z.boolean() }), await readJson(request));
        const connectionId = parse(id, parts[2]);
        const current = hosted ? await store.remoteConnection(connectionId) : store.grants(user.id).find(g => g.id === connectionId);
        assert(current?.client !== 'kiro', 409, 'Kiro Crew can only look up memories.');
        assert(!current?.managedCapture, 409, 'Use capture settings to pause or resume this connection.');
        assert(await store.setAutoSave(user.id, connectionId, autoSave, now), 409, 'Choose an active connection with write access.');
        return send(response, 200, { autoSave });
      }
      if (hosted?.remote && parts[1] === 'remote-connections') {
        return await remoteConnections(request, response, parts, store, user, hosted.remote, now);
      }
      if (hosted?.desktopEnabled && path === '/api/desktop') {
        if (method === 'GET') return send(response, 200, { profile: await store.agentProfile() });
        if (method === 'PUT') {
          const { profileId } = parse(desktopSettings, await readJson(request));
          if (profileId) assert(await store.profile(user.id, profileId), 404, 'Profile not found.');
          await store.setAgentProfile(profileId);
          return send(response, 204);
        }
      }
      if (method === 'GET' && path === '/api/session') return send(response, 200, { user });
      if (method === 'POST' && path === '/api/onboarding/dismiss') {
        parse(empty, await readJson(request));
        await store.dismissAgentSetup(user.id);
        return send(response, 204);
      }
      if (method === 'GET' && path === '/api/profiles') {
        if (hosted) await store.ensureProfiles();
        const [profiles, agentSetupPending] = await Promise.all([store.profiles(user.id), store.agentSetupPending(user.id)]);
        return send(response, 200, { agentSetupPending,
          profiles: url.searchParams.get('capture') === '1' ? await withCaptureDefaults(store, profiles) : profiles });
      }
      if (method === 'GET' && path === '/api/profile-settings') {
        return send(response, 200, { profiles: await store.profiles(user.id, true) });
      }
      if (method === 'POST' && parts[1] === 'profile-settings' && parts.length === 3) {
        assert(request.headers.origin === origin, 403, 'Manage profiles from your workspace.');
        const input = parse(profileAction, await readJson(request));
        return send(response, 200, await manageProfile(store, user.id, parse(id, parts[2]), input));
      }
      if (method === 'POST' && path === '/api/profiles') {
        const { name } = parse(profileInput, await readJson(request));
        const profile = await store.createProfile(user.id, name, now);
        assert(profile, 409, 'A profile with that name already exists.');
        return send(response, 201, { profile });
      }
      if (!hosted && method === 'POST' && path === '/api/invitations') {
        assert(user.role === 'admin', 403, 'An administrator can invite users.');
        const { email } = parse(invitationInput, await readJson(request));
        const value = token();
        const expiresAt = now + INVITE_MS;
        assert(store.invite(email, digest(value), now, expiresAt), 409, 'This account already exists.');
        return send(response, 201, { url: `${origin}/#invite=${value}`, expiresAt });
      }
      if (method === 'GET' && path === '/api/connections') return send(response, 200, { connections: await withCaptureHealth(store, await store.grants(user.id)) });
      if (method === 'DELETE' && parts[1] === 'connections' && parts.length === 3) {
        assert(await store.revokeGrant(user.id, parse(id, parts[2])), 404, 'Connection not found.');
        return send(response, 204);
      }
      if (parts[1] === 'profiles' && parts.length >= 4) {
        const profileId = parse(id, parts[2]);
        const profile = await store.profile(user.id, profileId, parts[3] === 'agent-access');
        assert(profile, 404, 'Profile not found.');
        if (parts.length === 5 && parts[3] === 'capture' && ['GET', 'PATCH'].includes(method)) {
          const connectionId = parse(id, parts[4]);
          if (method === 'PATCH') assert(request.headers.origin === origin, 403, 'Manage capture from your workspace.');
          const change = method === 'PATCH' ? parse(captureChange, await readJson(request)) : undefined;
          return send(response, 200, await ownerCapture(store, user.id, profileId, connectionId, change));
        }
        if (parts[3] === 'projects' && parts.length === 4 && method === 'POST') {
          assert(request.headers.origin === origin, 403, 'Create a project from the workspace.');
          const { name, aliases, description } = parse(projectCreate, await readJson(request));
          for (const label of [name, ...aliases]) {
            assert(await namedProject(store, profileId, label) === undefined,
              409, 'A project already uses this name or alias.');
          }
          const projectId = captureId(profileId, { subject: projectSubject(name) });
          assert(!await store.memory(profileId, projectId), 409, 'This name is already in use. Check archived projects.');
          const body = (aliases.length ? 'Aliases · ' + aliases.join(', ') + ' ·\n' : '') + description;
          const memory = await store.createMemory(profileId, { title: 'Project · ' + name, kind: 'Fact', body },
            'user', user.email, now, projectId);
          assert(memory, 409, 'This project was just created. Refresh the project list.');
          await recordActivity(store, profileId, { action: 'memory.created', resourceId: projectId });
          return send(response, 201, { projectId });
        }
        if (parts[3] === 'projects' && method === 'GET' && [4, 5].includes(parts.length)) {
          const offset = parse(z.coerce.number().int().nonnegative(), url.searchParams.get('offset') ?? 0);
          if (parts.length === 4) return send(response, 200, await listProjects(store, profileId, { offset }));
          const projectId = parse(id, parts[4]);
          if (url.searchParams.has('query')) {
            const term = parse(query, url.searchParams.get('query'));
            return send(response, 200, await searchNotes(store, profileId, { projectId, query: term, limit: 20 }));
          }
          const since = url.searchParams.has('since') ? parse(z.coerce.number().int().nonnegative(), url.searchParams.get('since')) : undefined;
          const brief = await projectBrief(store, profileId, { projectId, since, offset }, true);
          assert(brief, 404, 'This project is unavailable.');
          return send(response, 200, brief);
        }
        if (parts.length === 4 && parts[3] === 'overview' && method === 'GET') {
          return send(response, 200, await readOverview(store, profileId));
        }
        if (parts.length === 4 && parts[3] === 'organizer') {
          if (method === 'GET') return send(response, 200, await organizer(store, profileId));
          if (method === 'POST') {
            assert(request.headers.origin === origin, 403, 'Manage the organizer from your workspace.');
            return send(response, 200, await organizer(store, profileId, await readJson(request)));
          }
        }
        if (parts.length === 4 && parts[3] === 'history-import' && method === 'POST') {
          assert(request.headers.origin === origin, 403, 'Import from your workspace.');
          return send(response, 200, await historyImport(store, profile, await readJson(request, uploadLimit)));
        }
        if (parts.length === 4 && parts[3] === 'trash') {
          if (method === 'GET') return send(response, 200, await listTrash(store, profileId));
          if (method === 'POST') {
            assert(request.headers.origin === origin, 403, 'Manage trash from your workspace.');
            return send(response, 200, await changeTrash(store, profileId, parse(trashAction, await readJson(request))));
          }
        }
        if (parts.length === 4 && parts[3] === 'sources') {
          if (method === 'GET') return send(response, 200, await sources(store, profileId));
          if (method === 'POST') {
            assert(request.headers.origin === origin, 403, 'Sync from your workspace.');
            const result = await syncSource(store, profileId, await readJson(request));
            if (result.changed) await recordActivity(store, profileId, { action: 'file.synced', resourceId: result.id });
            return send(response, 200, result);
          }
        }
        if (parts.length === 4 && method === 'GET' && parts[3] === 'read-history') {
          return send(response, 200, await readHistory(store, profileId));
        }
        if (parts.length === 4 && parts[3] === 'review') {
          if (method === 'GET') {
            if (url.searchParams.has('scan')) {
              const after = url.searchParams.get('after');
              return send(response, 200, await reviewPage(store, profileId, after && parse(id, after)));
            }
            const { offset } = parse(listOptions, Object.fromEntries(url.searchParams));
            const quick = url.searchParams.has('quick');
            if (quick) await pruneTrash(store, profileId);
            return send(response, 200, await reviewQueue(store, profileId, offset, quick));
          }
          if (method === 'POST') {
            assert(request.headers.origin === origin, 403, 'Review from your workspace.');
            const input = parse(reviewInput, await readJson(request));
            const result = await approveReview(store, profileId, input);
            assert(result.ok, result.code, result.error);
            await recordActivity(store, profileId, { action: 'review.' + input.action, resourceId: input.from });
            return send(response, 200, result);
          }
        }
        if (parts.length === 4 && parts[3] === 'backup' && method === 'POST') {
          assert(request.headers.origin === origin, 403, 'Manage backups from your workspace.');
          return send(response, 200, await backupRoute(store, user, profile, await readJson(request, 4 * 1024 * 1024)));
        }
        if (parts.length === 4 && parts[3] === 'search' && method === 'GET') {
          const input = parse(desktopQuery.extend({ resourcesOnly: z.literal('1').optional() }), Object.fromEntries(url.searchParams));
          return send(response, 200, await searchWorkspace(store, profile, input));
        }
        if (['files', 'file-uploads', 'conversations', 'file-graph', 'file-settings'].includes(parts[3])) {
          return await fileRoute(request, response, url, parts, store, user, profileId, origin);
        }
        if (parts[3] === 'skills' && store.skills) {
          if (parts.length === 4 && method === 'GET') {
            return send(response, 200, { skills: await store.skills.list(user.id, profileId, { details: url.searchParams.get('details') === '1' }) });
          }
          if (parts.length === 4 && method === 'POST') {
            const bundle = parse(publishableSkill, await readJson(request, 300 * 1024));
            return send(response, 201, await store.skills.publish(user.id, profileId, bundle));
          }
          if (parts.length === 6 && method === 'GET') {
            const bundle = await store.skills.get(user.id, profileId, parse(skillName, parts[4]), parse(skillVersion, parts[5]));
            assert(bundle, 404, 'Skill version not found.');
            return send(response, 200, bundle);
          }
        }
        if (parts.length === 4 && parts[3] === 'memory-activity' && method === 'GET') {
          return send(response, 200, await recentChanges(store, profileId, { limit: 24 }));
        }
        if (parts[3] === 'auto-save' && method === 'POST') {
          assert(request.headers.origin === origin, 403, 'Use the connected workspace tab.');
          if (parts.length === 4) {
            const { statement } = parse(z.strictObject({ statement: z.string().min(1).max(160) }), await readJson(request));
            const result = await submitAutoSave(store, profileId, statement);
            assert(result, 409, 'The profile changed. Try again.');
            return send(response, 200, result);
          }
          if (parts.length === 6 && parts[5] === 'undo') {
            const { receipt } = parse(z.strictObject({ receipt: id }), await readJson(request));
            assert(await store.undoCapture(profileId, parse(id, parts[4]), receipt), 409, 'This memory was edited or removed. Open it to review.');
            return send(response, 200, { undone: true });
          }
        }
        if (parts.length === 4 && parts[3] === 'chatgpt-share' && method === 'POST') {
          assert(request.headers.origin === origin, 403, 'Share from your workspace tab.');
          const { modelAutoSave } = parse(z.strictObject({ modelAutoSave: grantInput.shape.modelAutoSave }), await readJson(request));
          if (modelAutoSave) await approveTabSaves(store, user.id, profileId, now);
          else assert(await store.recordChatGPTShare(user.id, profileId, now), 409, 'Try sharing the profile again.');
          return send(response, 200, { shared: true });
        }
        if (parts.length === 4 && parts[3] === 'agent-access' && method === 'GET') {
          const grants = hosted ? (hosted.remote ? (await store.remoteConnections()).map(publicConnection) : []) : await store.grants(user.id);
          const scoped = grants.filter(g => g.profileId === profileId && g.revokedAt == null);
          const connections = scoped.filter(g => connectionLifetime(g, now) !== 'expired');
          const share = profile.chatgptShare;
          if (share) connections.push({ id: 'chatgpt', label: 'ChatGPT', profileId, ...share });
          const desktop = hosted?.desktopEnabled && await store.agentProfile();
          if (desktop?.id === profileId) connections.push({ label: 'Desktop helper', permission: 'read', id: 'desktop',
            lastSearchAt: desktop.lastSearchAt, sampleSearchId: desktop.sampleSearchId, sampleSearchAt: desktop.sampleSearchAt, lastLookupAt: desktop.lastLookupAt, lastLookupId: desktop.lastLookupId });
          if (url.searchParams.has('receipt')) {
            await attachReceipts(store, profileId, connections, parse(id, url.searchParams.get('receipt')));
          }
          if (!url.searchParams.has('health')) return send(response, 200, { connections });
          // A prior tab share is a receipt, never evidence of a live client.
          const active = connections.filter(c => c.id !== 'chatgpt');
          const expired = scoped.filter(g => g.managedCapture && connectionLifetime(g, now) === 'expired')
            .sort((a, b) => b.expiresAt - a.expiresAt)[0];
          return send(response, 200, { connections: await withCaptureHealth(store, active),
            ...(share && { lastSharedAt: share.sharedAt }),
            ...(expired && !active.some(g => g.managedCapture) && { expiredSyncAt: expired.expiresAt }) });
        }
        if (parts.length === 4 && parts[3] === 'recall-sample' && method === 'POST') {
          const { connectionId } = parse(z.strictObject({ connectionId: z.union([id, z.literal('desktop'), z.literal('chatgpt')]) }),
            await readJson(request));
          return send(response, 200, recallChallenge(profileId, connectionId, now));
        }
        if (parts[3] === 'import-markdown' && parts.length === 4 && method === 'POST') {
          const note = parse(markdownNoteInput, await readJson(request));
          return send(response, 200, { status: await importMarkdownNote(store, profileId, note, user.email, now) });
        }
        if (parts[3] === 'import' && parts.length === 4 && method === 'POST') {
          const { memories, preview, mapping } = parse(z.strictObject({ preview: z.boolean(), mapping: z.boolean().optional(), memories: z.array(memoryInput).min(1).max(25) }),
            await readJson(request, 512 * 1024));
          const unique = [...new Map(memories.map(item => [contentKey(item), item])).values()];
          const added = await store.importMemories(profileId, unique, preview, user.email, now);
          assert(added !== null, 409, 'Another import is in progress. Retry this file.');
          const ids = mapping && !preview ? await store.importMapping(profileId, memories) : undefined;
          return send(response, 200, { added, skipped: memories.length - added, ids });
        }
        if (parts[3] === 'relationships' && parts[4] === 'import' && parts.length === 5 && method === 'POST') {
          return send(response, 200, await importGraph(store, profileId, parse(graphImport, await readJson(request))));
        }
        if (parts[3] === 'project-context' && parts.length === 4 && method === 'GET') {
          const result = await projectContext(store, profileId, parse(desktopQuery, Object.fromEntries(url.searchParams)));
          if (request.headers['x-memrize-client'] === 'chatgpt') await recordGraphResults(store, 'chatgpt', profileId, result);
          return send(response, 200, projectOutput.parse({ profile, ...result }));
        }
        if (parts[3] === 'memories' && parts.length === 6 && parts[5] === 'related') {
          const memoryId = parse(id, parts[4]);
          if (method === 'GET') {
            const data = await relatedMemories(store, profileId, memoryId);
            assert(data, 404, 'Memory not found.');
            if (request.headers['x-memrize-client'] === 'chatgpt') await recordGraphResults(store, 'chatgpt', profileId, data);
            return send(response, 200, neighborhood.parse(data));
          }
          if (method === 'POST') {
            const result = await changeGraph(store, profileId, memoryId, parse(graphAction, await readJson(request)));
            assert(result.ok, result.code, result.error);
            if (!result.unchanged) await recordActivity(store, profileId, { action: 'memory.relationship', resourceId: memoryId });
            return send(response, 200, result);
          }
        }
        if (parts[3] === 'memories' && parts.length === 6 && parts[5] === 'history') {
          const memoryId = parse(id, parts[4]);
          const versions = await store.history(profileId, memoryId);
          assert(versions, 404, 'Memory not found.');
          if (method === 'GET') return send(response, 200, { versions });
          if (method === 'POST') {
            const version = z.number().int().positive();
            const input = parse(z.strictObject({ version, restore: version }), await readJson(request));
            assert(versions[0].version === input.version, 409, 'This memory changed. Reopen history before restoring.');
            const previous = versions.slice(1).find(row => row.version === input.restore);
            assert(previous, 404, 'That earlier version is unavailable.');
            const { body, title, kind } = previous;
            const memory = await store.editMemory(profileId, memoryId, { body, title, kind, version: input.version }, now, user.email);
            assert(memory, 409, 'This memory changed. Reopen history before restoring.');
            return send(response, 200, { memory });
          }
        }
        if (parts[3] === 'graph' && parts.length === 4 && method === 'GET') {
          const cursor = url.searchParams.get('after');
          return send(response, 200, await projectPage(store, profileId, await store.graphPage(profileId, cursor && parse(id, cursor))));
        }
        if (parts[3] === 'export' && parts.length === 4 && method === 'GET') {
          const cursor = url.searchParams.get('after');
          return send(response, 200, await projectPage(store, profileId, await store.exportPage(profileId, cursor && parse(id, cursor))));
        }
        if (parts[3] === 'connections' && parts.length === 4 && method === 'POST') {
          const input = parse(grantInput, await readJson(request));
          if (input.modelAutoSave) assert(request.headers.origin === origin, 403, 'Approve auto-save from your workspace.');
          const value = `mem_${token()}`;
          const grant = input.modelAutoSave ? await approveCapture(store, { ...input, profileId, hash: digest(value) }, now, now + GRANT_MS)
            : await store.createGrant(profileId, input, digest(value), now, now + GRANT_MS);
          return send(response, 201, { connection: grant, token: value, mcpUrl: `${origin}/mcp` });
        }
        const siteRead = parts[3] === 'chatgpt-memories' && method === 'GET' && request.headers['x-memrize-client'] === 'chatgpt';
        if ((parts[3] === 'memories' || siteRead) && parts.length === 4) {
          if (method === 'GET') {
            const options = queryOptions(url);
            const includeLinks = !siteRead && url.searchParams.get('links') === '1';
            const probe = siteRead ? testLookup(profileId, 'chatgpt', options.query) : undefined;
            const page = probe ? { items: probe, nextOffset: null }
              : await store.listMemories(profileId, { ...options, includeEditor: true, includeLinks });
            if (includeLinks) await projectPage(store, profileId, page);
            const found = probe?.[0]?.id;
            if (siteRead) await recordResults(store, 'chatgpt', profileId, page.items, found);
            return send(response, 200, page);
          }
          if (method === 'POST') {
            const input = parse(memoryInput, await readJson(request));
            const memory = await store.createMemory(profileId, input, 'user', user.email, now);
            await recordActivity(store, profileId, { action: 'memory.created', resourceId: memory.id });
            return send(response, 201, { memory });
          }
        }
        if ((parts[3] === 'memories' || siteRead) && parts.length === 5) {
          const memoryId = parse(id, parts[4]);
          const memory = await store.memory(profileId, memoryId, true);
          assert(memory, 404, 'Memory not found.');
          if (method === 'GET') {
            if (siteRead) await recordOpen(store, 'chatgpt', profileId, memory);
            const correction = !siteRead && url.searchParams.has('actions') && await correctionFor(store, profileId, memory);
            return send(response, 200, { memory, ...(correction && { correction }) });
          }
          if (method === 'PATCH') {
            const edited = await store.editMemory(profileId, memoryId, parse(editInput, await readJson(request)), now, user.email);
            assert(edited, 409, 'This memory changed. Reopen it before saving.');
            await recordActivity(store, profileId, { action: 'memory.edited', resourceId: memoryId });
            return send(response, 200, { memory: edited });
          }
          if (method === 'DELETE') {
            assert(request.headers.origin === origin, 403, 'Delete from your workspace.');
            const expected = parse(deletion, await readJson(request));
            if (expected.previous) {
              const correction = await correctionFor(store, profileId, memory);
              assert(correction?.previous?.id === expected.previous.id, 409, 'This update changed. Reopen the memory.');
            }
            const result = await removeMemory(store, profileId, memoryId, expected);
            await recordActivity(store, profileId, { action: 'memory.deleted', resourceId: memoryId });
            return result ? send(response, 200, result) : send(response, 204);
          }
        }
      }
      throw new HttpError(404, 'Route not found.');
    } catch (error) {
      if (response.headersSent) return response.end();
      if (error instanceof HttpError || error instanceof EmailLinkError || error instanceof FileError || error instanceof TeamError) {
        return send(response, error.status, { error: error.message });
      }
      // Log the exception type without parameters, credentials, or memory text.
      console.error(`Request failed (${error.name})`);
      return send(response, 500, { error: 'Something went wrong. Try again.' });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
