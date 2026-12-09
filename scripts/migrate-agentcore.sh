#!/bin/sh
# Process a full table pass without printing records or pagination keys.
set -eu
region=${AWS_REGION:-us-east-2}
stack=${MEMERIZ_STACK:-Memeriz}
case "${1:-}" in copy|verify|finish) mode=$1 ;; *) echo 'Usage: sh scripts/migrate-agentcore.sh copy|verify|finish' >&2; exit 2 ;; esac
fn=$(aws cloudformation describe-stacks --region "$region" --stack-name "$stack-vector-migration" --query "Stacks[0].Outputs[?OutputKey=='FunctionName'].OutputValue | [0]" --output text)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
node -e 'console.log(JSON.stringify({mode:process.argv[1]}))' "$mode" > "$work/in"
while :; do
  aws lambda invoke --region "$region" --function-name "$fn" --payload "fileb://$work/in" "$work/out" --output json > "$work/meta"
  node --input-type=module - "$work" "$mode" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const [dir,mode] = process.argv.slice(2);
if (JSON.parse(readFileSync(dir+'/meta')).FunctionError) throw Error('Migration invocation failed.');
const {counts,cursor} = JSON.parse(readFileSync(dir+'/out'));
if (!counts || counts.conflicts || (mode === 'verify' && (counts.incomplete || counts.staleRefs))) throw Error('Repeat this pass after resolving inconsistent records.');
console.log(counts);
writeFileSync(dir+'/in', cursor ? JSON.stringify({mode,cursor}) : '');
JS
  [ -s "$work/in" ] || break
done
