import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { S3Client, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { LocalSkills, CloudSkills, skillBundle, canonical, publishableSkill } from '../src/skills.js';
import { decodeSkillFile, skillFromFolder, skillFromText, skillRows } from '../public/skill-bundle.js';

const input = { name: 'release-check', files: [
  { path: 'SKILL.md', data: Buffer.from('---\nname: release-check\ndescription: Review a release.\n---\nCheck the version.').toString('base64') },
  { path: 'assets/icon.bin', data: Buffer.from([0, 255, 1]).toString('base64') },
] };

async function skillContract(store) {
  const published = await store.publish('qa', 'one', input);
  assert.deepEqual(await store.publish('qa', 'one', { ...input, files: input.files.toReversed() }), published);
  assert.deepEqual(await store.list('qa', 'one'), [published]);
  const [detail] = await store.list('qa', 'one', { details: true });
  assert.deepEqual({ name: detail.name, version: detail.version }, published);
  assert.ok(Number.isFinite(detail.updatedAt) && detail.updatedAt > 0);
  assert.deepEqual(await store.list('qa', 'two'), []);
  assert.equal(await store.get('another', 'one', published.name, published.version), null);
  const copy = await store.get('qa', 'one', published.name, published.version);
  assert.deepEqual(copy.files.toSorted((a,b) => a.path.localeCompare(b.path)), input.files.toSorted((a,b) => a.path.localeCompare(b.path)));
  const edited = { ...input, files: input.files.slice(0, 1) };
  assert.notEqual((await store.publish('qa', 'one', edited)).version, published.version);
}

test('dashboard authors valid Markdown with Unicode and imports folders without changing binary files', async () => {
  const typed = skillFromText('release-check', 'Check a release: "Café" #42', 'Check the version.\n\nReview the résumé.');
  assert.deepEqual(publishableSkill.parse(typed), typed);
  assert.match(decodeSkillFile(typed.files[0]).text, /Review the résumé\./u);
  assert.throws(() => skillFromText('release-check', '  ', 'Check it.'));
  const selection = input.files.map(file => {
    const bytes = Buffer.from(file.data, 'base64');
    return { name: file.path.split('/').at(-1), webkitRelativePath: input.name + '/' + file.path,
      size: bytes.length, arrayBuffer: async () => Uint8Array.from(bytes).buffer };
  });
  const uploaded = await skillFromFolder([...selection, { name: '.DS_Store' }]);
  assert.deepEqual(uploaded, input);
  const asset = decodeSkillFile(uploaded.files[1]);
  assert.deepEqual([...asset.bytes], [0, 255, 1]);
  assert.equal(asset.text, null);
});

test('dashboard discovers older pins, including legacy instructions, across S3 listing pages', async () => {
  const name = 'release-check';
  const legacy = { name, files: [{ path: 'SKILL.md', data: 'b2xk' }] };
  const oldPin = canonical(legacy).version;
  const newPin = canonical(input).version;
  const client = { send: async ({ input: request }) => {
    if (request.Key) return { Body: { transformToString: async () => JSON.stringify(legacy) } };
    const entry = (name, version, time) => ({ Key: request.Prefix + name + '/' + version, LastModified: new Date(time) });
    if (request.ContinuationToken) return { Contents: [entry(name, newPin, 3000)] };
    const others = Array.from({ length: 999 }, (_, i) => entry('skill-' + i, newPin, 2000));
    return { Contents: [entry(name, oldPin, 1000), ...others], NextContinuationToken: 'second-page' };
  } };
  const storage = new CloudSkills(client, 'test');
  const pins = await storage.list('owner', 'profile', { details: true });
  const rows = skillRows(pins, '');
  assert.equal(rows.length, 1000);
  assert.deepEqual(rows[0].versions.map(pin => pin.version), [newPin, oldPin]);
  assert.equal(skillRows(pins, 'RELEASE check')[0].selected.version, newPin);
  assert.equal(skillRows(pins, oldPin)[0].selected.version, oldPin);
  assert.equal(skillRows(pins, 'unknown').length, 0);
  const bundle = await storage.get('owner', 'profile', name, oldPin);
  assert.equal(decodeSkillFile(bundle.files[0]).text, 'old');
});

test('versioned local skills, scoped reads, safe paths and installation', async t => {
  const root = await mkdtemp('/tmp/memrize-skills-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await skillContract(new LocalSkills(join(root, 'files')));
  for (const path of ['../secret', '/absolute', 'dir/../file', 'a\\b', '.git/config']) {
    assert.equal(skillBundle.safeParse({ ...input, files: [...input.files, { path, data: '' }] }).success, false);
  }
  const bundle = join(root, 'skill.json'), target = join(root, 'agent');
  await writeFile(bundle, JSON.stringify(input));
  execFileSync(process.execPath, ['scripts/install-skill.mjs', bundle, 'strands', target]);
  assert.deepEqual(await readFile(join(target, input.name, 'assets/icon.bin')), Buffer.from([0, 255, 1]));
});

test('private S3 skill versions and profile isolation', { skip: !process.env.MEMRIZE_QA_BUCKET }, async () => {
  const bucket = process.env.MEMRIZE_QA_BUCKET;
  assert.match(bucket, /^memrize-stash-qa-/u);
  const client = new S3Client({});
  try { await skillContract(new CloudSkills(client, bucket)); }
  finally {
    const { Contents } = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: 'skills/' }));
    for (const { Key } of Contents ?? []) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
  }
});
