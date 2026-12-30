#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  printf 'Usage: sh scripts/package-lambda.sh /path/to/release.zip\n' >&2
  exit 2
fi

project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
destination=$(CDPATH='' cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
if [ -e "$destination" ]; then
  printf 'Choose a new archive path.\n' >&2
  exit 2
fi

staging=$(mktemp -d)
trap 'rm -rf -- "$staging"' EXIT
cp "$project/package.json" "$project/package-lock.json" "$staging/"
cp -R "$project/src" "$staging/src"
mkdir "$staging/scripts"
cp "$project/scripts/native-sync.mjs" "$project/scripts/sync-client.mjs" "$staging/scripts/"
mkdir "$staging/public"
cp "$project"/public/*.html "$project"/public/*.css "$project"/public/*.js "$staging/public/"
cp "$project/public/agents.md" "$project/public/memory-benchmark.json" "$project/public/memory-benchmark-baseline.json" "$staging/public/"
cp "$project/public/orchard-claude-code.jsonl" "$project/public/orchard-codex.jsonl" "$staging/public/"
cp "$project"/public/*.py "$staging/public/"
cp "$project/public/handoff-demo.mp4" "$project/public/handoff-poster.jpg" "$project/public/email-wordmark.png" "$project/public/recall-receipt.png" "$project/public/social-preview.png" "$project/public/favicon.ico" "$staging/public/"
sh "$project/scripts/package-source.sh" "$staging/public/memeriz.zip" "$staging/public/memrize-kiro-crew.zip"

(
  cd "$staging"
  npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
  zip -q -r release.zip package.json src public scripts node_modules
)
mv "$staging/release.zip" "$destination"
echo "Packaged $destination"
