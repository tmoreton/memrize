import { resolve } from 'node:path';
import { profileNamespace } from '../src/agentcore-records.js';

const [arn, owner, profile, mount] = process.argv.slice(2);
if (!/^arn:[a-z0-9-]+:bedrock-agentcore:[a-z0-9-]+:\d{12}:memory\/[A-Za-z0-9_-]+$/u.test(arn) || !owner || !profile || !mount) {
  throw new Error('Usage: node scripts/stash-cloud-config.mjs MEMORY_ARN OWNER_ID PROFILE_ID MOUNT_DIRECTORY');
}
console.log(['version = 1', 'mount_point = ' + JSON.stringify(resolve(mount)), '[sources.memrize]',
  'kind = "agentcore-memory"', 'arn = ' + JSON.stringify(arn), 'auth = { sigv4 = {} }',
  'namespaces = [' + JSON.stringify(profileNamespace(owner, profile)) + ']'].join('\n'));
