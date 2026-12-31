import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('the hosted Crew download contains only the licensed app and matches the source release', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'memrize-crew-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app.zip'), source = join(dir, 'source.zip');
  execFileSync('sh', ['scripts/package-source.sh', source, app]);
  const contents = zip => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').sort();
  const file = (zip, name) => execFileSync('unzip', ['-p', zip, name]);
  const names = ['app.json', 'bindings.py', 'memrize.py', 'server.py', 'ui/setup.mjs'];
  const kit = 'integrations/kiro-crew/';
  const prefix = 'memeriz/' + kit;
  assert.deepEqual(contents(app), ['LICENSE', ...names].map(name => 'memrize/' + name));
  assert.deepEqual(file(app, 'memrize/LICENSE'), readFileSync('LICENSE'));
  const expected = ['.gitignore', 'README.md', 'BENCHMARK.md', 'tests/fixture.mjs', 'tests/verify.py',
    ...names.map(name => 'app/' + name)];
  assert.deepEqual(contents(source).filter(name => name.startsWith(prefix) && !name.endsWith('/')),
    expected.map(name => prefix + name).sort());
  for (const name of names) {
    const bytes = file(app, 'memrize/' + name);
    assert.deepEqual(bytes, file(source, prefix + 'app/' + name));
    assert.deepEqual(bytes, readFileSync(kit + 'app/' + name));
  }

  // Exercise the actual download routes without putting ZIPs into public/ in the checkout.
  execFileSync('unzip', ['-q', source, 'memeriz/src/*', 'memeriz/public/*', 'memeriz/package.json', '-d', dir]);
  const stage = join(dir, 'memeriz');
  symlinkSync(join(process.cwd(), 'node_modules'), join(stage, 'node_modules'), 'dir');
  const { createApp } = await import(pathToFileURL(join(stage, 'src/http.js')));
  const server = createApp(null, { hosted: { origin: 'https://fixture.example.test' } }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  for (const [name, path] of [['memeriz.zip', source], ['memrize-kiro-crew.zip', app]]) {
    copyFileSync(path, join(stage, 'public', name));
    const request = get('http://127.0.0.1:' + server.address().port + '/download/' + name,
      { headers: { Host: 'fixture.example.test', 'X-Forwarded-Proto': 'https' } });
    const [response] = await once(request, 'response');
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'application/zip');
    assert.equal(response.headers['content-disposition'], 'attachment; filename="' + name + '"');
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    assert.ok(Buffer.concat(chunks).equals(readFileSync(path)));
  }
});
