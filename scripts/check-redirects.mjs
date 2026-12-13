import assert from 'node:assert/strict';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';

// Before cutover, resolve the distribution directly while retaining the real
// HTTP Host and TLS server name. Never disable certificate verification.
const site = new URL(process.argv[2]);
assert.equal(site.protocol, 'https:');
assert.equal(site.href, site.origin + '/');
assert.equal(site.port, '');
const target = process.argv[3];
if (target) assert.match(target, /^[a-z0-9]+\.cloudfront\.net$/u);

async function check(protocol, host, path, status, method = 'GET') {
  const client = protocol === 'https' ? https : http;
  const response = await new Promise((resolve, reject) => {
    client.request({
      hostname: host, method, path, signal: AbortSignal.timeout(15000),
      lookup: target ? (_name, options, callback) => lookup(target, options, callback) : undefined,
    }, resolve).on('error', reject).end();
  });
  response.resume();
  const label = method + ' ' + protocol + '://' + host + path;
  assert.equal(response.statusCode, status, label);
  if (protocol === 'https') {
    assert.ok(response.headers['x-amz-cf-id'], 'Expected CloudFront for ' + label);
    assert.doesNotMatch(response.headers['x-cache'] ?? '', /\bHit from cloudfront\b/iu);
    assert.ok(!response.headers['x-memrize-edge']);
  }
  return response.headers;
}

const apex = site.hostname;
const www = 'www.' + apex;
const path = '/guides?utm_source=release&example=a%2Fb&example=c%20d';
for (const host of [apex, www]) {
  for (const [method, route, status] of [['GET', '/', 301], ['GET', path, 301], ['HEAD', path, 301], ['OPTIONS', '/health', 307]]) {
    const { location } = await check('http', host, route, status, method);
    assert.equal(location, 'https://' + host + route);
  }
}
assert.equal((await check('https', www, path, 308)).location, site.origin + path);
await check('https', apex, path, 200);
await check('https', apex, '/health', 200);
assert.equal((await check('https', apex, '/app', 303)).location, '/login');
for (const route of ['/api/profiles', '/api/agent/profile', '/mcp']) {
  const headers = await check('https', apex, route, 401);
  assert.equal(headers['cache-control'], 'no-store');
  assert.ok(headers['www-authenticate'], route);
}
const login = await check('https', apex, '/auth/managed', 303);
assert.equal(new URL(login.location).searchParams.get('redirect_uri'), site.origin + '/auth/callback');
assert.ok(login['set-cookie']?.some(cookie => cookie.startsWith('__Host-memory-login=') && cookie.includes('Secure') && cookie.includes('HttpOnly')));
assert.equal(login['cache-control'], 'no-store');
console.log('Both HTTPS upgrades, canonical host, encoded queries, sign-in cookie and unauthenticated API checks passed.');
