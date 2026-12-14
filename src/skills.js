import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { parseDocument } from 'yaml';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';

export const skillName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u).max(64);
export const skillVersion = z.string().regex(/^[a-f0-9]{64}$/u);
const file = z.strictObject({
  path: z.string().max(220).regex(/^(?:[\w-][\w. -]*\/)*[\w-][\w. -]*$/u),
  data: z.string().max(262144).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
});
export const skillBundle = z.strictObject({ name: skillName, files: z.array(file).min(1).max(64) }).superRefine((bundle, ctx) => {
  const names = bundle.files.map(f => f.path.toLowerCase());
  const md = bundle.files.find(f => f.path === 'SKILL.md');
  if (!md || !Buffer.from(md.data, 'base64').length || new Set(names).size !== names.length ||
      names.some(n => names.some(other => other.startsWith(n + '/'))) ||
      bundle.files.reduce((sum, f) => sum + f.data.length, 0) > 262144) {
    ctx.addIssue({ code: 'custom', message: 'Include SKILL.md and up to 192 KiB of files with unique paths.' });
  }
});

// Existing pins remain readable even when an older upload lacks agent metadata.
export const publishableSkill = skillBundle.superRefine(({ name, files }, ctx) => {
  const md = files.find(f => f.path === 'SKILL.md');
  if (!md) return;
  const text = Buffer.from(md.data, 'base64').toString('utf8').replaceAll('\r\n', '\n');
  const front = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/u.exec(text);
  if (front) {
    try {
      const doc = parseDocument(front[1], { schema: 'core' });
      const meta = doc.toJS({ maxAliasCount: 0 });
      if (!doc.errors.length && meta?.name === name && typeof meta.description === 'string' &&
          meta.description.trim() && [...meta.description].length <= 1024) return;
    } catch { /* Report the same actionable validation error for malformed YAML. */ }
  }
  ctx.addIssue({ code: 'custom', path: ['files'], message: 'SKILL.md needs YAML frontmatter with a name matching the folder and a description of 1–1024 characters.' });
});

export function canonical(input) {
  const { name, files } = skillBundle.parse(input);
  const body = JSON.stringify({ name, files: files.toSorted((a,b) => a.path < b.path ? -1 : 1) });
  return { name, body, version: createHash('sha256').update(body).digest('hex') };
}

function scope(owner, profile) {
  return createHash('sha256').update(JSON.stringify([owner, profile])).digest('hex');
}

export class LocalSkills {
  constructor(root) { this.root = root; }
  async removeProfile(owner, profile) {
    await rm(join(this.root, scope(owner, profile)), { recursive: true, force: true });
  }
  async publish(owner, profile, input) {
    const { name, version } = canonical(publishableSkill.parse(input));
    const dir = join(this.root, scope(owner, profile), name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, '.upload-' + randomUUID());
    await mkdir(tmp, { mode: 0o700 });
    try {
      for (const f of input.files) {
        await mkdir(dirname(join(tmp, f.path)), { recursive: true, mode: 0o700 });
        await writeFile(join(tmp, f.path), Buffer.from(f.data, 'base64'), { mode: 0o600 });
      }
      try { await rename(tmp, join(dir, version)); }
      catch (e) { if (!['ENOTEMPTY','EEXIST'].includes(e.code)) throw e; }
    } finally { await rm(tmp, { recursive: true, force: true }); }
    return { name, version };
  }
  async list(owner, profile, { details = false } = {}) {
    const root = join(this.root, scope(owner, profile));
    const items = [];
    for (const name of await directories(root)) if (skillName.safeParse(name).success) {
      for (const version of await directories(join(root, name))) if (skillVersion.safeParse(version).success) {
        const pin = { name, version };
        if (details) pin.updatedAt = Math.trunc((await stat(join(root, name, version))).mtimeMs);
        items.push(pin);
      }
    }
    return items;
  }
  async get(owner, profile, name, version) {
    const root = join(this.root, scope(owner, profile), skillName.parse(name), skillVersion.parse(version));
    const files = [];
    async function walk(prefix) {
      for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (entry.isDirectory()) await walk(path + '/');
        if (entry.isFile()) files.push({ path, data: (await readFile(join(root, path))).toString('base64') });
      }
    }
    try { await walk(''); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const bundle = { name, files };
    if (canonical(bundle).version !== version) throw new Error('Installed skill content changed.');
    return bundle;
  }
}

async function directories(root) {
  try { return (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

export class CloudSkills {
  constructor(client, bucket) { this.client = client; this.bucket = bucket; }
  async publish(owner, profile, input) {
    const { name, body, version } = canonical(publishableSkill.parse(input));
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: 'skills/' + scope(owner, profile) + '/' + name + '/' + version,
      Body: body, ContentType: 'application/json' }));
    return { name, version };
  }
  async list(owner, profile, { details = false } = {}) {
    const prefix = 'skills/' + scope(owner, profile) + '/';
    const items = [];
    let next;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: next }));
      for (const object of page.Contents ?? []) {
        const [name, version] = object.Key.slice(prefix.length).split('/');
        if (skillName.safeParse(name).success && skillVersion.safeParse(version).success) {
          const pin = { name, version };
          if (details) pin.updatedAt = object.LastModified.getTime();
          items.push(pin);
        }
      }
      next = page.NextContinuationToken;
    } while (next);
    return items;
  }
  async get(owner, profile, name, version) {
    const key = 'skills/' + scope(owner, profile) + '/' + skillName.parse(name) + '/' + skillVersion.parse(version);
    try {
      const reply = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const value = JSON.parse(await reply.Body.transformToString());
      if (canonical(value).version !== version || value.name !== name) throw new Error('Skill version mismatch.');
      return value;
    } catch (e) { if (e.name === 'NoSuchKey') return null; throw e; }
  }
}
