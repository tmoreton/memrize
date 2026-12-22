import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Run the actual shell entry point against an isolated AWS CLI double. Never
// pass the developer's AWS configuration, deployment variables or credentials.
function installer(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'memrize-setup-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['bin', 'scripts', 'src']) mkdirSync(join(cwd, dir));
  for (const file of ['scripts/deploy.sh', 'src/remote-connection.js', 'src/security.js', 'package.json']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  }
  function shell(file, script) {
    writeFileSync(join(cwd, file), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  }
  shell('bin/npm', 'echo "npm $1" >> calls; if [ "$1" = test ] && [ "$MODE" = failed ]; then exit 1; fi');
  shell('scripts/package-lambda.sh', 'echo tested > "$1"');
  writeFileSync(join(cwd, 'scripts/check-public.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync('calls', 'verify ' + process.argv.slice(2).join(' ') + '\\n');
    if (process.env.MODE === 'unhealthy') process.exit(1);
  `);
  shell('bin/aws', `
    case "$*" in
      --version) echo aws-cli/2.30 ;;
      "sts get-caller-identity"*) echo 123456789012 ;;
      "cloudformation describe-stacks"*)
        case "$*" in
          *StackStatus*)
            if [ "$MODE" = denied ]; then echo AccessDenied >&2; exit 1; fi
            case "$MODE" in
              existing|foreign|public|domain|resume) echo UPDATE_COMPLETE ;;
              *) echo 'An error occurred (ValidationError) when calling the DescribeStacks operation: Stack does not exist' >&2; exit 1 ;;
            esac ;;
          *AssetsBucket*) echo memrizeprivate-123456789012-us-east-2 ;;
          *PublicSignup*) if [ "$MODE" = public ]; then echo true; else echo false; fi ;;
          *WorkspaceDomain*) if [ "$MODE" = domain ]; then echo example.test; else echo ''; fi ;;
          *Tags*) if [ "$MODE" = foreign ]; then echo None; else printf 'MemrizeSetup=private-v1\\nOwner=Test Team\\n'; fi ;;
          *WorkspaceUrl*) echo https://testapi.execute-api.us-east-2.amazonaws.com ;;
          *CognitoUserPoolId*) echo us-east-2_fixture ;;
          *) echo None ;;
        esac ;;
      "cloudformation describe-stack-resource"*) echo testapi ;;
      "cognito-idp list-users-in-group"*) if [ "$MODE" = resume ]; then echo 0; else echo 1; fi ;;
      "cognito-idp admin-create-user"*|"cognito-idp admin-add-user-to-group"*)
        case "$*" in *example.test*) exit 99 ;; esac
        file="$*"
        file=\${file##*file://}
        grep -q '"Username":"first@example.test"' "$file"
        if [ "$2" = admin-create-user ]; then
          echo invite >> calls
          echo 'private invitation response'
          if [ "$MODE" = rejected ]; then echo first@example.test >&2; exit 1; fi
        else
          echo admin >> calls
        fi ;;
      "cloudformation create-stack"*|"cloudformation wait"*|"cloudformation deploy"*|"s3 cp"*) echo "$*" >> calls ;;
      *) exit 99 ;;
    esac
  `);
  return (mode, input = 'first@example.test\ndeploy\n', args = ['--private']) => {
    writeFileSync(join(cwd, 'calls'), '');
    const run = spawnSync('sh', ['scripts/deploy.sh', ...args], { cwd, input, encoding: 'utf8',
      env: { MODE: mode, PATH: join(cwd, 'bin') + ':' + process.env.PATH, HOME: cwd, AWS_EC2_METADATA_DISABLED: 'true' } });
    assert.doesNotMatch(run.stdout + run.stderr, /private invitation response|first@example.test/u);
    return { ...run, calls: readFileSync(join(cwd, 'calls'), 'utf8') };
  };
}

test('private AWS preview, cancellation and identity checks never build or provision', t => {
  const run = installer(t);
  const preview = run('new', '', ['--private', '--plan']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Create MemrizePrivate in account 123456789012, region us-east-2/u);
  assert.equal(preview.calls, '');
  assert.equal(run('new', 'first@example.test\n\n').calls, '');
  const invalid = run('new', 'missing-address\ndeploy\n');
  assert.notEqual(invalid.status, 0);
  assert.equal(invalid.calls, '');
  for (const mode of ['denied', 'foreign', 'public', 'domain']) {
    const result = run(mode);
    assert.notEqual(result.status, 0);
    assert.equal(result.calls, '', mode);
  }
  assert.equal(run('failed').calls, 'npm ci\nnpm test\n');
});

test('the public installation path stays explicit and cannot reopen a closed stack', t => {
  const run = installer(t);
  const fresh = run('new', '', []);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.calls, /cloudformation deploy .*--stack-name Memeriz .*PublicSignup=true/u);
  assert.doesNotMatch(fresh.calls, /invite|admin|--private/u);
  const closed = run('existing', '', []);
  assert.notEqual(closed.status, 0);
  assert.equal(closed.calls, '');
});

test('AWS installation verifies a closed workspace before inviting and resumes without duplicate invitations', t => {
  const run = installer(t);
  const fresh = run('new');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.calls, /cloudformation create-stack .*MemrizeSetup,Value=private-v1 .*PublicSignup,ParameterValue=false/u);
  assert.match(fresh.calls, /s3 cp .*releases\/[a-f0-9]{64}\.zip/u);
  assert.match(fresh.calls, /cloudformation deploy .*PublicSignup=false .*CodexCallbackId=[a-zA-Z0-9_-]{12} --tags MemrizeSetup=private-v1 Owner=Test Team/u);
  assert.match(fresh.calls, /verify https:\/\/testapi\.execute-api\.us-east-2\.amazonaws\.com --dashboard --private\ninvite\nadmin\n$/u);
  assert.match(fresh.stdout, /\/app\nConnect an agent at .*\/agents.md/u);
  const update = run('existing', 'deploy\n');
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.calls, /cloudformation deploy/u);
  assert.doesNotMatch(update.calls, /create-stack|invite|admin/u);
  const retry = run('resume');
  assert.equal(retry.status, 0, retry.stderr);
  assert.doesNotMatch(retry.calls, /create-stack/u);
  assert.match(retry.calls, /invite\nadmin/u);
  const failed = run('unhealthy');
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.calls, /invite|admin/u);
  const rejected = run('rejected');
  assert.notEqual(rejected.status, 0);
  assert.doesNotMatch(rejected.calls, /admin/u);
});
