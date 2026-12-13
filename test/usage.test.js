import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, BatchGetCommand, TransactWriteCommand, QueryCommand, SearchVectorsCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createGatewayHandler } from '../src/gateway.js';
import { attributeUsage, measureRequest, metered } from '../src/usage.js';
import { dimensions, embeddings } from '../src/vector-memory.js';

function capture(t) {
  const rows = [];
  t.mock.method(console, 'info', row => rows.push(structuredClone(row)));
  return rows;
}

const owner = randomUUID();
const options = { region: 'us-east-2', credentials: { accessKeyId: 'example', secretAccessKey: 'example' } };
const account = (subject, month) => createHash('sha256').update('memrize-usage-v1/' + month + '/' + subject).digest('hex').slice(0, 32);

test('only authenticated workspace usage is logged by the gateway without account IDs, path, query or input', async t => {
  const rows = capture(t);
  const domainName = 'app.example.test';
  const apiId = 'private';
  const handler = createGatewayHandler({ apiId, apiDomain: domainName, hosted: {
    origin: 'https://' + domainName,
    user: request => request.headers.cookie ? { id: owner } : null,
    store: () => ({ createProfile: (userId, name) => ({ name }) }),
  } });
  const request = { version: '2.0', rawPath: '/api/profiles', rawQueryString: 'q=secret',
    headers: { origin: 'https://' + domainName, 'content-type': 'application/json' },
    body: Buffer.from('{"name":"PRIVATE"}').toString('base64'), isBase64Encoded: true,
    requestContext: { apiId, domainName, stage: '$default', http: { method: 'POST' } } };
  assert.equal((await handler(request)).statusCode, 401);
  assert.equal(rows.length, 0);
  const response = await handler({ ...request, cookies: ['session=hidden'] });
  assert.equal(response.statusCode, 201);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.account, account(owner, row.month));
  assert.equal(row.status, 201);
  assert.equal(row.inBytes, Buffer.byteLength(request.body, 'base64'));
  assert.equal(row.outBytes, Buffer.byteLength(response.body));
  assert.equal(row.operation, 'profiles');
  assert.doesNotMatch(JSON.stringify(row), new RegExp(owner + '|PRIVATE|secret|hidden|/api'));
});

test('concurrent requests count real SDK capacity, vector usage and model tokens exactly once', async t => {
  const rows = capture(t);
  const results = [
    { CapacityUnits: 2.5 },
    [{ CapacityUnits: 4 }],
    [{ CapacityUnits: 8, ReadCapacityUnits: 1, WriteCapacityUnits: 7, VectorIndexes: { private: { VectorWriteRequestBytes: 1300 } } }],
    { VectorSearchRequestBytes: 5800 },
  ];
  const requests = [];
  const db = metered(DynamoDBDocumentClient.from(new DynamoDBClient({ ...options,
    requestHandler: { async handle(req) {
      requests.push(JSON.parse(new TextDecoder().decode(req.body)));
      const body = Buffer.from(JSON.stringify({ ConsumedCapacity: results.shift() }));
      return { response: { statusCode: 200, headers: { 'content-type': 'application/x-amz-json-1.0' }, body } };
    } },
  })));
  t.after(() => db.destroy());
  const s3 = metered(new S3Client(options));
  t.after(() => s3.destroy());
  s3.middlewareStack.add(() => async () => ({ output: { ContentLength: 15 } }),
    { step: 'initialize', priority: 'low', name: 'testStorage' });
  const embed = embeddings({ send: async () => ({ body: Buffer.from(JSON.stringify({
    embedding: Array(dimensions).fill(0), inputTextTokenCount: 27,
  })) }) });
  const other = randomUUID();
  await Promise.all([
    measureRequest({ rawPath: '/mcp' }, async () => {
      attributeUsage(owner, 'search_workspace');
      await db.send(new QueryCommand({ TableName: 'PrivateTable' }));
      await db.send(new BatchGetCommand({ RequestItems: {} }));
      await db.send(new TransactWriteCommand({ TransactItems: [] }));
      await db.send(new SearchVectorsCommand({ TableName: 'PrivateTable', IndexName: 'private', SearchVector: [1] }));
      await embed('confidential');
      return { statusCode: 200 };
    }),
    measureRequest({ rawPath: '/mcp/device' }, async () => {
      attributeUsage(other, 'not-a-tool-exfiltrate');
      await s3.send(new GetObjectCommand({ Key: 'private-key' }));
      await s3.send(new PutObjectCommand({ Body: '≠', Key: 'private-key' }));
      await s3.send(new ListObjectsV2Command({ Prefix: 'private-key' }));
      return { statusCode: 200 };
    }),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(req => req.ReturnConsumedCapacity === 'INDEXES'));
  const dbRow = rows.find(row => row.operation === 'search_workspace');
  assert.equal(dbRow.account, account(owner, dbRow.month));
  assert.equal(dbRow.dbCalls, 4);
  assert.equal(dbRow.rru, 7.5);
  assert.equal(dbRow.wru, 7);
  assert.equal(dbRow.vectorWriteBytes, 1300);
  assert.equal(dbRow.searches, 1);
  assert.equal(dbRow.vectorSearchBytes, 5800);
  assert.equal(dbRow.embeddings, 1);
  assert.equal(dbRow.tokens, 27);
  assert.equal(dbRow.s3Get, undefined);
  const file = rows.find(row => row.operation === 'mcp');
  assert.equal(file.account, account(other, file.month));
  assert.equal(file.s3Get, 1);
  assert.equal(file.s3Put, 1);
  assert.equal(file.s3List, 1);
  assert.equal(file.s3WriteBytes, 3);
  assert.equal(file.s3ReadBytes, 15);
  assert.equal(file.dbCalls, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /private|confidential|exfiltrate/iu);
  await db.send(new BatchGetCommand({ RequestItems: {} }));
  assert.equal(requests.at(-1).ReturnConsumedCapacity, undefined);
  assert.equal(rows.length, 2);
});

test('unsupported paths skip usage and a failed request still preserves the original error', async t => {
  const rows = capture(t);
  await measureRequest({ rawPath: '/app.js' }, () => attributeUsage(owner));
  await measureRequest({ rawPath: '/api/profiles/secret/backup' }, () => {});
  assert.equal(rows.length, 0);
  const error = new Error('private details');
  await assert.rejects(measureRequest({ rawPath: '/api/profiles/secret/backup' }, async () => {
    attributeUsage(owner);
    throw error;
  }), e => e === error);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].operation, 'backup');
  assert.equal(rows[0].status, 500);
  assert.doesNotMatch(JSON.stringify(rows), /private|secret/iu);
});

test('offline report generator targets only usage summaries and optionally groups by operation', () => {
  const path = fileURLToPath(new URL('../scripts/usage.mjs', import.meta.url));
  const query = (...args) => execFileSync(process.execPath, [path, ...args], { encoding: 'utf8' });
  assert.match(query(), /filter message.event = "memrize_usage_v1"/u);
  assert.match(query(), /by message.month, message.account\n/u);
  assert.match(query('--by-operation'), /by message.month, message.account, message.operation/u);
  assert.match(query(), /sort estimatedUSD desc/u);
});
