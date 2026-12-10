import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emailLinks } from '../src/email-links.js';
import { createGatewayHandler } from '../src/gateway.js';

test('email links deliver one challenge, expire, limit attempts and issue a single session under concurrent redemption', async () => {
  let clock = 1000;
  let deliveries = 0;
  const rows = new Map();
  const failed = () => { throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' }); };
  const db = { async send(command) {
    const c = command.input;
    const key = (c.Key || c.Item).id;
    const values = c.ExpressionAttributeValues;
    const row = rows.get(key);
    if (c.Item) {
      if (row && row.sentAt > values[':cutoff']) failed();
      rows.set(key, { ...c.Item });
    } else if (c.UpdateExpression?.includes('requests')) {
      if ((row?.requests ?? 0) >= values[':max']) failed();
      rows.set(key, { requests: (row?.requests ?? 0) + 1 });
    } else if (c.UpdateExpression?.includes('ADD attempts')) {
      if (!row?.challengeSession || row.expiresAt <= values[':now'] || row.attempts >= values[':max']) failed();
      if (values[':agentId'] && values[':agentId'] !== row.agent?.id) failed();
      row.attempts++;
      return { Attributes: { ...row } };
    } else {
      if (row?.requestId !== values[':id']) failed();
      if (!c.UpdateExpression) rows.delete(key);
      else Object.assign(row, { challengeSession: values[':session'], challengeUser: values[':user'] });
    }
    return {};
  } };
  const cognito = { async send(command) {
    const req = command.input;
    if (req.MessageAction === 'SUPPRESS') {
      assert.deepEqual(req.UserAttributes, [{ Name: 'email', Value: email }]);
      assert.ok(!req.TemporaryPassword);
      return {};
    }
    if (req.AuthFlow === 'REFRESH_TOKEN_AUTH') {
      assert.equal(req.AuthParameters.REFRESH_TOKEN, 'test-refresh');
      return { AuthenticationResult: { IdToken: 'verified-token' } };
    }
    if (req.AuthFlow) {
      assert.equal(req.AuthParameters.PREFERRED_CHALLENGE, 'EMAIL_OTP');
      deliveries++;
      return { ChallengeName: 'EMAIL_OTP', Session: 'server-only', ChallengeParameters: { USERNAME: 'subject' } };
    }
    assert.equal(req.Session, 'server-only');
    assert.equal(req.ChallengeResponses.USERNAME, 'subject');
    if (req.ChallengeResponses.EMAIL_OTP_CODE !== '12345678') throw Object.assign(new Error(), { name: 'CodeMismatchException' });
    return { AuthenticationResult: { IdToken: 'first-token', RefreshToken: 'test-refresh' } };
  } };
  const email = 'new@example.test';
  const api = emailLinks({ db, cognito, table: 'test', userPoolId: 'test', clientId: 'test', publicSignup: true, now: () => clock,
    sessionCookieFor: async (token, refresh) => {
      assert.equal(refresh, 'test-refresh');
      return token === 'verified-token' ? 'verified-cookie' : null;
    } });
  const agent = { id: '12e45678-e89b-42d3-a456-426614174000', client: 'codex', profile: 'Work',
    hash: 'a'.repeat(64), access: 'read', deadline: (clock + 900) * 1000 };
  await api.start(email, 'a', agent);
  await api.start(email, 'b');
  await assert.rejects(api.start(email, 'b', { ...agent, profile: 'Personal' }), { status: 429 });
  assert.equal(deliveries, 1);
  await assert.rejects(api.finish('other@example.test', '12345678', 'b'), { status: 400 });
  await assert.rejects(api.finish(email, '00000000', 'b'), { status: 400 });
  await assert.rejects(api.finish(email, '12345678', 'b', 'another-tab-agent'), { status: 400 });
  const result = await Promise.allSettled([api.finish(email, '12345678', 'b', agent.id), api.finish(email, '12345678', 'c')]);
  assert.deepEqual(result.filter(x => x.status === 'fulfilled').map(x => x.value), [{ cookie: 'verified-cookie', agent }]);
  assert.equal(result.filter(x => x.reason?.status === 400).length, 1);
  await assert.rejects(api.finish(email, '12345678', 'c'), { status: 400 });
  clock += 60;
  await api.start(email, 'a', { ...agent, deadline: (clock + 30) * 1000 });
  clock += 31;
  assert.deepEqual(await api.finish(email, '12345678', 'b'), { cookie: 'verified-cookie', expiredAgentId: agent.id });
  await assert.rejects(api.finish(email, '12345678', 'b'), { status: 400 });
  clock += 60;
  await api.start(email, 'a');
  for (let n = 0; n < 5; n++) await assert.rejects(api.finish(email, '00000000', 'c'), { status: 400 });
  await assert.rejects(api.finish(email, '12345678', 'c'), { status: 400 });
  clock += 60;
  await api.start(email, 'a');
  clock += 901;
  await assert.rejects(api.finish(email, '12345678', 'c'), { status: 400 });
});

test('passwordless entry points require a same-origin POST to exchange a link for an authenticated cookie', async () => {
  const origin = 'https://mem.example.test';
  let redeemed = 0;
  let currentUser = null;
  const gateway = createGatewayHandler({ apiId: 'api', apiDomain: 'mem.example.test', hosted: {
    origin, publicSignup: true, user: async () => currentUser,
    agentSetup: {}, emailLinks: { async start(email, ip, agent) {
      assert.equal(email, 'test@example.test');
      assert.equal(agent.profile, 'Work');
      assert.equal(ip, '192.0.2.2');
    }, async finish(email, code, ip) {
      assert.deepEqual([email, code, ip], ['test@example.test', '87654321', '192.0.2.2']);
      redeemed++; return { cookie: '__Host-memory-session=test; Secure; HttpOnly; Path=/', agent: redeemed === 2 ? agent : undefined };
    } },
  } });
  const agent = { id: '12e45678-e89b-42d3-a456-426614174000', client: 'codex', profile: 'Work',
    hash: 'a'.repeat(64), access: 'read', account: 'test@example.test', deadline: Date.now() + 10 * 60_000 };
  const event = (path, method = 'GET', sender = origin, body = { email: 'Test@example.test', code: '87654321' }) => ({ version: '2.0', rawPath: path, rawQueryString: '',
    headers: { host: 'mem.example.test', origin: sender, 'content-type': 'application/json', 'x-memory-source-ip': 'fake' },
    requestContext: { apiId: 'api', stage: '$default', domainName: 'mem.example.test', http: { method, sourceIp: '192.0.2.2' } },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  for (const page of ['/login', '/signup', '/email-link']) {
    const res = await gateway(event(page));
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('/email-link.js') && !res.body.includes('type="password"'));
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  }
  assert.equal((await gateway(event('/api/auth/email/finish', 'POST', 'https://other.test'))).statusCode, 403);
  assert.equal(redeemed, 0);
  const ok = await gateway(event('/api/auth/email/finish', 'POST'));
  assert.equal(ok.statusCode, 204);
  assert.match(ok.cookies[0], /HttpOnly/u);
  assert.equal(redeemed, 1);
  const start = a => gateway(event('/api/auth/email/start', 'POST', origin, { email: 'Test@example.test', agent: a }));
  assert.equal((await start(agent)).statusCode, 202);
  assert.equal((await start({ ...agent, client: 'agent', session: true })).statusCode, 202);
  for (const invalid of [{ ...agent, client: 'agent' }, { ...agent, client: 'agent', session: false }, { ...agent, account: 'different@example.test' }, { ...agent, returnTo: 'https://invalid.example' }, 'https://invalid.example']) {
    assert.equal((await start(invalid)).statusCode, 400);
  }
  for (const deadline of [Date.now() - 1, Date.now() + 24 * 60 * 60_000]) {
    assert.equal((await start({ ...agent, deadline })).statusCode, 410);
  }
  const resumed = await gateway(event('/api/auth/email/finish', 'POST'));
  assert.equal(resumed.statusCode, 200);
  assert.deepEqual(JSON.parse(resumed.body), { agent });
  assert.match(resumed.cookies[0], /HttpOnly/u);
  currentUser = { email: 'different@example.test' };
  const conflict = await gateway(event('/api/auth/email/finish', 'POST'));
  assert.equal(conflict.statusCode, 409);
  assert.equal(redeemed, 2);
  assert.ok(!conflict.cookies?.length);
});

test('sign-in emails identify the intended recipient in the fragment and preserve the manual code', async t => {
  const { handler } = await import('../src/sign-in-message.js');
  const original = process.env.MEMORY_PUBLIC_ORIGIN;
  process.env.MEMORY_PUBLIC_ORIGIN = 'https://mem.example.test';
  t.after(() => { if (original === undefined) delete process.env.MEMORY_PUBLIC_ORIGIN; else process.env.MEMORY_PUBLIC_ORIGIN = original; });
  const email = 'reader+sample@example.test';
  const event = { triggerSource: 'CustomMessage_Authentication', request: { userAttributes: { email }, codeParameter: '{####}' }, response: {} };
  const sent = await handler(event);
  assert.match(sent.response.emailMessage, /<img src="https:\/\/mem\.example\.test\/email-wordmark\.png"[^>]*alt="memrize\.ai"/u);
  const link = new URL(sent.response.emailMessage.match(/href="([^"]+)"/u)[1].replace('&amp;', '&').replace('{####}', '12345678'));
  assert.equal(link.origin + link.pathname, 'https://mem.example.test/email-link');
  assert.equal(link.search, '');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(link.hash.slice(1))), { code: '12345678', email });
  assert.match(sent.response.emailMessage, /<strong[^>]*>\{####\}<\/strong>[\s\S]*<a [^>]*href=/u);
  assert.equal(sent.response.emailSubject, 'Your memrize.ai sign-in code');
  const invite = { ...event, triggerSource: 'CustomMessage_AdminCreateUser', response: {} };
  assert.deepEqual((await handler(invite)).response, {});
});
