import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deploy } from '../scripts/github-release.mjs';

const bytes = Buffer.from('synthetic release');
const digest = createHash('sha256').update(bytes).digest('hex');
const previous = 'a'.repeat(64);
const key = hash => 'releases/' + hash + '.zip';
const checksum = hash => Buffer.from(hash, 'hex').toString('base64');
const arg = (args, name) => args[args.indexOf('--' + name) + 1];

function fixture(t, { origin = 'https://memrize.ai', exists, corrupt, drift, stale, deployed, nightly } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memrize-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'release.zip');
  writeFileSync(file, bytes);
  const calls = [], verified = [];
  let active = deployed ? digest : previous;
  function run(service, operation, ...args) {
    calls.push({ operation, args });
    switch (service + ' ' + operation) {
      case 'cloudformation describe-stacks':
        return { Stacks: [{ StackName: 'Memeriz', StackStatus: 'UPDATE_COMPLETE',
          StackId: 'arn:aws:cloudformation:us-east-2:123456789012:stack/Memeriz/fixture',
          Parameters: [
            { ParameterKey: 'RegionalEdgeOrigin', ParameterValue: 'example' },
            { ParameterKey: 'RegionalEdgeToken', ParameterValue: '****' },
            { ParameterKey: 'ReleaseKey', ParameterValue: key(active) },
            ...(nightly !== undefined ? [{ ParameterKey: 'NightlyConsolidation', ParameterValue: String(nightly) }] : []),
          ],
          Outputs: [{ OutputKey: 'WorkspaceUrl', OutputValue: origin }, { OutputKey: 'AssetsBucket', OutputValue: 'bucket' }],
        }] };
      case 'cloudformation describe-stack-resource':
        return 'fn-' + arg(args, 'logical-resource-id');
      case 'lambda get-function-configuration': {
        const name = arg(args, 'function-name').slice('fn-'.length);
        if (active === digest) verified.push(name);
        const mismatch = active === digest ? stale === name : drift === name;
        return { State: 'Active', LastUpdateStatus: 'Successful', CodeSha256: checksum(mismatch ? 'b'.repeat(64) : active) };
      }
      case 's3api put-object':
        if (exists) throw Object.assign(new Error(), { code: 'PreconditionFailed' });
        return {};
      case 's3api head-object':
        return { ContentLength: bytes.length, ChecksumSHA256: checksum(corrupt ? previous : digest) };
      case 'cloudformation update-stack': return {};
      case 'cloudformation wait':
        assert.equal(args[0], 'stack-update-complete');
        active = digest;
        return;
      default: assert.fail('Unexpected AWS call ' + service + ' ' + operation);
    }
  }
  return { file, run, calls, verified };
}

test('missing or tampered release fails before AWS access', t => {
  const { file, calls, run } = fixture(t);
  assert.throws(() => deploy(file + '.missing', digest, run), { code: 'ENOENT' });
  assert.throws(() => deploy(file, previous, run), /artifact checksum mismatch/);
  assert.deepEqual(calls, []);
});

test('release uses an immutable object and preserves every unrelated stack parameter', t => {
  const { file, run, calls, verified } = fixture(t);
  deploy(file, digest, run);
  const put = calls.find(c => c.operation === 'put-object').args;
  assert.equal(arg(put, 'key'), key(digest));
  assert.equal(arg(put, 'if-none-match'), '*');
  assert.equal(arg(put, 'checksum-sha256'), checksum(digest));
  const update = calls.find(c => c.operation === 'update-stack').args;
  assert.ok(update.includes('--use-previous-template'));
  assert.deepEqual(JSON.parse(arg(update, 'parameters')), [
    { ParameterKey: 'RegionalEdgeOrigin', UsePreviousValue: true },
    { ParameterKey: 'RegionalEdgeToken', UsePreviousValue: true },
    { ParameterKey: 'ReleaseKey', ParameterValue: key(digest) },
  ]);
  assert.deepEqual(verified.sort(), ['SignInMessage', 'Workspace']);
});

test('reject a different site or drift before writing a release', t => {
  for (const options of [{ origin: 'https://other.invalid' }, { drift: 'SignInMessage' }, { drift: 'Workspace' }]) {
    const { file, run, calls } = fixture(t, options);
    assert.throws(() => deploy(file, digest, run), options.drift ? /differs from the stack/ : /Unexpected deployment target/);
    assert.ok(!calls.some(c => ['put-object', 'update-stack'].includes(c.operation)));
  }
});

test('reuse a pre-existing release only when its checksum matches', t => {
  for (const corrupt of [false, true]) {
    const { file, run, calls } = fixture(t, { exists: true, corrupt });
    const release = () => deploy(file, digest, run);
    if (corrupt) assert.throws(release, /Stored release checksum mismatch/);
    else release();
    assert.equal(calls.some(c => c.operation === 'update-stack'), !corrupt);
  }
});

test('replaying an active release verifies the object and both functions without another stack update', t => {
  const { file, run, calls, verified } = fixture(t, { deployed: true, exists: true });
  deploy(file, digest, run);
  assert.ok(calls.some(c => c.operation === 'head-object'));
  assert.ok(!calls.some(c => c.operation === 'update-stack'));
  assert.deepEqual(verified.sort(), ['SignInMessage', 'Workspace']);
});

test('a completed update is insufficient if either function still has different code', t => {
  for (const stale of ['Workspace', 'SignInMessage']) {
    const { file, run, verified } = fixture(t, { stale });
    assert.throws(() => deploy(file, digest, run), /differs from the stack/);
    assert.ok(verified.includes(stale));
  }
});

test('verify the worker checksum only when the stack has nightly processing enabled', t => {
  for (const nightly of [false, true]) {
    const { file, run, verified } = fixture(t, { nightly, stale: 'ConsolidationWorker' });
    if (nightly) assert.throws(() => deploy(file, digest, run), /ConsolidationWorker is unhealthy/);
    else deploy(file, digest, run);
    assert.equal(verified.includes('ConsolidationWorker'), nightly);
  }
});
