import assert from 'node:assert/strict';
import test from 'node:test';

// Run the browser entry point with an isolated document and storage.
async function openLink(t, response, prerendering = false, pendingEmail, path, setup) {
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), { value: '', focus() { document.activeElement = this; } }));
    return nodes.get(id);
  };
  const document = Object.assign(new EventTarget(), { prerendering, getElementById });
  const requests = [], redirects = [];
  const session = new Map(setup ? [['memeriz-pair', '#agent=' + encodeURIComponent(JSON.stringify(setup))]] : []);
  const globals = {
    document, window: new EventTarget(), history: { replaceState() {} },
    sessionStorage: { getItem: k => session.get(k), setItem: (k,v) => session.set(k,v), removeItem: k => session.delete(k) },
    localStorage: { getItem: () => pendingEmail ? JSON.stringify({ email: pendingEmail, expires: Date.now() + 60000, agentId: setup?.id }) : null, setItem() {}, removeItem() {} },
    location: { pathname: path || (pendingEmail ? '/login' : '/email-link'), hash: pendingEmail || path ? '' : '#code=87654321&email=test%2Bqa%40example.test', replace: path => redirects.push(path) },
  };
  for (const [name, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    });
  }
  t.mock.method(globalThis, 'fetch', async (path, req) => {
    requests.push({ path, body: JSON.parse(req.body) });
    return response;
  });
  await import('../public/email-link.js?' + encodeURIComponent(t.name));
  await new Promise(resolve => setImmediate(resolve));
  return { document, nodes, requests, redirects, session };
}

const agent = { id: '12e45678-e89b-42d3-a456-426614174000', client: 'claude', profile: 'Work', hash: 'a'.repeat(64),
  access: 'read', session: true, deadline: Date.now() + 10 * 60_000 };

test('agent sign-in attaches the pending consent to the email requested in its original tab', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { nodes, requests } = await openLink(t, new Response(null, { status: 202 }), false, null, '/login', agent);
  nodes.get('email').value = 'test@example.test';
  nodes.get('account-form').dispatchEvent(new Event('submit'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [{ path: '/api/auth/email/start', body: { email: 'test@example.test', agent } }]);
  assert.match(nodes.get('intro').textContent, /open the link on another device/u);
});

test('a verified email opens the original agent approval on the device that redeemed it', async t => {
  const { requests, redirects } = await openLink(t, Response.json({ agent }));
  assert.deepEqual(requests[0].body, { email: 'test+qa@example.test', code: '87654321' });
  assert.deepEqual(redirects, ['/connect#agent=' + encodeURIComponent(JSON.stringify(agent))]);
});

test('a matching background tab hands consent to the active email tab', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const email = 'test@example.test';
  const { requests, redirects, session, nodes } = await openLink(t, new Response(null, { status: 204 }), false, email, '/login', agent);
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'memrize-email-completed',
    newValue: JSON.stringify({ email, agentId: agent.id }) }));
  assert.deepEqual(requests, []);
  assert.deepEqual(redirects, []);
  assert.equal(nodes.get('account-form').hidden, true);
  assert.equal(session.size, 0);
});

test('a different pending setup can still be reviewed after another tab signs in', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const email = 'test@example.test';
  const { redirects, nodes } = await openLink(t, new Response(null, { status: 204 }), false, email, '/login', agent);
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'memrize-email-completed',
    newValue: JSON.stringify({ email, agentId: 'another-agent' }) }));
  assert.deepEqual(redirects, []);
  assert.equal(nodes.get('code-field').hidden, true);
  const url = new URL(nodes.get('current-account').href, 'https://mem.example.test');
  assert.equal(url.pathname, '/connect');
  assert.deepEqual(JSON.parse(decodeURIComponent(url.hash.slice('#agent='.length))), agent);
});

test('manual code entry requests the approval started in this tab', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const email = 'test@example.test';
  const { requests, nodes, redirects } = await openLink(t, Response.json({ agent }), false, email, '/login', agent);
  nodes.get('code').value = '123456';
  nodes.get('account-form').dispatchEvent(new Event('submit'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests[0].body, { email, code: '123456', agentId: agent.id });
  assert.deepEqual(redirects, ['/connect#agent=' + encodeURIComponent(JSON.stringify(agent))]);
});

test('a valid email for an expired agent request directs the user back to setup', async t => {
  const { redirects, nodes } = await openLink(t, Response.json({ expiredAgentId: agent.id }));
  assert.deepEqual(redirects, []);
  assert.match(nodes.get('heading').textContent, /request expired/u);
  assert.match(nodes.get('intro').textContent, /ask for a new approval link/u);
});

test('a fresh browser opens the workspace directly from an email link', async t => {
  const { nodes, requests, redirects } = await openLink(t, new Response(null, { status: 204 }));
  assert.deepEqual(requests, [{ path: '/api/auth/email/finish', body: { email: 'test+qa@example.test', code: '87654321' } }]);
  assert.deepEqual(redirects, ['/app']);
  assert.equal(nodes.get('account-form').hidden, true);
});

test('ordinary email verification clears an unrelated agent request left in this tab', async t => {
  const { requests, redirects, session } = await openLink(t, new Response(null, { status: 204 }), false, null, null, agent);
  assert.equal(requests[0].body.agentId, undefined);
  assert.equal(session.size, 0);
  assert.deepEqual(redirects, ['/app']);
});

test('a prerender waits for activation and a used link offers a replacement', async t => {
  const { document, nodes, requests, redirects } = await openLink(t, Response.json({ error: 'Link already used.' }, { status: 400 }), true);
  assert.equal(requests.length, 0);
  document.prerendering = false;
  document.dispatchEvent(new Event('prerenderingchange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.deepEqual(redirects, []);
  assert.equal(nodes.get('form-error').textContent, 'Link already used.');
  assert.equal(nodes.get('submit').textContent, 'Email me a new code');
  assert.equal(nodes.get('email-field').hidden, true);
});

test('a pending sign-in opens a focused code field and accepts a code with leading zeroes', async t => {
  const email = 'test@example.test';
  const { nodes, document, requests, redirects } = await openLink(t, new Response(null, { status: 204 }), false, email);
  const code = nodes.get('code');
  assert.equal(nodes.get('code-field').hidden, false);
  assert.equal(document.activeElement, code);
  assert.equal(nodes.get('email-field').hidden, true);
  assert.equal(requests.length, 0);
  code.value = '01234567';
  nodes.get('account-form').dispatchEvent(new Event('submit'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [{ path: '/api/auth/email/finish', body: { email, code: '01234567' } }]);
  assert.deepEqual(redirects, ['/app']);
});

test('signup keeps its purpose visible and waits a minute before offering another email', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { nodes, requests, document } = await openLink(t, new Response(null, { status: 204 }), false, null, '/signup');
  assert.equal(nodes.get('heading').textContent, 'Create your free workspace');
  nodes.get('email').value = 'signup@example.test';
  nodes.get('account-form').dispatchEvent(new Event('submit'));
  assert.equal(nodes.get('status').textContent, 'Sending your email…');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.activeElement, nodes.get('code'));
  assert.equal(nodes.get('status').hidden, true);
  assert.equal(nodes.get('resend').disabled, true);
  t.mock.timers.tick(60_000);
  assert.equal(nodes.get('resend').disabled, false);
  assert.equal(nodes.get('resend').textContent, 'Resend code');
  assert.deepEqual(requests.map(r => r.path), ['/api/auth/email/start']);
});
