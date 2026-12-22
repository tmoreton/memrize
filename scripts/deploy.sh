#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export AWS_PAGER=''
region=${AWS_REGION:-us-east-2}
stack=${MEMERIZ_STACK:-Memeriz}
signup=true
plan=false
if [ "${1:-}" = --private ]; then
  signup=false
  stack=${MEMERIZ_STACK:-MemrizePrivate}
  shift
fi
if [ "${1:-}" = --plan ]; then plan=true; shift; fi
[ "$#" -eq 0 ] || { echo 'Usage: sh scripts/deploy.sh [--private] [--plan]' >&2; exit 2; }
fail() { echo "$1" >&2; exit 1; }
for tool in node npm git python3 zip aws; do
  command -v "$tool" >/dev/null || fail "Install $tool or open AWS CloudShell. See docs/deployment.md."
done
node -e 'const [a,b] = process.versions.node.split(".").map(Number); process.exit(a>22 || a===22 && b>=13 ? 0 : 1)' ||
  fail 'Use Node.js 22.13 or later. See docs/deployment.md.'
aws --version 2>&1 | grep -q 'aws-cli/2\.' || fail 'Install AWS CLI v2 or open AWS CloudShell.'
printf '%s\n' "$stack" | grep -Eq '^[A-Za-z][A-Za-z0-9-]*$' || fail 'Choose a stack name beginning with a letter, using letters, numbers or hyphens.'
account=$(aws sts get-caller-identity --region "$region" --query Account --output text) ||
  fail 'Sign in to AWS and retry. In CloudShell, use the signed-in console account.'
printf '%s\n' "$account" | grep -Eq '^[0-9]{12}$' || fail 'Could not verify the AWS account.'
prefix=$(printf '%s-%s-%s' "$stack" "$account" "$region" | tr '[:upper:]' '[:lower:]')
[ "${#prefix}" -le 63 ] || fail 'Choose a shorter MEMERIZ_STACK name to fit the generated bucket and login prefix.'
bucket=$prefix
release=$(mktemp -d)
trap 'rm -rf -- "$release"' EXIT

describe() {
  aws cloudformation describe-stacks --region "$region" --stack-name "$stack" --query "Stacks[0].$1" --output text
}
output() { describe "Outputs[?OutputKey=='$1'].OutputValue | [0]"; }
parameter() { describe "Parameters[?ParameterKey=='$1'].ParameterValue | [0]"; }
# Only the installer can resume its own private stack. The public command
# must never turn a closed pool into an open one on an ordinary upgrade.
existing=false
check_stack() {
  [ "$(output AssetsBucket)" = "$bucket" ] || fail 'Stack name already belongs to another installation. Choose a different MEMERIZ_STACK.'
  [ "$(parameter PublicSignup)" = "$signup" ] || fail 'Enrollment does not match. Use the original deployment method or another stack name.'
  for key_name in WorkspaceDomain RegionalWorkspaceDomain; do
    domain=$(parameter "$key_name")
    case "$domain" in ''|None) ;; *) fail 'Use the custom-domain deployment settings for this stack.' ;; esac
  done
  if [ "$signup" = false ]; then
    describe "Tags[].[join('=', [Key, Value])]" > "$release/tags"
    grep -Fxq 'MemrizeSetup=private-v1' "$release/tags" ||
      fail 'This stack was not created by the private installer. Choose a different MEMERIZ_STACK.'
  fi
}
if state=$(describe StackStatus 2>"$release/error"); then
  case "$state" in
    CREATE_COMPLETE|UPDATE_COMPLETE|UPDATE_ROLLBACK_COMPLETE) ;;
    *) fail "Stack $stack is $state. Check its CloudFormation events before retrying." ;;
  esac
  check_stack
  existing=true
else
  grep -q 'ValidationError.*does not exist' "$release/error" || { cat "$release/error" >&2; exit 1; }
fi

action=Create
if [ "$existing" = true ]; then action=Update; fi
printf '%s %s in account %s, region %s. Public signup is %s.\n' "$action" "$stack" "$account" "$region" "$signup"
printf 'AWS bills this account for Cognito Plus, KMS, DynamoDB, S3, Bedrock and usage. CloudFormation creates IAM roles.\n'
if [ "$plan" = true ]; then
  echo 'Preview complete. No resources changed and no invitation sent.'
  exit 0
fi
invite=false
if [ "$signup" = false ]; then
  if [ "$existing" = true ]; then
    pool=$(output CognitoUserPoolId)
    admins=$(aws cognito-idp list-users-in-group --region "$region" --user-pool-id "$pool" --group-name workspace-admins \
      --limit 1 --no-paginate --query 'length(Users)' --output text)
    case "$admins" in 0) invite=true ;; 1) ;; *) fail 'Could not confirm administrator status.' ;; esac
  else
    invite=true
  fi
  if [ "$invite" = true ]; then
    printf 'First administrator email for the Cognito invitation: '
    IFS= read -r admin || fail 'No address entered. No changes made.'
    [ "${#admin}" -le 254 ] && printf '%s\n' "$admin" | grep -Eq '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$' ||
      fail 'Enter a valid email address. No changes made.'
  fi
  printf 'Type deploy to continue or press Enter to cancel: '
  if ! IFS= read -r answer || [ "$answer" != deploy ]; then echo 'Cancelled. No changes made.'; exit 0; fi
fi

deploy() {
  if [ "$signup" = false ]; then
    # Preserve the installation marker and any owner-supplied cost tags.
    set -- "$@" --tags
    while IFS= read -r tag; do set -- "$@" "$tag"; done < "$release/tags"
  else
    if [ "${MEMRIZE_GA4_ID+x}" = x ]; then set -- "$@" "AnalyticsMeasurementId=$MEMRIZE_GA4_ID"; fi
    if [ -n "${MEMRIZE_EMAIL_SENDER:-}${MEMRIZE_SES_IDENTITY_ARN:-}" ]; then
      : "${MEMRIZE_EMAIL_SENDER:?Set the sender address}" "${MEMRIZE_SES_IDENTITY_ARN:?Set the verified identity ARN}"
      if [ -n "${MEMRIZE_EMAIL_CONFIGURATION_SET:-}" ]; then set -- "$@" "EmailConfigurationSet=$MEMRIZE_EMAIL_CONFIGURATION_SET"; fi
      set -- "$@" "EmailSenderAddress=$MEMRIZE_EMAIL_SENDER" "EmailSenderIdentityArn=$MEMRIZE_SES_IDENTITY_ARN"
    fi
  fi
  aws cloudformation deploy --region "$region" --stack-name "$stack" --template-file infra/serverless-stack.yaml \
    --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
    --parameter-overrides "AssetsBucketName=$bucket" "CognitoDomainPrefix=$prefix" "PublicSignup=$signup" "$@"
}

echo '1/4  Testing and packaging the locked source'
npm ci --ignore-scripts --no-audit --no-fund
npm test -- --test-reporter=dot
sh scripts/package-lambda.sh "$release/workspace.zip"
echo '2/4  Preparing the AWS resources'
if [ "$existing" = true ]; then
  check_stack
  legacy=$(output MemoryResourceArn)
  if [ -n "$legacy" ] && [ "$legacy" != None ]; then
    mapping=$(aws cloudformation describe-stack-resource --region "$region" --stack-name "$stack" --logical-resource-id PublicationStream --query StackResourceDetail.PhysicalResourceId --output text)
    state=$(aws lambda get-event-source-mapping --region "$region" --uuid "$mapping" --query State --output text)
    [ "$state" = Disabled ] || fail 'Follow the AgentCore migration in docs/storage.md before cutover.'
    sh scripts/migrate-agentcore.sh verify
  fi
elif [ "$signup" = false ]; then
  # Create-only prevents a name collision during the build from updating another stack.
  aws cloudformation create-stack --region "$region" --stack-name "$stack" --template-body file://infra/serverless-stack.yaml \
    --capabilities CAPABILITY_IAM --tags Key=MemrizeSetup,Value=private-v1 --parameters \
    "ParameterKey=AssetsBucketName,ParameterValue=$bucket" "ParameterKey=CognitoDomainPrefix,ParameterValue=$prefix" \
    ParameterKey=PublicSignup,ParameterValue=false >/dev/null
  aws cloudformation wait stack-create-complete --region "$region" --stack-name "$stack" ||
    fail "Check CloudFormation events for $stack in $region. Rerun after the stack is ready."
  check_stack
else
  deploy
fi
origin=$(output WorkspaceUrl)
# The original resource server and loopback callback stay available to installed clients.
api_id=$(aws cloudformation describe-stack-resource --region "$region" --stack-name "$stack" --logical-resource-id Api --query 'StackResourceDetail.PhysicalResourceId' --output text)
api_origin="https://$api_id.execute-api.$region.amazonaws.com"
[ "$origin" = "$api_origin" ] || fail 'The workspace address does not match its API. Check the stack settings.'
callback=$(node --input-type=module -e 'import {codexCallbackId} from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]))' "$api_origin")
digest=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; import {createHash} from "node:crypto"; console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))' "$release/workspace.zip")
key="releases/$digest.zip"
echo '3/4  Publishing the verified package and configuring agent connections'
aws s3 cp "$release/workspace.zip" "s3://$bucket/$key" --region "$region" --only-show-errors
deploy "ReleaseKey=$key" "CodexCallbackId=$callback"
echo '4/4  Checking the workspace and access controls'
set -- "$origin"
sender=$(parameter EmailSenderIdentityArn)
case "$sender" in ''|None) set -- "$@" --dashboard ;; esac
if [ "$signup" = false ]; then set -- "$@" --private; fi
node scripts/check-public.mjs "$@"
if [ "$invite" = true ]; then
  pool=$(output CognitoUserPoolId)
  # Keep the address out of CLI arguments and logs. The validated address
  # cannot contain JSON escapes. The private temporary directory is removed on exit.
  printf '{"Username":"%s","UserAttributes":[{"Name":"email","Value":"%s"},{"Name":"email_verified","Value":"true"}]}' \
    "$admin" "$admin" > "$release/invite.json"
  aws cognito-idp admin-create-user --region "$region" --user-pool-id "$pool" --desired-delivery-mediums EMAIL \
    --cli-input-json "file://$release/invite.json" >/dev/null 2>"$release/error" ||
    fail 'Cognito could not create the administrator. Check the pool and the first administrator section in docs/deployment.md.'
  printf '{"Username":"%s"}' "$admin" > "$release/group.json"
  aws cognito-idp admin-add-user-to-group --region "$region" --user-pool-id "$pool" --group-name workspace-admins \
    --cli-input-json "file://$release/group.json" >/dev/null 2>"$release/error" ||
    fail 'The invitation was sent. Complete only the group assignment in docs/deployment.md.'
  echo 'Use the temporary password in the Cognito email to sign in and choose a new password.'
fi
printf 'Open %s/app\nConnect an agent at %s/agents.md\n' "$origin" "$origin"
