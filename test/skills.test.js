import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { S3Client, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { LocalSkills, CloudSkills, skillBundle } from '../src/skills.js';

const input = { name: 'release-check', files: [
  { path: 'SKILL.md', data: Buffer.from('---\nname: release-check\ndescription: Review a release.\n---\nCheck the version.').toString('base64') },
  { path: 'assets/icon.bin', data: Buffer.from([0, 255, 1]).toString('base64') },
] };

async function skillContract(store) {
  const published = await store.publish('qa', 'one', input);
  assert.deepEqual(await store.publish('qa', 'one', { ...input, files: input.files.toReversed() }), published);
  assert.deepEqual(await store.list('qa', 'one'), [published]);
  assert.deepEqual(await store.list('qa', 'two'), []);
  assert.equal(await store.get('another', 'one', published.name, published.version), null);
  const copy = await store.get('qa', 'one', published.name, published.version);
  assert.deepEqual(copy.files.toSorted((a,b) => a.path.localeCompare(b.path)), input.files.toSorted((a,b) => a.path.localeCompare(b.path)));
  const edited = { ...input, files: input.files.slice(0, 1) };
  assert.notEqual((await store.publish('qa', 'one', edited)).version, published.version);
}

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
