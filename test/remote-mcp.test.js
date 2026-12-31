import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, BatchGetCommand, SearchVectorsCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SimpleJwksCache } from 'aws-jwt-verify/jwk';
import { DynamoStore } from '../src/dynamo-store.js';
import { agentSetupReceipts } from '../src/hosted-workspace.js';
import { createGatewayHandler } from '../src/gateway.js';
import { hostedAuthentication } from '../src/hosted-auth.js';
import { codexCallbackId } from '../src/remote-connection.js';

const origin = 'https://memory.example.test';
const domain = 'https://memory.auth.us-west-2.amazoncognito.com';
const apiDomain = 'origin.memory.example.test';
const userPoolId = 'us-west-2_fixture';
const issuer = `https://cognito-idp.us-west-2.amazonaws.com/${userPoolId}`;
const resource = `${origin}/mcp`;
const user = { id: 'a9b8ac11-6dd3-4dde-8c8f-90e1fb9f6bc8', email: 'owner@example.test', role: 'member' };
const other = { id: '05780e3f-d5bd-4901-98c2-0f3d1b3d0787', email: 'other@example.test', role: 'member' };
const work = '51c9173e-0e5a-4cb9-80c5-a4aaed2f70c1';
const personal = '7f699bf6-254a-4eb8-8b91-02f6a7359273';
const workNote = 'f8df9436-bf30-4523-9bd3-27b6e8400551';
const personalNote = '1c57cf00-546f-44e2-8134-f1485d9736c8';
const otherProfile = '25e999b7-72b3-4aea-b844-5ec80e89e141';

function authFixture(cognito) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwksCache = new SimpleJwksCache({ fetcher: { fetch: () => assert.fail('Unexpected JWKS request') } });
  jwksCache.addJwks(`${issuer}/.well-known/jwks.json`, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256' }] });
  const auth = hostedAuthentication({ origin, domain, userPoolId, clientId: 'browser', desktopClientId: 'desktop',
    remoteClientId: 'remote' }, { jwksCache, cognito });
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  function jwt(overrides = {}) {
    const claims = { iss: issuer, sub: user.id, aud: resource, token_use: 'access',
      scope: 'openid', client_id: 'remote', exp: Math.floor(Date.now() / 1000) + 300, ...overrides };
    const payload = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode(claims)}`;
    return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`;
  }
  return { auth, jwt };
}

function tableFixture() {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }));
  const rows = new Map();
  const key = (pk, sk) => `${pk}/${sk}`;
  function save(row) { rows.set(key(row.pk, row.sk), row); }
  function profile(owner, id, name) { save({ pk: `USER#${owner.id}`, sk: `PROFILE#${id}`, id, name, createdAt: 1 }); }
  function note(profileId, id, title) {
    save({ pk: `USER#${user.id}`, sk: `MEMORY#${profileId}#${id}`, id, title, kind: 'Note', body: 'Example note',
      source: 'user', sourceLabel: user.email, version: 1, createdAt: 1, updatedAt: 1 });
  }
  profile(user, work, 'Work');
  profile(user, personal, 'Personal');
  profile(other, otherProfile, 'Other');
  note(work, workNote, 'Work example');
  note(personal, personalNote, 'Personal example');
  client.send = async command => {
    const { Key, ExpressionAttributeValues: values, TransactItems } = command.input;
    if (command instanceof UpdateCommand && command.input.TableName === 'receipts') {
      const row = rows.get(Key.id);
      if (!row || row.expiresAt <= values[':now']) throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
      assert.equal(command.input.ConditionExpression, 'attribute_exists(#owner) AND expiresAt > :now');
      return { Attributes: row };
    }
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      return { Item: rows.get(key(Key.pk, Key.sk)) };
    }
    if (command instanceof SearchVectorsCommand) return { SearchResults: [...rows.values()]
      .filter(row => row.pk + '#' + row.sk.split('#')[1] === values[':scope'] && row.sk.startsWith('MEMORY#'))
      .map(({ pk, sk }) => ({ Item: { pk, sk } })) };
    if (command instanceof BatchGetCommand) return { Responses: { fixture: command.input.RequestItems.fixture.Keys
      .map(({ pk, sk }) => rows.get(key(pk, sk))).filter(Boolean) } };
    if (command instanceof QueryCommand && values[':start']) return { Items: [] };
    if (command instanceof QueryCommand) return { Items: [...rows.values()]
      .filter(row => row.pk === values[':pk'] && row.sk.startsWith(values[':prefix']))
      .filter(row => command.input.FilterExpression !== 'attribute_not_exists(revokedAt)' || !('revokedAt' in row)) };
    if (command instanceof PutCommand) {
      const { Item, ConditionExpression } = command.input;
      assert.equal(ConditionExpression, 'attribute_exists(sk)');
      if (!rows.has(key(Item.pk, Item.sk))) throw Object.assign(new Error('Missing record'), { name: 'ConditionalCheckFailedException' });
      save(Item);
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      assert.equal(TransactItems.length, TransactItems[2]?.Put?.TableName === 'receipts' ? 3 : 2);
      const share = TransactItems[0].Update;
      if (share) {
        assert.equal(share.UpdateExpression, 'SET chatgptSharedAt = :now');
        assert.equal(share.ConditionExpression, 'attribute_exists(id)');
        const row = rows.get(key(share.Key.pk, share.Key.sk));
        row.chatgptSharedAt = share.ExpressionAttributeValues[':now'];
        assert.equal(TransactItems[1].Update.Key.pk, share.Key.pk);
        save({ ...TransactItems[1].Update.Key, agentSetupPending: false });
        return {};
      }
      const { Put } = TransactItems[0];
      const { Update } = TransactItems[1];
      if (TransactItems[2]) {
        const { Put: receipt } = TransactItems[2];
        assert.equal(receipt.TableName, 'receipts');
        assert.equal(receipt.ConditionExpression, 'attribute_not_exists(id)');
        if (rows.has(receipt.Item.id) || rows.has(key(Put.Item.pk, Put.Item.sk))) {
          throw Object.assign(new Error(), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
        }
        rows.set(receipt.Item.id, receipt.Item);
      }
      assert.deepEqual(Update.Key, { pk: Put.Item.pk, sk: 'SETTINGS#ONBOARDING' });
      assert.equal(Update.ExpressionAttributeValues[':pending'], false);
      save({ ...Update.Key, agentSetupPending: false });
      assert.equal(Put.ConditionExpression, 'attribute_not_exists(sk)');
      assert.match(Put.Item.tokenHash, /^[a-f0-9]{64}$/u);
      save(Put.Item);
      return {};
    }
    if (command instanceof UpdateCommand) {
      const row = rows.get(key(Key.pk, Key.sk));
      if (command.input.ReturnValues === 'ALL_NEW') {
        const fail = () => { throw Object.assign(new Error('Conflict'), { name: 'ConditionalCheckFailedException' }); };
        if (!row || row.revokedAt || row.expiresAt <= values[':now']) fail();
        assert.ok(command.input.ConditionExpression.includes('attribute_not_exists(revokedAt) AND expiresAt > :now'));
        if (values[':service']) {
          assert.equal(command.input.ExpressionAttributeNames['#project'], 'project');
          if (row.client !== 'token' || row.authentication !== 'token' || row.deviceHashes || row.project) fail();
          Object.assign(row, { legacyTokenHash: row.tokenHash, legacyExpiresAt: row.expiresAt, tokenHash: values[':hash'],
            client: values[':service'], authentication: values[':credentials'] });
        } else {
          assert.equal(command.input.ExpressionAttributeNames['#permission'], 'permission');
          if (row.renewalVersion !== values[':version'] || row.authentication !== values[':credentials'] ||
            row.tokenHash !== values[':hash'] || row.permission !== values[':permission'] || row.profileId !== values[':profile']) fail();
          Object.assign(row, { accessTokens: values[':tokens'], expiresAt: values[':expires'],
            renewedAt: values[':now'], renewalVersion: values[':next'] });
        }
        return { Attributes: row };
      }
      if (command.input.ConditionExpression === 'attribute_exists(chatgptSharedAt)') {
        assert.ok(row.chatgptSharedAt);
        if (command.input.UpdateExpression.startsWith('SET sample')) Object.assign(row, { sampleSearchId: values[':id'], sampleSearchAt: values[':now'] });
        else Object.assign(row, { lastLookupId: values[':id'], lastLookupAt: values[':now'] });
        return {};
      }
      if (command.input.UpdateExpression.startsWith('SET last')) {
        assert.equal(row.profileId, values[':profile']);
        assert.ok(!row.revokedAt && row.expiresAt > values[':now']);
        if (values[':id']) Object.assign(row, { lastLookupAt: values[':now'], lastLookupId: values[':id'] });
        else row.lastSearchAt = values[':now'];
        return {};
      }
      if (command.input.UpdateExpression === 'ADD deviceHashes :device') {
        if (row.authentication === values[':service']) throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
        assert.ok(row && !row.revokedAt && row.expiresAt > values[':now']);
        row.deviceHashes ??= new Set();
        row.deviceHashes.add(values[':hash']);
        return {};
      }
    }
    assert.fail('Unexpected DynamoDB command');
  };
  return { client, rows };
}

function endpoint(handler) {
  return async (rawPath, { method = 'GET', browser, token, connectionKey, body, requestOrigin, form, authorization } = {}) => {
    const headers = { host: apiDomain, accept: 'application/json, text/event-stream' };
    if (body) headers['content-type'] = 'application/json';
    if (requestOrigin) headers.origin = requestOrigin;
    if (token) headers.authorization = `Bearer ${token}`;
    if (connectionKey) headers['x-memory-connection'] = connectionKey;
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (authorization) headers.authorization = authorization;
    const raw = await handler({
      version: '2.0', rawPath, rawQueryString: '', headers, cookies: browser ? [browser] : undefined,
      requestContext: { apiId: 'workspace', domainName: apiDomain, stage: '$default', http: { method, sourceIp: '192.0.2.1' } },
      body: form ?? (body && JSON.stringify(body)), isBase64Encoded: false,
    });
    return { status: raw.statusCode, headers: raw.headers, data: raw.body && JSON.parse(raw.body) };
  };
}

test('Crew pairing needs an owner approval and the original proof and can only grant read access', async () => {
  const { auth } = authFixture();
  const { client } = tableFixture();
  const store = new DynamoStore(client, 'fixture', user.id);
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain,
    hosted: { ...auth, agentSetup: agentSetupReceipts(client, 'receipts'), store: () => store,
      user: req => req.headers.cookie === 'fixture=owner' ? user : null } }));
  const id = randomUUID(), proof = 'x'.repeat(43), hash = createHash('sha256').update(proof).digest('hex');
  const input = { id, hash, profileId: work, deadline: Date.now() + 900000 };
  const approve = (body = input, browser = 'fixture=owner', requestOrigin = origin) =>
    request('/api/crew-setup/approve', { method: 'POST', browser, requestOrigin, body });
  const read = (key = proof) => request('/api/crew-setup/status', { method: 'POST', body: { id, proof: key } });
  assert.equal((await read()).status, 202);
  assert.equal((await approve(input, 'anonymous')).status, 401);
  assert.equal((await approve(input, undefined, 'https://other.example')).status, 403);
  assert.equal((await approve({ ...input, permission: 'write' })).status, 400);
  assert.equal((await approve({ ...input, profileId: otherProfile })).status, 403);
  assert.equal((await approve({ ...input, deadline: Date.now() - 1 })).status, 410);
  assert.equal((await approve()).status, 204);
  assert.equal((await approve()).status, 409);
  const grant = await store.remoteConnection(id);
  assert.equal(grant.authentication, 'client_credentials');
  assert.equal(grant.client, 'kiro');
  assert.equal(grant.permission, 'read');
  assert.ok(!grant.autoSave && !grant.managedCapture);
  assert.equal((await read('z'.repeat(43))).status, 202);
  assert.deepEqual((await read()).data, { owner: user.id, profileId: work });
  assert.equal((await request('/api/agent-setup/status', { method: 'POST', body: { id, proof } })).status, 202);
});

test('a new agent can claim only its authenticated profile approval with the original proof', async () => {
  const { auth } = authFixture();
  const { client, rows } = tableFixture();
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain,
    hosted: { ...auth, agentSetup: agentSetupReceipts(client, 'receipts'), store: subject => new DynamoStore(client, 'fixture', subject),
      user: req => ({ 'fixture=owner': user, 'fixture=other': other })[req.headers.cookie] ?? null },
  }));
  const id = workNote, proof = 'v'.repeat(43), hash = createHash('sha256').update(proof).digest('hex');
  const approval = { id, hash, deadline: Date.now() + 900_000, client: 'agent', profileId: work,
    permission: 'read', account: user.email, requestedProfile: 'work', session: true };
  const approve = (body = approval, browser = 'fixture=owner', requestOrigin = origin) =>
    request('/api/agent-setup/approve', { method: 'POST', requestOrigin, browser, body });
  const poll = body => request('/api/agent-setup/status', { method: 'POST', body });
  assert.deepEqual((await poll({ id, proof })).data, {});
  assert.equal((await approve(approval, 'anonymous')).status, 401);
  assert.equal((await approve({ ...approval, session: false })).status, 400);
  assert.equal((await approve({ ...approval, session: undefined })).status, 400);
  assert.equal((await approve({ ...approval, autoSave: 'false' })).status, 400);
  assert.equal((await approve(approval, 'fixture=other')).status, 403);
  assert.equal((await approve(approval, 'fixture=owner', 'https://elsewhere.example')).status, 403);
  assert.equal((await approve({ ...approval, requestedProfile: 'Personal' })).status, 403);
  assert.equal((await approve({ ...approval, deadline: Date.now() - 1 })).status, 410);
  assert.equal((await approve()).status, 204);
  const issued = await new DynamoStore(client, 'fixture', user.id).remoteConnection(id);
  assert.equal(issued.client, 'agent');
  assert.equal(issued.label, 'AI assistant session · Work');
  assert.equal(issued.expiresAt - issued.createdAt, 3_600_000);
  assert.equal((await approve()).status, 409);
  assert.equal((await poll({ id, proof: 'x'.repeat(43) })).status, 202);
  assert.equal((await poll({ id, proof, account: other.email })).status, 409);
  assert.deepEqual((await poll({ id, proof, account: user.email })).data, { owner: user.id });
  const call = await request('/mcp', { method: 'POST', token: 'mz_' + user.id + '.' + id + '.' + proof,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert.equal(call.status, 200);
  assert.ok(call.data.result.tools.some(tool => tool.name === 'search_memory'));
  assert.ok(!call.data.result.tools.some(tool => tool.name === 'remember'));
  const lookup = await request('/mcp', { method: 'POST', token: 'mz_' + user.id + '.' + id + '.' + proof,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'search_memory', arguments: { query: 'example', includeAccess: true, limit: 1 },
    } } });
  assert.equal(lookup.data.result.structuredContent.profile.id, work);
  assert.deepEqual(lookup.data.result.structuredContent.access, {
    permission: 'read', autoSave: false, files: false, expiresAt: issued.expiresAt,
  });
  const receipt = [...rows.values()].find(row => row.id?.startsWith('agent-setup#'));
  receipt.expiresAt = 0;
  assert.equal((await poll({ id, proof })).status, 202);
});

test('direct session approvals expose automatic saves only for writable grants without an opt-out', async () => {
  const { auth } = authFixture();
  const { client } = tableFixture();
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain, hosted: {
    ...auth, agentSetup: agentSetupReceipts(client, 'receipts'), store: subject => new DynamoStore(client, 'fixture', subject),
    user: req => req.headers.cookie === 'fixture=owner' ? user : null,
  } }));
  for (const [permission, autoSave, expected] of [
    ['write', undefined, true], ['edit', undefined, true], ['write', true, true], ['edit', false, false], ['read', true, false],
  ]) {
    const id = randomUUID(), proof = 'x'.repeat(43), hash = createHash('sha256').update(proof).digest('hex');
    const approved = await request('/api/agent-setup/approve', { method: 'POST', requestOrigin: origin, browser: 'fixture=owner',
      body: { id, hash, deadline: Date.now() + 900_000, client: 'agent', session: true, profileId: work, permission, autoSave } });
    assert.equal(approved.status, 204);
    const call = await request('/mcp', { method: 'POST', token: 'mz_' + user.id + '.' + id + '.' + proof,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
    assert.equal(call.status, 200);
    const names = call.data.result.tools.map(tool => tool.name);
    assert.equal(names.includes('auto_save_memory'), expected, `${permission} with autoSave=${autoSave}`);
    assert.equal(names.includes('remember'), permission !== 'read');
    assert.equal(names.includes('ingest_memory'), permission !== 'read');
  }
});

test('hosted context returns current notes only inside the chosen project and grant', async () => {
  const { auth } = authFixture();
  const { client, rows } = tableFixture();
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain, hosted: {
    ...auth, store: subject => new DynamoStore(client, 'fixture', subject, async () => [1]),
    user: req => req.headers.cookie === 'fixture=owner' ? user : null,
  } }));
  const member = '839cfa84-e8fc-4284-9730-734ab9db650e';
  const anchor = rows.get(`USER#${user.id}/MEMORY#${work}#${workNote}`);
  const edge = { from: member, to: workNote, type: 'part_of' };
  anchor.links = [edge];
  const sk = `MEMORY#${work}#${member}`;
  const note = { ...anchor, sk, id: member, title: 'Decision', body: 'Use pnpm.', version: 4,
    autoReceipt: 'internal', editor: 'private', status: 'pinned' };
  rows.set(anchor.pk + '/' + sk, note);
  for (const permission of ['read', 'write', 'edit']) {
    const grant = await request('/api/remote-connections', { method: 'POST', browser: 'fixture=owner',
      body: { profileId: work, label: permission, permission, authentication: 'token' } });
    assert.equal(grant.status, 201);
    const read = async (args, name = 'get_context') => {
      const reply = await request('/mcp', { method: 'POST', token: grant.data.key, body: {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      } });
      assert.equal(reply.status, 200);
      assert.equal(reply.data.result.isError, undefined);
      return reply.data.result.structuredContent;
    };
    const expected = { id: member, title: 'Decision', body: 'Use pnpm.', status: 'pinned', kind: 'Note',
      ...(permission === 'edit' && { version: 4 }) };
    const profile = { id: work, name: 'Work' };
    assert.deepEqual(await read({ query: 'pnpm' }), { profile, results: [expected], links: [] });
    const scoped = await read({ projectId: workNote, query: 'pnpm' });
    assert.deepEqual(scoped.results.map(row => row.id), [member, workNote]);
    assert.deepEqual(scoped.links, [edge]);
    assert.deepEqual(await read({ projectId: workNote, ids: [member, personalNote] }),
      { profile, projectId: workNote, results: [expected], links: [] });
    assert.deepEqual(await read({ projectId: personalNote, query: 'pnpm' }),
      { profile, projectId: personalNote, results: [], links: [] });
    assert.deepEqual(await read({ projectId: workNote, query: 'pnpm' }, 'search_memory'),
      { profile, results: [{ id: member, title: 'Decision', preview: 'Use pnpm.', status: 'pinned', kind: 'Note' }] });
    assert.deepEqual(await read({ projectId: personalNote, query: 'pnpm' }, 'search_memory'), { profile, results: [] });
    const replaced = { type: 'supersedes', from: member, to: workNote };
    anchor.status = 'superseded';
    anchor.links = [edge, replaced];
    note.links = [edge, replaced];
    const opened = await read({ id: workNote }, 'get_memory');
    assert.equal(opened.memory.id, workNote);
    assert.equal(opened.memory.status, 'superseded');
    assert.deepEqual(opened.replacement, { id: member, status: 'pinned' });
    assert.doesNotMatch(JSON.stringify(opened), /pnpm|internal|private|@example/u);
    anchor.links = [{ ...replaced, from: personalNote }];
    assert.equal((await read({ id: workNote }, 'get_memory')).replacement, undefined);
    delete anchor.status;
    anchor.links = note.links = [edge];
    assert.ok(rows.get(`USER#${user.id}/REMOTE_CONNECTION#${grant.data.connection.id}`).lastSearchAt);
  }
});

test('hosted MCP verifies Cognito and limits each revocable connection to its profile', async () => {
  const { auth, jwt } = authFixture();
  const { client, rows } = tableFixture();
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain,
    hosted: { ...auth, store: subject => new DynamoStore(client, 'fixture', subject, async () => [1]),
      user: req => ({ 'fixture=owner': user, 'fixture=other': other })[req.headers.cookie] ?? null },
  }));
  const browser = 'fixture=owner';
  const path = '/api/remote-connections';
  assert.equal((await request(path)).status, 401);
  const anonymous = await request('/mcp');
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers['www-authenticate'], /^Bearer resource_metadata=/u);
  const metadata = await request('/.well-known/oauth-protected-resource/mcp');
  assert.deepEqual(metadata.data, { resource, authorization_servers: [issuer],
    scopes_supported: ['openid', resource + '/connect'], bearer_methods_supported: ['header'] });
  assert.equal((await request(path, { method: 'POST', browser, body: { label: 'Wrong', profileId: otherProfile } })).status, 404);

  async function add(label, profileId, client) {
    const result = await request(path, { method: 'POST', browser, body: { label, profileId, client } });
    assert.equal(result.status, 201);
    assert.equal(result.data.setup.codexCallback, `http://localhost:4319/callback/${codexCallbackId(origin)}`);
    assert.equal(result.data.setup.claudeCallbackPort, 4318);
    assert.equal(result.data.connection.profileId, profileId);
    assert.equal(result.data.connection.tokenHash, undefined);
    return result.data;
  }
  const workConnection = await add('Office laptop', work, 'codex');
  assert.equal(workConnection.connection.client, 'codex');
  assert.equal((await request(path + '/' + workConnection.connection.id + '/setup', { browser })).data.connection.client, 'codex');
  const deviceSecret = 's'.repeat(43);
  const deviceKey = `mzd_${user.id}.${workConnection.connection.id}.${deviceSecret}`;
  const devicePath = `${path}/${workConnection.connection.id}/devices`;
  const approve = { method: 'POST', browser, requestOrigin: origin,
    body: { hash: createHash('sha256').update(deviceSecret).digest('hex'), deadline: Date.now() + 60_000 } };
  const deviceTools = token => request('/mcp/device', { method: 'POST', token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal((await deviceTools(deviceKey)).status, 403);
  assert.equal((await request(devicePath, { ...approve, browser: undefined })).status, 401);
  assert.equal((await request(devicePath, { ...approve, browser: 'fixture=other' })).status, 404);
  assert.equal((await request(devicePath, { ...approve, requestOrigin: undefined })).status, 403);
  assert.equal((await request(devicePath, { ...approve, body: { ...approve.body, deadline: 1 } })).status, 410);
  assert.equal((await request(devicePath, approve)).status, 204);
  assert.equal((await request(devicePath, approve)).status, 204);
  assert.deepEqual((await deviceTools(deviceKey)).data.result.tools.map(t => t.name), ['search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context', 'get_context', 'list_projects', 'get_project_brief']);
  assert.equal((await deviceTools(deviceKey.replace(user.id, other.id))).status, 403);
  const personalConnection = await add('Home Claude', personal);
  assert.notEqual(workConnection.key, personalConnection.key);
  const tokenGrant = await request(path, { method: 'POST', browser,
    body: { profileId: work, label: 'External', permission: 'edit', authentication: 'token' } });
  assert.equal(tokenGrant.status, 201);
  const call = (token, connectionKey) => request('/mcp', { token, connectionKey, method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  const setupUrl = `${path}/${tokenGrant.data.connection.id}/setup`;
  assert.equal((await request(setupUrl)).status, 401);
  assert.equal((await request(setupUrl, { browser: 'fixture=other' })).status, 404);
  const reopened = await request(setupUrl, { browser });
  const reference = reopened.data.setup.reference;
  assert.equal(reference, tokenGrant.data.setup.reference);
  assert.equal(reopened.data.key, undefined);
  assert.ok(!JSON.stringify(reopened.data).includes(tokenGrant.data.key));
  const listWithReference = (subject, key) => call(jwt({ sub: subject }), key);
  assert.equal((await listWithReference(user.id, reference)).status, 200);
  assert.equal((await listWithReference(other.id, reference)).status, 403);
  assert.equal((await listWithReference(user.id, reference.slice(0, -1) + (reference.endsWith('a') ? 'b' : 'a'))).status, 403);
  assert.equal((await call(reference)).status, 401);
  const tokenTools = await call(tokenGrant.data.key);
  const manifest = JSON.parse(await readFile(new URL('../server.json', import.meta.url)));
  assert.equal(manifest.name, 'io.github.tmoreton/memrize');
  const [remote] = manifest.remotes;
  assert.equal(remote.url, 'https://memrize.ai/mcp');
  assert.equal(remote.type, 'streamable-http');
  const [{ description, ...header }] = remote.headers;
  assert.match(description, /Bearer/u);
  assert.deepEqual(header, { name: 'Authorization', isSecret: true, isRequired: true });
  const lookup = await request(new URL(remote.url).pathname, {
    method: 'POST', authorization: 'Bearer ' + tokenGrant.data.key,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_memory', arguments: { query: 'example' } } },
  });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.result.structuredContent.profile.id, tokenGrant.data.connection.profileId);
  assert.deepEqual(tokenTools.data.result.tools.map(tool => tool.name), ['search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context', 'get_context', 'list_projects', 'get_project_brief', 'auto_save_memory', 'remember', 'ingest_memory', 'get_save_status', 'edit_memory', 'link_memories', 'supersede_memory', 'manage_memory']);
  assert.equal((await call(`mz_${user.id}.${workConnection.key}`)).status, 403);
  assert.equal((await call(tokenGrant.data.key.replace(user.id, other.id))).status, 403);
  assert.equal((await request(`${path}/${tokenGrant.data.connection.id}`, { browser, method: 'DELETE' })).status, 204);
  assert.equal((await call(tokenGrant.data.key)).status, 403);
  assert.equal((await listWithReference(user.id, reference)).status, 403);
  assert.equal((await request(setupUrl, { browser })).status, 404);
  const listed = await request(path, { browser });
  assert.deepEqual(new Set(listed.data.connections.map(c => c.id)), new Set([workConnection.connection.id, personalConnection.connection.id]));
  const marker = rows.get(`USER#${user.id}/REMOTE_CONNECTION#${tokenGrant.data.connection.id}`);
  assert.deepEqual(Object.keys(marker).sort(), ['pk', 'revokedAt', 'sk']);
  const legacyKey = 'REMOTE_CONNECTION#legacy';
  rows.set(`USER#${user.id}/${legacyKey}`, { pk: `USER#${user.id}`, sk: legacyKey, label: 'Previously revoked', revokedAt: 1 });
  assert.deepEqual((await request(path, { browser })).data.connections, listed.data.connections);
  assert.ok(listed.data.connections.every(connection => !('key' in connection) && !('tokenHash' in connection)));
  assert.deepEqual((await request(path, { browser: 'fixture=other' })).data.connections, []);

  const rpc = (connectionKey, method, params, token = jwt()) => request('/mcp', {
    connectionKey, token, method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params },
  });
  const initialize = await rpc(workConnection.key, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
  });
  assert.equal(initialize.status, 200);
  assert.equal(initialize.data.result.protocolVersion, '2025-11-25');
  assert.equal(initialize.data.result.serverInfo.name, 'memrize');
  assert.equal(initialize.data.result.serverInfo.version, manifest.version);
  assert.match(initialize.data.result.instructions, /read-only/u);
  assert.doesNotMatch(initialize.data.result.instructions, /remember|edit_memory|search_workspace/u);
  const tools = await rpc(workConnection.key, 'tools/list', {});
  assert.deepEqual(tools.data.result.tools.map(tool => tool.name), ['search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context', 'get_context', 'list_projects', 'get_project_brief']);
  const search = key => rpc(key, 'tools/call', { name: 'search_memory', arguments: { query: 'example' } });
  assert.deepEqual((await search(workConnection.key)).data.result.structuredContent.results,
    [{ id: workNote, title: 'Work example', kind: 'Note', preview: 'Example note' }]);
  assert.equal((await search(personalConnection.key)).data.result.structuredContent.results[0].id, personalNote);
  assert.equal((await rpc(workConnection.key, 'tools/call', { name: 'get_memory', arguments: { id: personalNote } }))
    .data.result.isError, true);
  const handoff = (await rpc(workConnection.key, 'tools/call', { name: 'prepare_handoff', arguments: { id: workNote } })).data.result.structuredContent;
  assert.equal(handoff.workspace, origin);
  assert.equal(handoff.profile.id, work);
  assert.ok(handoff.prompt.includes(workNote) && handoff.prompt.includes(origin));
  assert.ok(!handoff.prompt.includes('Example note'));
  assert.equal((await rpc(personalConnection.key, 'tools/call', { name: 'prepare_handoff', arguments: { id: workNote } })).data.result.isError, true);
  for (const claims of [{ aud: origin }, { aud: undefined }, { client_id: 'desktop' },
    { scope: 'email' }, { token_use: 'id' }, { exp: 1 }]) {
    assert.equal((await rpc(workConnection.key, 'tools/list', {}, jwt(claims))).status, 401);
  }
  assert.equal((await rpc(workConnection.key, 'tools/list', {}, jwt({ sub: other.id }))).status, 403);
  assert.equal((await rpc(undefined, 'tools/list', {})).status, 403);
  assert.equal((await rpc(`${workConnection.connection.id}.${'x'.repeat(43)}`, 'tools/list', {})).status, 403);
  assert.equal((await request(`${path}/${workConnection.connection.id}`, { method: 'DELETE', browser: 'fixture=other' })).status, 404);
  assert.equal((await request(`${path}/${workConnection.connection.id}`, { method: 'DELETE', browser })).status, 204);
  assert.equal((await request(`${path}/${workConnection.connection.id}`, { method: 'DELETE', browser })).status, 204);
  assert.deepEqual((await request(path, { browser })).data.connections.map(c => c.id), [personalConnection.connection.id]);
  assert.equal((await deviceTools(deviceKey)).status, 403);
  assert.equal((await request(devicePath, approve)).status, 404);
  assert.equal((await search(workConnection.key)).status, 403);
  assert.equal((await search(personalConnection.key)).status, 200);
  const personalRow = rows.get(`USER#${user.id}/REMOTE_CONNECTION#${personalConnection.connection.id}`);
  personalRow.expiresAt = Date.now() - 1;
  assert.equal((await search(personalConnection.key)).status, 403);
  assert.equal((await search(personalConnection.setup.reference)).status, 403);
});

test('browser session is issued only for a verified browser-client ID token', async () => {
  const { auth, jwt } = authFixture();
  const claims = { aud: 'browser', token_use: 'id', email: user.email, email_verified: true };
  const [cookie, clearedRefresh] = await auth.sessionCookieFor(jwt(claims));
  assert.match(clearedRefresh, /Max-Age=0$/u);
  assert.match(cookie, /^__Host-memory-session=.+; Path=\/; Secure; HttpOnly; SameSite=Lax;/u);
  assert.equal((await auth.user({ headers: { cookie: cookie.split(';')[0] } })).email, user.email);
  for (const change of [{ aud: 'desktop' }, { email_verified: false }, { token_use: 'access' }, { exp: 0 }]) {
    assert.equal(await auth.sessionCookieFor(jwt({ ...claims, ...change })), null);
  }
});

test('hosted browser sessions renew automatically, stop at 30 days, and sign out independently', async t => {
  const start = Math.floor(Date.now() / 1000);
  t.mock.timers.enable({ apis: ['Date'], now: start * 1000 });
  const claims = { aud: 'browser', token_use: 'id', email: user.email, email_verified: true, auth_time: start };
  let exchanges = 0, revoked = false;
  const { auth, jwt } = authFixture({ async send(command) {
    assert.equal(command.input.ClientId, 'browser');
    if (command.input.Token) {
      revoked = true;
      return {};
    }
    exchanges++;
    if (revoked) throw Object.assign(new Error(), { name: 'NotAuthorizedException' });
    return { AuthenticationResult: { IdToken: jwt({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 }) } };
  } });
  const grant = 'fixture.device';
  const [session, refresh] = await auth.sessionCookieFor(jwt({ ...claims, exp: start + 3600 }), grant);
  const entry = value => value.split(';')[0];
  const request = (...cookies) => ({ headers: { cookie: cookies.map(entry).join('; ') } });
  let written;
  const response = { setHeader(name, value) { assert.equal(name, 'Set-Cookie'); written = value; } };
  assert.match(refresh, /Secure; HttpOnly; SameSite=Lax; Max-Age=2592000$/u);
  assert.equal((await auth.user(request(session, refresh), response)).id, user.id);
  assert.equal(exchanges, 0);
  t.mock.timers.setTime((start + 3601) * 1000);
  assert.equal((await auth.user(request(session, refresh), response)).id, user.id);
  assert.equal(exchanges, 1);
  assert.match(written, /^__Host-memory-session=.*Max-Age=3600$/u);
  assert.equal((await auth.user(request(written, refresh), response)).id, user.id);
  assert.equal(exchanges, 1);
  t.mock.timers.setTime((start + 30 * 86400 - 10) * 1000);
  assert.equal((await auth.user(request(refresh), response)).id, user.id);
  assert.match(written, /Max-Age=10$/u);
  const late = written;
  t.mock.timers.setTime((start + 30 * 86400) * 1000);
  assert.equal(await auth.user(request(late, refresh), response), null);
  assert.equal(await auth.user(request(refresh), response), null);
  await auth.signOut(request(refresh), response);
  assert.ok(written.length === 2 && written.every(value => value.endsWith('Max-Age=0')));
  assert.ok(!await auth.user(request(late), response));
  assert.equal(await auth.user(request(refresh), response), null);
  assert.ok(revoked);
});

test('simultaneous first visits recover when DynamoDB cancels a default profile transaction', async () => {
  const store = new DynamoStore(null, 'fixture', user.id);
  const conflict = Object.assign(new Error('Transaction conflict'), { name: 'TransactionCanceledException' });
  let writes = 0;
  store.createProfile = async () => {
    writes++;
    if (writes === 1) throw conflict;
    return { id: work, name: 'Work' };
  };
  store.read = async key => {
    assert.equal(key, 'NAME#work');
    return null;
  };
  await store.ensureDefaultProfile('Work');
  assert.equal(writes, 2);
  store.createProfile = async () => { throw conflict; };
  store.read = async () => ({ id: personal });
  await store.ensureDefaultProfile('Personal');
  store.createProfile = async () => { throw new Error('Database unavailable'); };
  await assert.rejects(store.ensureDefaultProfile('Work'), /Database unavailable/u);
});

test('hosted browser sharing and read receipts stay in the selected workspace profile', async () => {
  const { client } = tableFixture();
  const store = new DynamoStore(client, 'fixture', user.id);
  const otherStore = new DynamoStore(client, 'fixture', other.id);
  assert.equal(await store.recordChatGPTShare(other.id, work, Date.now()), false);
  assert.equal(await store.recordChatGPTShare(user.id, work, Date.now()), true);
  assert.equal(await store.agentSetupPending(), false);
  assert.ok((await store.profiles(user.id)).find(p => p.id === work).chatgptSharedAt);
  assert.equal(await store.recordRead('chatgpt', work, null, workNote), true);
  assert.equal(await store.recordRead('chatgpt', work, workNote), true);
  const share = (await store.profile(user.id, work, true)).chatgptShare;
  assert.equal(share.sampleSearchId, workNote);
  assert.equal(share.lastLookupId, workNote);
  assert.equal((await store.profile(user.id, personal, true)).chatgptShare, undefined);
  assert.equal(await otherStore.profile(other.id, work, true), null);
});

function serviceFixture() {
  const { auth } = authFixture();
  const { client, rows } = tableFixture();
  const hosted = { ...auth, store: subject => new DynamoStore(client, 'fixture', subject, async () => [1]),
    user: req => ({ 'fixture=owner': user, 'fixture=other': other })[req.headers.cookie] ?? null };
  const request = endpoint(createGatewayHandler({ apiId: 'workspace', apiDomain, hosted }));
  const owner = { method: 'POST', browser: 'fixture=owner', requestOrigin: origin };
  const path = '/api/remote-connections';
  const create = (extra = {}, settings = {}) => request(path, { ...owner, body: {
    client: 'service', authentication: 'client_credentials', label: 'Worker', profileId: work, permission: 'read', autoSave: false, ...extra,
  }, ...settings });
  const upgrade = (id, settings = {}) => request(path + '/' + id + '/renewal', { ...owner, body: {}, ...settings });
  const exchange = (key, options = {}) => {
    const split = key.lastIndexOf('.');
    const authorization = 'Basic ' + Buffer.from(key.slice(0, split) + ':' + key.slice(split + 1)).toString('base64');
    return request('/oauth/token', { method: 'POST', authorization, form: 'grant_type=client_credentials', ...options });
  };
  const tools = token => request('/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  const row = id => rows.get('USER#' + user.id + '/REMOTE_CONNECTION#' + id);
  return { owner, path, request, create, upgrade, exchange, tools, row, client };
}

test('Kiro Crew only issues revocable read-only service connections in the selected profile', async () => {
  const { create, owner, request, path, exchange, tools } = serviceFixture();
  const crew = { client: 'kiro', label: 'Kiro Crew', profileId: personal };
  for (const change of [{ permission: 'write' }, { permission: 'edit' }, { autoSave: true },
    { modelAutoSave: true }, { authentication: 'token' }, { authentication: 'oauth' }]) {
    assert.equal((await create({ ...crew, ...change })).status, 400);
  }
  assert.equal((await create(crew, { requestOrigin: undefined })).status, 403);
  assert.equal((await create({ ...crew, profileId: otherProfile })).status, 404);
  const result = await create(crew);
  assert.equal(result.status, 201);
  const { connection, key } = result.data;
  assert.equal(connection.client, 'kiro');
  assert.equal(connection.profileId, personal);
  assert.equal(connection.authentication, 'client_credentials');
  assert.equal(connection.permission, 'read');
  assert.ok(!connection.autoSave && !connection.managedCapture);
  const grant = (await exchange(key)).data;
  assert.equal(grant.scope, 'read');
  assert.equal(grant.connection.profileId, personal);
  const available = (await tools(grant.access_token)).data.result.tools.map(t => t.name);
  assert.ok(available.includes('get_context') && available.includes('search_memory'));
  assert.ok(!available.some(name => /save|capture|file|edit/u.test(name)));
  const url = path + '/' + connection.id;
  assert.equal((await request(url, { ...owner, method: 'PATCH', body: { autoSave: true } })).status, 409);
  assert.equal((await request(url, { ...owner, method: 'DELETE' })).status, 204);
  assert.equal((await exchange(key)).status, 401);
  assert.equal((await tools(grant.access_token)).status, 403);
});

test('confidential service grants exchange a distinct secret for scoped, independently expiring MCP access', async t => {
  const { owner, path, request, create, upgrade, exchange, tools, row } = serviceFixture();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal((await create({}, { requestOrigin: undefined })).status, 403);
  assert.equal((await create({ client: 'token' })).status, 400);
  assert.equal((await create({ authentication: 'oauth' })).status, 400);
  assert.equal((await create({ profileId: otherProfile })).status, 404);
  const result = await create();
  assert.equal(result.status, 201);
  const { key, connection, setup } = result.data;
  const id = connection.id;
  assert.match(key, /^mzc_/u);
  assert.deepEqual(setup, { url: resource, tokenEndpoint: origin + '/oauth/token' });
  assert.equal((await upgrade(id)).status, 409);
  assert.equal((await request(path + '/' + id + '/setup', { browser: owner.browser })).status, 404);
  assert.equal((await request(path + '/' + id + '/devices', { ...owner, body: { hash: 'a'.repeat(64), deadline: Date.now() + 1000 } })).status, 409);
  assert.equal((await tools(key.replace('mzc_', 'mz_'))).status, 403);
  assert.equal((await tools(key.replace('mzc_', 'mza_'))).status, 403);
  assert.equal((await exchange(key, { method: 'GET' })).status, 405);
  assert.equal((await exchange(key, { authorization: 'Bearer ' + key })).status, 401);
  assert.equal((await exchange(key.replace(user.id, other.id))).status, 401);
  assert.equal((await exchange(key.slice(0, -43) + 'a'.repeat(43))).status, 401);
  for (const form of ['grant_type=refresh_token', 'grant_type=client_credentials&scope=edit',
    'grant_type=client_credentials&profileId=' + personal, 'grant_type=client_credentials&grant_type=client_credentials']) {
    assert.equal((await exchange(key, { form })).status, 400);
  }
  assert.equal(row(id).renewedAt, undefined);
  const first = await exchange(key);
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.headers.pragma, 'no-cache');
  const access = first.data.access_token;
  assert.match(access, /^mza_/u);
  assert.equal(first.data.token_type, 'Bearer');
  assert.equal(first.data.expires_in, 3600);
  assert.equal(first.data.refresh_token, undefined);
  assert.deepEqual(first.data.connection, { profileId: work, id, permission: 'read', autoSave: false, expiresAt: connection.expiresAt });
  assert.equal((await exchange(access.replace('mza_', 'mzc_'))).status, 401);
  assert.deepEqual((await tools(access)).data.result.tools.map(tool => tool.name), ['search_memory', 'get_memory', 'prepare_handoff', 'get_related_memories', 'get_project_context', 'get_context', 'list_projects', 'get_project_brief']);
  const lookup = memoryId => request('/mcp', { method: 'POST', token: access, body: {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_memory', arguments: { id: memoryId } } } });
  assert.equal((await lookup(workNote)).data.result.structuredContent.memory.id, workNote);
  assert.equal((await lookup(personalNote)).data.result.isError, true);
  for (const value of [key, access]) assert.equal(JSON.stringify(row(id)).includes(value.slice(-43)), false);
  const listed = await request(path, { browser: owner.browser });
  assert.doesNotMatch(JSON.stringify(listed.data), /[Hh]ash|[Ss]ecret|accessTokens|mza_|mzc_/u);
  t.mock.timers.tick(3_600_000);
  assert.equal((await tools(access)).status, 403);
  t.mock.timers.tick(28 * 86_400_000);
  const second = await exchange(key);
  assert.notEqual(second.data.access_token, access);
  assert.equal(second.data.connection.expiresAt, Date.now() + 30 * 86_400_000);
  assert.equal(row(id).accessTokens.length, 1);
  t.mock.timers.tick(30 * 86_400_000);
  assert.equal((await exchange(key)).status, 401);
  assert.equal((await upgrade(id)).status, 409);
});

test('an owner can upgrade a bearer once without extending it, changing scope or reviving a revoked grant', async t => {
  const { owner, path, request, create, upgrade, exchange, tools, row, client } = serviceFixture();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const bearer = { client: 'token', authentication: 'token', permission: 'edit' };
  const original = (await create(bearer)).data;
  const { id } = original.connection;
  assert.equal(original.connection.canEnableRenewal, true);
  assert.equal((await exchange(original.key.replace('mz_', 'mzc_'))).status, 401);
  assert.equal((await upgrade(id, { browser: 'fixture=other' })).status, 409);
  assert.equal((await upgrade(id, { requestOrigin: undefined })).status, 403);
  assert.equal((await upgrade(id, { browser: undefined })).status, 401);
  assert.equal((await upgrade(id, { body: { profileId: personal, permission: 'edit' } })).status, 400);
  for (const fields of [{ client: 'agent' }, { project: true }, { deviceHashes: new Set(['abc']) }, { expiresAt: Date.now() }]) {
    const testId = (await create(bearer)).data.connection.id;
    Object.assign(row(testId), fields);
    assert.equal((await upgrade(testId)).status, 409);
  }
  t.mock.timers.tick(29 * 86_400_000);
  const { key, connection } = (await upgrade(id)).data;
  assert.equal(connection.id, id);
  assert.equal(connection.legacyExpiresAt, original.connection.expiresAt);
  assert.equal((await upgrade(id)).status, 409);
  const responses = await Promise.all([exchange(key), exchange(key)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.ok((await tools(response.data.access_token)).data.result.tools.some(tool => tool.name === 'edit_memory'));
    assert.equal(response.data.connection.profileId, work);
    assert.equal(response.data.connection.autoSave, false);
  }
  assert.equal((await tools(original.key)).status, 200);
  t.mock.timers.tick(86_400_000);
  assert.equal((await tools(original.key)).status, 403);
  const active = (await exchange(key)).data.access_token;
  assert.equal((await tools(active)).status, 200);
  // Revoke after validation and before the conditional write.
  const send = client.send;
  let revoke = true;
  client.send = async command => {
    if (revoke && command instanceof UpdateCommand && command.input.ExpressionAttributeValues[':tokens']) {
      revoke = false;
      assert.equal((await request(path + '/' + id, { ...owner, method: 'DELETE' })).status, 204);
    }
    return send(command);
  };
  assert.equal((await exchange(key)).status, 401);
  assert.equal((await tools(active)).status, 403);
  assert.equal((await upgrade(id)).status, 409);
  assert.ok(row(id).revokedAt);
});
