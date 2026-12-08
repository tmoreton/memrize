import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { skillBundle } from '../src/skills.js';

const [file, client, directory] = process.argv.slice(2);
const destinations = { codex: join(homedir(), '.agents', 'skills'), claude: join(homedir(), '.claude', 'skills') };
if (!file || (!Object.hasOwn(destinations, client) && !(client === 'strands' && directory))) {
  throw new Error('Usage: npm run skill:install -- BUNDLE.json codex|claude, or BUNDLE.json strands SKILLS_DIRECTORY');
}
const bundle = skillBundle.parse(JSON.parse(await readFile(file, 'utf8')));
const root = client === 'strands' ? resolve(directory) : destinations[client];
await mkdir(root, { mode: 0o700, recursive: true });
const dest = join(root, bundle.name);
const tmp = await mkdtemp(join(root, '.memrize-install-'));
try {
  for (const f of bundle.files) {
    const path = join(tmp, f.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, Buffer.from(f.data, 'base64'), { mode: 0o600 });
  }
  try { await rename(tmp, dest); } catch (err) {
    if (['ENOTEMPTY', 'EEXIST'].includes(err.code)) throw new Error('A skill already exists at ' + dest + '. Move the existing folder aside before installing this version.');
    throw err;
  }
  console.log('Installed ' + dest);
} finally { await rm(tmp, { recursive: true, force: true }); }
