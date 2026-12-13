import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createGatewayHandler } from '../src/gateway.js';

test('hosted OCR bundles fit the gateway, limit Wasm execution to the worker and serve intact language data', async () => {
  const apiDomain = 'workspace.example.test';
  const gateway = createGatewayHandler({ apiId: 'test', apiDomain, hosted: { origin: 'https://' + apiDomain, user: () => null } });
  const get = name => gateway({
    version: '2.0', rawPath: '/ocr/' + name, rawQueryString: '', headers: {},
    requestContext: { apiId: 'test', domainName: apiDomain, stage: '$default', http: { method: 'GET' } },
  });
  for (const name of ['scan.js', 'reader.js', 'worker.js', 'core.js', 'pdf.js', 'eng.traineddata']) {
    const result = await get(name);
    assert.equal(result.statusCode, 200, name);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 6 * 1024 * 1024);
    assert.equal(result.headers['content-security-policy'].includes('wasm-unsafe-eval'), name === 'worker.js');
    if (name === 'eng.traineddata') {
      assert.equal(result.headers['content-encoding'], 'gzip');
      assert.equal(result.isBase64Encoded, true);
      assert.ok(gunzipSync(Buffer.from(result.body, 'base64')).length > 1000000);
    } else assert.match(result.headers['content-type'], /javascript/u);
  }
  assert.ok([401, 404].includes((await get('package.json')).statusCode));
});
