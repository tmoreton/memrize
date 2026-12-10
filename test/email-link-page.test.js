import assert from 'node:assert/strict';
import test from 'node:test';

// Run the browser entry point with an isolated document and storage.
async function openLink(t, response, prerendering = false, pendingEmail, path) {
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), { value: '', focus() { document.activeElement = this; } }));
    return nodes.get(id);
  };
  const document = Object.assign(new EventTarget(), { prerendering, getElementById });
  const requests = [], redirects = [];
  const globals = {
    document, window: new EventTarget(), history: { replaceState() {} },
    localStorage: { getItem: () => pendingEmail ? JSON.stringify({ email: pendingEmail, expires: Date.now() + 60000 }) : null, setItem() {}, removeItem() {} },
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
  return { document, nodes, requests, redirects };
}

test('a fresh browser opens the workspace directly from an email link', async t => {
  const { nodes, requests, redirects } = await openLink(t, new Response(null, { status: 204 }));
  assert.deepEqual(requests, [{ path: '/api/auth/email/finish', body: { email: 'test+qa@example.test', code: '87654321' } }]);
  assert.deepEqual(redirects, ['/app']);
  assert.equal(nodes.get('account-form').hidden, true);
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
