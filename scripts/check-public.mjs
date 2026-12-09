import assert from 'node:assert/strict';
const origin = new URL(process.argv[2]).origin;
async function check(path, status) {
  const response = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, status, path);
  return response;
}
assert.match(await (await check('/', 200)).text(), /Create free workspace/u);
assert.equal((await (await check('/health', 200)).json()).status, 'ok');
assert.ok((await (await check('/connect.py', 200)).text()).includes('ORIGIN = ' + JSON.stringify(origin)));
assert.ok((await (await check('/skill.py', 200)).text()).includes('ORIGIN = ' + JSON.stringify(origin)));
const projectInstaller = await (await check('/project.py', 200)).text();
assert.ok(projectInstaller.includes('ORIGIN = ' + JSON.stringify(origin)) && projectInstaller.includes('UserPromptSubmit'));
assert.match(await (await check('/chatgpt', 200)).text(), /Share in this tab/u);
for (const path of ['/chatgpt.js', '/site-tools.js', '/memory-text.js', '/skill-bundle.js', '/app.js', '/styles.css', '/landing.css', '/landing.js', '/setup.js', '/account.css', '/account.js', '/account-client.js', '/email-link.js']) await check(path, 200);
for (const path of ['/login', '/signup', '/verify-email', '/forgot-password', '/reset-password']) {
  const page = await check(path, 200);
  assert.match(await page.text(), /id="account-form"/u);
}
assert.equal((await check('/app', 303)).headers.get('location'), '/login');
for (const path of ['/api/profiles', '/api/agent/profile', '/mcp']) await check(path, 401);
const metadata = await (await check('/.well-known/oauth-protected-resource/mcp', 200)).json();
assert.equal(metadata.resource, origin + '/mcp');
const source = Buffer.from(await (await check('/download/memeriz.zip', 200)).arrayBuffer());
const logo = await check('/email-wordmark.png', 200);
assert.equal(logo.headers.get('content-type'), 'image/png');
assert.equal(Buffer.from(await logo.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
await check('/memory-network.js', 200);
assert.equal(source.readUInt32LE(0), 0x04034b50);
console.log('Public landing page, account screens, private routes, discovery, assets and ZIP passed.');
