#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  printf 'Usage: sh scripts/package-npm.sh /path/to/memrize-VERSION.tgz\n' >&2
  exit 2
fi
project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
destination=$(CDPATH='' cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
[ ! -e "$destination" ] || { echo 'Choose a new archive path.' >&2; exit 2; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

# Reuse the source release allowlist. Extract only the local runtime and notices.
sh "$project/scripts/package-source.sh" "$stage/source.zip"
unzip -q "$stage/source.zip" -d "$stage" 'memeriz/src/*' 'memeriz/public/*' \
  memeriz/scripts/memrize.mjs memeriz/scripts/native-sync.mjs memeriz/scripts/sync-client.mjs \
  memeriz/package.json memeriz/package-lock.json \
  memeriz/server.json memeriz/README.md memeriz/LICENSE memeriz/THIRD-PARTY-NOTICES.txt
cd "$stage/memeriz"
chmod 755 scripts/memrize.mjs
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync('package.json'));
const lock = JSON.parse(readFileSync('package-lock.json'));
delete pkg.private;
delete pkg.scripts;
// The benchmark and its tokenizer are only part of the source distribution.
delete pkg.devDependencies;
delete lock.packages[''].devDependencies;
for (const [name, entry] of Object.entries(lock.packages)) if (entry.dev) delete lock.packages[name];
pkg.bin = lock.packages[''].bin = { memrize: 'scripts/memrize.mjs' };
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
writeFileSync('npm-shrinkwrap.json', JSON.stringify(lock, null, 2) + '\n');
JS
npm pack --silent --ignore-scripts
mv ./*.tgz "$destination"
