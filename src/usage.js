import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// Shared SDK clients and concurrent promises must never mix two accounts.
// Only the gateway opens a scope. Background jobs and local mode have none.
const requests = new AsyncLocalStorage();
const collections = new Set(['history-import', 'organizer', 'search', 'review', 'files', 'file-uploads', 'conversations', 'graph',
  'file-graph', 'backup', 'read-history', 'trash', 'sources', 'skills', 'project-context', 'memories', 'chatgpt-memories']);
const tools = new Set(['search_memory', 'search_workspace', 'get_project_context', 'get_related_memories',
  'get_memory', 'remember', 'ingest_memory', 'edit_memory', 'auto_save_memory', 'search_files', 'search_conversations',
  'get_conversation', 'get_file', 'get_file_context', 'save_conversation', 'save_file', 'upload_file_chunk',
  'begin_file_upload', 'finish_file_upload', 'cancel_file_upload']);

function operation(path) {
  if (path === '/mcp' || path === '/mcp/device') return 'mcp';
  const [, api, area, , collection] = path.split('/', 5);
  if (api !== 'api') return;
  if (area === 'history-sync' || area === 'source-sync' || area === 'teams' || area === 'agent') return area;
  if (area === 'profile-settings') return 'profiles';
  if (area === 'profiles') return collections.has(collection) ? collection : 'profiles';
  if (area === 'remote-connections') return 'connections';
}

// A Cognito subject is random. Rotate its pseudonym every UTC month to
// support per-account totals without storing the identifier in usage logs.
export function attributeUsage(subject, tool) {
  const row = requests.getStore();
  if (!row || row.account || typeof subject !== 'string' || !subject) return;
  row.account = createHash('sha256').update('memrize-usage-v1/' + row.month + '/' + subject).digest('hex').slice(0, 32);
  if (row.operation === 'mcp' && tools.has(tool)) row.operation = tool;
}

function bytes(body, base64) {
  return typeof body === 'string' ? Buffer.byteLength(body, base64 ? 'base64' : 'utf8') : 0;
}

export async function measureRequest(event, forward) {
  const category = operation(event.rawPath ?? '');
  if (!category) return forward();
  const row = { event: 'memrize_usage_v1', month: new Date().toISOString().slice(0, 7), operation: category };
  const start = performance.now();
  let response;
  try {
    response = await requests.run(row, forward);
    return response;
  } finally {
    if (row.account) {
      row.ms = Math.ceil(performance.now() - start);
      row.status = Number.isInteger(response?.statusCode) ? response.statusCode : 500;
      row.inBytes = bytes(event.body, event.isBase64Encoded);
      row.outBytes = bytes(response?.body, response?.isBase64Encoded);
      // Lambda's JSON logger keeps one object argument under "message".
      // Do not include headers, user input, paths, SDK payloads or errors.
      console.info(row);
    }
  }
}

function add(row, key, value = 1) {
  if (Number.isFinite(value) && value > 0) row[key] = (row[key] ?? 0) + value;
}

export function countEmbedding(inputTextTokenCount) {
  const row = requests.getStore();
  if (!row) return;
  add(row, 'embeddings');
  add(row, 'tokens', inputTextTokenCount ?? 0);
}

const reads = new Set(['GetItemCommand', 'BatchGetItemCommand', 'QueryCommand', 'ScanCommand', 'TransactGetItemsCommand']);
const writes = new Set(['PutItemCommand', 'UpdateItemCommand', 'DeleteItemCommand', 'TransactWriteItemsCommand', 'BatchWriteItemCommand']);

function capacity(row, command, consumed) {
  for (const entry of Array.isArray(consumed) ? consumed : [consumed]) {
    if (!entry) continue;
    // TOTAL units are frequently the only units returned. Some replies
    // report separate read and write units as well. Never count both.
    if (entry.ReadCapacityUnits != null || entry.WriteCapacityUnits != null) {
      add(row, 'rru', entry.ReadCapacityUnits ?? 0);
      add(row, 'wru', entry.WriteCapacityUnits ?? 0);
    } else if (reads.has(command)) add(row, 'rru', entry.CapacityUnits ?? 0);
    else if (writes.has(command)) add(row, 'wru', entry.CapacityUnits ?? 0);
    for (const index of [entry, ...Object.values(entry.VectorIndexes ?? {})]) {
      add(row, 'vectorSearchBytes', index.VectorSearchRequestBytes ?? 0);
      add(row, 'vectorWriteBytes', index.VectorWriteRequestBytes ?? 0);
    }
  }
}

// Piggyback on existing replies. Install once, never per request.
export function metered(client) {
  client.middlewareStack.add((next, { commandName }) => async args => {
    const row = requests.getStore();
    if (!row) return next(args);
    const db = reads.has(commandName) || writes.has(commandName) || commandName === 'SearchVectorsCommand';
    const response = await next(db ? { ...args, input: { ...args.input, ReturnConsumedCapacity: 'INDEXES' } } : args);
    const { output } = response;
    if (db) {
      add(row, 'dbCalls');
      if (commandName === 'SearchVectorsCommand') add(row, 'searches');
      capacity(row, commandName, output.ConsumedCapacity);
    } else if (commandName === 'GetObjectCommand') {
      add(row, 's3Get');
      add(row, 's3ReadBytes', output.ContentLength ?? 0);
    } else if (commandName === 'PutObjectCommand') {
      add(row, 's3Put');
      const body = args.input.Body;
      add(row, 's3WriteBytes', typeof body === 'string' ? Buffer.byteLength(body) : body?.byteLength ?? 0);
    } else if (commandName === 'ListObjectsV2Command') add(row, 's3List');
    return response;
  }, { step: 'initialize', name: 'workspaceUsage' });
  return client;
}
