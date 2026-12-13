#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
region=${AWS_REGION:-us-east-2}
stack=${MEMERIZ_STACK:-Memeriz}
account=$(aws sts get-caller-identity --query Account --output text)
prefix=$(printf '%s-%s-%s' "$stack" "$account" "$region" | tr '[:upper:]' '[:lower:]')
bucket=$prefix
export AWS_PAGER=''
deploy() {
  if [ "${MEMRIZE_GA4_ID+x}" = x ]; then set -- "$@" "AnalyticsMeasurementId=$MEMRIZE_GA4_ID"; fi
  if [ -n "${MEMRIZE_EMAIL_SENDER:-}${MEMRIZE_SES_IDENTITY_ARN:-}" ]; then
    : "${MEMRIZE_EMAIL_SENDER:?Set the sender address}" "${MEMRIZE_SES_IDENTITY_ARN:?Set the verified identity ARN}"
    if [ -n "${MEMRIZE_EMAIL_CONFIGURATION_SET:-}" ]; then set -- "$@" "EmailConfigurationSet=$MEMRIZE_EMAIL_CONFIGURATION_SET"; fi
    set -- "$@" "EmailSenderAddress=$MEMRIZE_EMAIL_SENDER" "EmailSenderIdentityArn=$MEMRIZE_SES_IDENTITY_ARN"
  fi
  aws cloudformation deploy --region "$region" --stack-name "$stack" --template-file infra/serverless-stack.yaml \
    --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
    --parameter-overrides "AssetsBucketName=$bucket" "CognitoDomainPrefix=$prefix" PublicSignup=true "$@"
}
output() {
  aws cloudformation describe-stacks --region "$region" --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
release=$(mktemp -d)
trap 'rm -rf -- "$release"' EXIT
# Test the locked release before creating or changing the stack.
npm ci --ignore-scripts --no-audit --no-fund
npm test
sh scripts/package-lambda.sh "$release/workspace.zip"
if aws cloudformation describe-stacks --region "$region" --stack-name "$stack" >"$release/stack.json" 2>"$release/error"; then
  existing_bucket=$(output AssetsBucket)
  [ "$existing_bucket" = "$bucket" ] || { echo 'Stack name already belongs to another installation.' >&2; exit 1; }
  legacy=$(output MemoryResourceArn)
  if [ -n "$legacy" ] && [ "$legacy" != None ]; then
    mapping=$(aws cloudformation describe-stack-resource --region "$region" --stack-name "$stack" --logical-resource-id PublicationStream --query StackResourceDetail.PhysicalResourceId --output text)
    state=$(aws lambda get-event-source-mapping --region "$region" --uuid "$mapping" --query State --output text)
    [ "$state" = Disabled ] || { echo 'Follow the AgentCore migration in docs/storage.md before cutover.' >&2; exit 1; }
    sh scripts/migrate-agentcore.sh verify
  fi
  domain=$(aws cloudformation describe-stacks --region "$region" --stack-name "$stack" --query "Stacks[0].Parameters[?ParameterKey=='WorkspaceDomain'].ParameterValue | [0]" --output text)
  [ -z "$domain" ] || { echo 'Use the custom-domain deployment settings for this stack.' >&2; exit 1; }
else
  grep -q 'does not exist' "$release/error" || { cat "$release/error" >&2; exit 1; }
  deploy
fi
origin=$(output WorkspaceUrl)
# The original resource server and loopback callback stay available to installed clients.
api_id=$(aws cloudformation describe-stack-resource --region "$region" --stack-name "$stack" --logical-resource-id Api --query 'StackResourceDetail.PhysicalResourceId' --output text)
api_origin="https://$api_id.execute-api.$region.amazonaws.com"
callback=$(node --input-type=module -e 'import {codexCallbackId} from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]))' "$api_origin")
digest=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; import {createHash} from "node:crypto"; console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))' "$release/workspace.zip")
key="releases/$digest.zip"
aws s3 cp "$release/workspace.zip" "s3://$bucket/$key" --region "$region" --only-show-errors
deploy "ReleaseKey=$key" "CodexCallbackId=$callback"
node scripts/check-public.mjs "$origin"
printf 'memrize.ai is available at %s\n' "$origin"
