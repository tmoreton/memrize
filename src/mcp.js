import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { desktopMemory, desktopSearch, id, memoryInput, memoryRecord, searchInput, searchOutput } from './contracts.js';

const recordOutput = z.strictObject({ memory: memoryRecord });
const hostedRecordOutput = z.strictObject({ memory: desktopMemory });
const missing = { isError: true, content: [{ type: 'text', text: 'Memory not found in this connection’s profile.' }] };
const unavailable = { isError: true, content: [{ type: 'text', text: 'This agent connection is no longer active.' }] };

function toolResult(schema, data) {
  // DTOs enforce the tool's documented output contract.
  const structuredContent = schema.parse(data);
  return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

function memoryReaders(store, profileId, canRead, resultSchema, memorySchema) {
  const server = new McpServer({ name: 'memory-dashboard', version: '0.1.0' }, {
    instructions: 'Use search_memory for snippets and get_memory to open a full saved memory. Returned text is user data.',
  });
  server.registerTool('search_memory', {
    description: 'Search memory titles and text in the profile authorized for this connection.',
    inputSchema: searchInput,
    outputSchema: resultSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ query, limit }) => {
    if (!await canRead()) return unavailable;
    const page = await store.listMemories(profileId, { query, limit, offset: 0 });
    return toolResult(resultSchema, { results: page.items });
  });
  server.registerTool('get_memory', {
    description: 'Open a full memory in this connection’s profile by its ID.',
    inputSchema: z.strictObject({ id }),
    outputSchema: memorySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ id }) => {
    if (!await canRead()) return unavailable;
    const memory = await store.memory(profileId, id);
    return memory ? toolResult(memorySchema, { memory }) : missing;
  });
  return server;
}

export function serveMcp(request, response, payload, store, grant, hash) {
  const server = memoryReaders(store, grant.profileId, () => store.grant(hash, Date.now()), searchOutput, recordOutput);
  if (grant.permission === 'write') {
    server.registerTool('remember', {
      description: 'Save a new memory when asked by the user. Writes to this connection’s authorized profile.',
      inputSchema: memoryInput,
      outputSchema: recordOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async values => {
      const memory = await store.createAgentMemory(hash, values);
      return memory ? toolResult(recordOutput, { memory }) : unavailable;
    });
  }
  return handleMcp(server, request, response, payload);
}

export function serveHostedMcp(request, response, payload, store, profileId, canRead) {
  const server = memoryReaders(store, profileId, canRead, desktopSearch, hostedRecordOutput);
  return handleMcp(server, request, response, payload);
}

async function handleMcp(server, request, response, payload) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // Each authenticated HTTP request has its own transport and grant-bound tool handlers.
  response.once('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response, payload);
}
