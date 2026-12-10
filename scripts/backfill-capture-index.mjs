import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [mode, functionName] = process.argv.slice(2);
if (!['backfill', 'verify'].includes(mode) || !functionName) {
  throw new Error('Usage: node scripts/backfill-capture-index.mjs backfill|verify FUNCTION_NAME');
}
const temp = mkdtempSync(join(tmpdir(), 'memrize-index-'));
const output = join(temp, 'response.json');
function invoke(event) {
  const metadata = execFileSync('aws', ['lambda', 'invoke', '--function-name', functionName,
    '--region', process.env.AWS_REGION || 'us-east-2', '--cli-binary-format', 'raw-in-base64-out',
    '--payload', JSON.stringify(event), '--output', 'json', output], { encoding: 'utf8' });
  if (JSON.parse(metadata).FunctionError) throw new Error('Operator Lambda failed. The pass can be retried.');
  return JSON.parse(readFileSync(output, 'utf8'));
}

try {
  const counts = { profiles: 0 };
  let cursor;
  do {
    const page = invoke({ mode: 'profiles', cursor });
    for (const { userId, profileId } of page.profiles) {
      counts.profiles++;
      let profileCursor;
      do {
        const result = invoke({ mode, userId, profileId, cursor: profileCursor });
        for (const [key, value] of Object.entries(result.counts)) counts[key] = (counts[key] ?? 0) + value;
        profileCursor = result.cursor;
      } while (profileCursor);
    }
    cursor = page.cursor;
  } while (cursor);
  console.log(JSON.stringify(counts));
  if (counts.notReady || counts.mismatches) process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
