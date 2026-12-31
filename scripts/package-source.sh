#!/bin/sh
set -eu
project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
destination=$(CDPATH='' cd -- "$(dirname -- "${1:?Provide a new ZIP path}")" && pwd)/$(basename -- "$1")
[ ! -e "$destination" ] || { echo 'Choose a new archive path.' >&2; exit 1; }
if [ -n "${2:-}" ]; then
  crew_zip=$(CDPATH='' cd -- "$(dirname -- "$2")" && pwd)/$(basename -- "$2")
  [ ! -e "$crew_zip" ] && [ "$crew_zip" != "$destination" ] || { echo 'Choose a new Crew archive path.' >&2; exit 1; }
fi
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
# Never copy installed.json, private bindings or other files from a Crew home.
kit=integrations/kiro-crew
mkdir -p "$folder/$kit/app/ui" "$folder/$kit/tests"
cp "$kit/.gitignore" "$kit/README.md" "$kit/BENCHMARK.md" "$folder/$kit/"
cp "$kit/tests/verify.py" "$kit/tests/fixture.mjs" "$folder/$kit/tests/"
cp "$kit/app/ui/setup.mjs" "$folder/$kit/app/ui/"
cp "$kit/app/app.json" "$kit/app/server.py" "$kit/app/memrize.py" "$kit/app/bindings.py" "$folder/$kit/app/"
if [ -n "${2:-}" ]; then
  mkdir -p "$stage/memrize/ui"
  cp "$folder/$kit/app/ui/setup.mjs" "$stage/memrize/ui/"
  cp "$folder/$kit/app/"*.py "$folder/$kit/app/app.json" "$folder/LICENSE" "$stage/memrize/"
  (cd "$stage" && chmod 644 memrize/*.py memrize/*.json memrize/LICENSE memrize/ui/setup.mjs &&
    zip -q -X "$crew_zip" memrize/*.py memrize/*.json memrize/LICENSE memrize/ui/setup.mjs)
fi
(cd "$stage" && zip -q -r "$destination" memeriz)
