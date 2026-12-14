#!/bin/sh
set -eu
project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
destination=$(CDPATH='' cd -- "$(dirname -- "${1:?Provide a new ZIP path}")" && pwd)/$(basename -- "$1")
[ ! -e "$destination" ] || { echo 'Choose a new archive path.' >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
folder="$stage/memeriz"
mkdir -p "$folder"/src "$folder"/public "$folder"/scripts "$folder"/infra "$folder"/test "$folder"/docs
cd "$project"
# Ship only source file types. Never include databases, credentials, dependencies or the release ZIP itself.
if [ -f .agents/skills/memory-workspace-aws/SKILL.md ]; then
  mkdir -p "$folder/.agents/skills/memory-workspace-aws"
  cp .agents/skills/memory-workspace-aws/SKILL.md "$folder/.agents/skills/memory-workspace-aws/"
fi
cp server.json AGENTS.md README.md ROADMAP.md LICENSE THIRD-PARTY-NOTICES.txt package.json package-lock.json .gitignore Dockerfile .dockerignore compose.yaml "$folder/"
cp docs/*.md "$folder/docs/"
cp src/*.js "$folder/src/"
cp public/*.html public/*.css public/*.js "$folder/public/"
cp public/agents.md public/memory-benchmark.json public/memory-benchmark-baseline.json "$folder/public/"
cp public/orchard-claude-code.jsonl public/orchard-codex.jsonl "$folder/public/"
cp public/*.py "$folder/public/"
cp public/handoff-demo.mp4 public/handoff-poster.jpg public/email-wordmark.png public/recall-receipt.png public/social-preview.png public/favicon.ico "$folder/public/"
cp scripts/*.sh scripts/*.mjs "$folder/scripts/"
cp infra/*.yaml "$folder/infra/"
cp test/*.js "$folder/test/"
(cd "$stage" && zip -q -r "$destination" memeriz)
