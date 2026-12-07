import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { desktopMemory, desktopSearch, editInput, id, memoryInput, memoryRecord, searchInput, searchOutput } from './contracts.js';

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

function registerWriters(server, permission, outputSchema, create, edit) {
  if (!['write', 'edit'].includes(permission)) return;
  server.registerTool('remember', {
    description: 'Save a new memory in the authorized profile when the user asks.',
    inputSchema: memoryInput, outputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async input => {
    const memory = await create(input);
    return memory ? toolResult(outputSchema, { memory }) : unavailable;
  });
  if (permission === 'edit') server.registerTool('edit_memory', {
    description: 'Edit a saved memory using the current version from get_memory.',
    inputSchema: editInput.extend({ id }), outputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ id, ...input }) => {
    const memory = await edit(id, input);
    return memory ? toolResult(outputSchema, { memory }) : {
      isError: true, content: [{ type: 'text', text: 'Edit declined. Check your connection and reopen the current memory.' }],
    };
  });
}

export function serveMcp(request, response, payload, store, grant, hash) {
  const server = memoryReaders(store, grant.profileId, () => store.grant(hash, Date.now()), searchOutput, recordOutput);
  registerWriters(server, grant.permission, recordOutput,
    input => store.createAgentMemory(hash, input), (id, input) => store.editAgentMemory(hash, id, input));
  return handleMcp(server, request, response, payload);
}

export function serveHostedMcp(request, response, payload, store, connection, canRead) {
  const output = connection.permission === 'edit'
    ? z.object({ memory: desktopMemory.extend({ version: z.number().int().positive() }) }) : hostedRecordOutput;
  const server = memoryReaders(store, connection.profileId, canRead, desktopSearch, output);
  registerWriters(server, connection.permission, output,
    input => store.writeRemoteMemory(connection, input), (id, input) => store.writeRemoteMemory(connection, input, id));
  return handleMcp(server, request, response, payload);
}

async function handleMcp(server, request, response, payload) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // Each authenticated HTTP request has its own transport and grant-bound tool handlers.
  response.once('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response, payload);
}
