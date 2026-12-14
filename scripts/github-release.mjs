// Application releases for the existing regional workspace. No npm dependencies in the AWS job.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const stackName = 'Memeriz';
const region = 'us-east-2';

function aws(service, operation, ...args) {
  try {
    const output = execFileSync('aws', [service, operation, ...args, '--region', region, '--output', 'json', '--no-cli-pager'],
      { encoding: 'utf8', stdio: 'pipe' });
    return output.trim() ? JSON.parse(output) : null;
  } catch (error) {
    // Raw output can include stack parameters, environment variables or account details.
    const code = error.stderr?.match(/An error occurred \(([\w.-]+)\)/u)?.[1] || 'command failed';
    throw Object.assign(new Error(`${service} ${operation}: ${code}`), { code });
  }
}

function workspace(run) {
  const [stack] = run('cloudformation', 'describe-stacks', '--stack-name', stackName).Stacks;
  const output = key => stack.Outputs.find(item => item.OutputKey === key)?.OutputValue;
  const parameter = key => stack.Parameters.find(item => item.ParameterKey === key)?.ParameterValue;
  assert.ok(['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus),
    'Wait for a stable workspace stack before deploying');
  assert.ok(stack.StackName === stackName && stack.StackId && !stack.RoleARN && parameter('RegionalEdgeOrigin') &&
    output('WorkspaceUrl') === 'https://memrize.ai' && output('AssetsBucket'), 'Unexpected deployment target');
  const key = parameter('ReleaseKey');
  assert.ok(/^releases\/[a-f0-9]{64}\.zip$/u.test(key), 'Expected an existing content-addressed release');
  return { stack, bucket: output('AssetsBucket'), key };
}

function verifyFunctions(run, stack, key) {
  const checksum = Buffer.from(key.slice('releases/'.length, -4), 'hex').toString('base64');
  const functions = ['Workspace', 'SignInMessage'];
  if (stack.Parameters.some(p => p.ParameterKey === 'NightlyConsolidation' && p.ParameterValue === 'true')) {
    functions.push('ConsolidationWorker');
  }
  for (const id of functions) {
    const name = run('cloudformation', 'describe-stack-resource', '--stack-name', stack.StackId,
      '--logical-resource-id', id, '--query', 'StackResourceDetail.PhysicalResourceId');
    const fn = run('lambda', 'get-function-configuration', '--function-name', name,
      '--query', '{CodeSha256:CodeSha256,State:State,LastUpdateStatus:LastUpdateStatus}');
    assert.ok(fn.State === 'Active' && fn.LastUpdateStatus === 'Successful' && fn.CodeSha256 === checksum,
      `${id} is unhealthy or its code differs from the stack release`);
  }
}

export function deploy(file, expectedHexSha256, run = aws) {
  const bytes = readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest();
  assert.ok(bytes.length && digest.toString('hex') === expectedHexSha256, 'Release artifact checksum mismatch');
  const key = `releases/${expectedHexSha256}.zip`;
  const checksum = digest.toString('base64');
  const { stack, bucket, key: previous } = workspace(run);
  verifyFunctions(run, stack, previous);

  const object = ['--bucket', bucket, '--key', key];
  try {
    run('s3api', 'put-object', ...object, '--body', file, '--content-type', 'application/zip',
      '--checksum-sha256', checksum, '--if-none-match', '*');
  } catch (error) {
    if (error.code !== 'PreconditionFailed') throw error;
  }
  const stored = run('s3api', 'head-object', ...object, '--checksum-mode', 'ENABLED');
  assert.ok(stored.ContentLength === bytes.length && stored.ChecksumSHA256 === checksum, 'Stored release checksum mismatch');
  if (previous === key) return;

  const parameters = stack.Parameters.map(({ ParameterKey }) => ParameterKey === 'ReleaseKey'
    ? { ParameterKey, ParameterValue: key }
    : { ParameterKey, UsePreviousValue: true });
  run('cloudformation', 'update-stack', '--stack-name', stack.StackId, '--use-previous-template',
    '--capabilities', 'CAPABILITY_IAM', '--parameters', JSON.stringify(parameters));
  run('cloudformation', 'wait', 'stack-update-complete', '--stack-name', stack.StackId);
  const current = workspace(run);
  assert.ok(current.stack.StackId === stack.StackId && current.key === key, 'Workspace did not adopt the release');
  verifyFunctions(run, current.stack, key);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  deploy(process.argv[2], process.argv[3]);
  console.log('Verified release ZIP, workspace stack and all enabled application functions.');
}
