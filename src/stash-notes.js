// Each Memrize profile gets a private, upstream Stash mount. The UUID is the
// immutable note topic. SQLite can commit a new revision without overwriting
// the file that a concurrent reader or a rolled-back transaction still needs.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const heading = '## Key facts\n';
const end = '\n<!-- end of memory -->\n';

function needsFreshMountState(root) {
  const state = join(root, 'state');
  let registry;
  try {
    registry = JSON.parse(readFileSync(join(state, 'daemon.state'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return existsSync(join(state, 'mounts'));
    if (error instanceof SyntaxError) return true;
    throw error;
  }
  if (registry?.version !== 1 || !registry.mounts) return true;
  return Object.entries(registry.mounts).some(([name, mount]) =>
    !uuid.test(name) || mount?.mount_point !== join(root, 'profiles', name));
}

export class StashNotes {
  constructor(root, binary = process.env.MEMRIZE_STASH_BIN) {
    this.root = resolve(root);
    const platform = process.platform === 'linux' ? 'linux-' + process.arch + '-gnu' : process.platform + '-' + process.arch;
    this.binary = binary || require.resolve('@strands-agents/stash-' + platform + '/bin/stash');
    const key = createHash('sha256').update(this.root).digest('hex').slice(0, 20);
    // A copied daemon registry contains absolute paths. Starting it can reopen
    // the original mounts. The notes themselves live under this.root/profiles.
    const fresh = needsFreshMountState(this.root);
    const control = '/tmp/memrize-' + process.getuid() + '-' + key + (fresh ? '-restored' : '');
    if (fresh) {
      mkdirSync(control, { recursive: true, mode: 0o700 });
      const directory = lstatSync(control);
      if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
        throw new Error('The restored Stash runtime needs a private directory owned by the current user.');
      }
    }
    this.env = { ...process.env, DO_NOT_TRACK: '1', NO_COLOR: '1', STASH_CONTROL_ROOT: control,
      STASH_DATA_ROOT: fresh ? join(control, 'state') : join(this.root, 'state') };
    for (const name of ['STRANDS_SESSION_ID', 'CODEX_THREAD_ID', 'KIRO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID']) delete this.env[name];
    this.started = new Set();
  }

  run(args, input) {
    return execFileSync(this.binary, args, { input, env: this.env, encoding: 'utf8',
      timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] });
  }

  mount(profile) {
    if (!uuid.test(profile)) throw new Error('Invalid Stash profile.');
    return join(this.root, 'profiles', profile);
  }

  start(profile) {
    const mount = this.mount(profile);
    if (this.started.has(profile)) return;
    const configs = join(this.root, 'configs');
    mkdirSync(configs, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.root, 'profiles'), { recursive: true, mode: 0o700 });
    const config = join(configs, profile + '.toml');
    writeFileSync(config, 'version = 1\nmount_point = ' + JSON.stringify(mount) + '\n[extraction]\nenabled = true\n', { mode: 0o600 });
    this.run(['create', profile, '--config', config]);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const status = this.run(['status', profile]);
      if (/state:\s*ready\b/u.test(status)) break;
      if (!/state:\s*starting\b/u.test(status) || Date.now() >= deadline) throw new Error('Stash mount is unavailable: ' + status.trim());
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    this.started.add(profile);
  }

  path(profile, ref) {
    if (!uuid.test(ref)) throw new Error('Invalid Stash revision.');
    return join(this.mount(profile), 'local', 'memories', 'memrize-' + ref + '.md');
  }

  save(profile, body, title = '') {
    this.start(profile);
    const ref = randomUUID();
    // Blockquoted lines preserve arbitrary Markdown headings inside Stash's note format.
    const label = title ? '# ' + title.replace(/\s+/gu, ' ') + '\n' : '';
    const note = label + heading + body.split('\n').map(line => '> ' + line).join('\n') + end;
    try {
      this.run(['note', 'save', profile, '--topic', 'memrize-' + ref], note);
    } catch (error) {
      this.started.delete(profile);
      throw error;
    }
    if (this.read(profile, ref) !== body) throw new Error('Stash note did not round-trip.');
    return ref;
  }

  read(profile, ref) {
    const text = readFileSync(this.path(profile, ref), 'utf8');
    const start = text.startsWith('# ') ? text.indexOf('\n') + 1 : 0;
    if (!text.startsWith(heading, start) || !text.endsWith(end)) throw new Error('Unrecognized Stash note.');
    const lines = text.slice(start + heading.length, -end.length).split('\n');
    if (lines.some(line => !line.startsWith('> '))) throw new Error('Invalid Stash note body.');
    return lines.map(line => line.slice(2)).join('\n');
  }

  sweep(profile, live) {
    const dir = join(this.mount(profile), 'local', 'memories');
    let files;
    try { files = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of files) {
      if (!name.startsWith('memrize-') || !name.endsWith('.md')) continue;
      const ref = name.slice(8, -3);
      if (uuid.test(ref) && !live.has(ref)) rmSync(this.path(profile, ref), { force: true });
    }
  }
}
