# Working on Memrize

Use this file when editing the repository. For agent setup or recall, see [docs/agents.md](docs/agents.md). The site serves [public/agents.md](public/agents.md) to connecting clients.

## Start safely

- Check `git status --short` before editing. Preserve unrelated changes.
- Use Node.js 22.13+ with npm, Git and Python 3. Run `npm ci` for a fresh checkout or a changed lockfile. Browser modules run directly without a build step.
- Use synthetic data. Keep invitations, connection files, tokens, personal histories and local databases out of Git, logs and chat.

For an isolated UI check, use a free loopback port. Open the one-time URL from the private file after startup. Stop with Ctrl+C.

```sh
(
  sandbox=$(mktemp -d "${TMPDIR:-/tmp}/memrize.XXXXXXXXXX") || exit 1
  export MEMORY_DB="$sandbox/memory.sqlite" PORT=4318
  npm run invite -- developer@example.test > "$sandbox/invite.txt" || exit 1
  printf 'Invitation file: %s/invite.txt\n' "$sandbox"
  npm start
)
```

## Find the change and its tests

Run `node --test test/NAME.test.js` with a test name below. Use `npm test` for the full local suite. Optional cloud tests require dedicated fixtures.

Run `./node_modules/.bin/playwright-core install --only-shell chromium` once, then `npm run test:browser` for the desktop and mobile dashboard checks. The browser suite uses a temporary loopback workspace and synthetic records.

| Area | Start here | Focused tests |
| --- | --- | --- |
| Dashboard, forms, graph | `public/index.html`, `public/app.js`, `public/ui.js`, `public/memory-map.js`, `public/styles.css` | `graph-dashboard`, `map-layout`, `end-to-end` |
| Agent setup and MCP | `public/connections.js`, `public/setup.js`, `src/mcp.js`, `src/contracts.js` | `agent-native-approval`, `remote-mcp`, `project-hooks` |
| Local and hosted recall | `src/store.js`, `src/dynamo-store.js`, `src/workspace-records.js` | `recall-parity`, `recall-quality`, `graph-storage` |
| Files and conversations | `public/files.js`, `src/files.js`, `src/file-tools.js` | `files`, `file-tools`, `backup` |
| History and sync | `public/history-*.js`, `scripts/history-sync.mjs`, `src/history-import.js` | `history-ui`, `history-privacy`, `history-sync` |
| Routing and installer downloads | `src/http.js`, `src/gateway.js`, `src/agent-scripts.js` | `gateway`, `end-to-end` |
| AWS self-hosting | `scripts/deploy.sh`, `scripts/check-public.mjs`, `docs/deployment.md` | `deploy-aws`, `gateway` |

## Before handing off

- Register new browser modules in `src/http.js`. Check source packaging in `scripts/package-source.sh`, Lambda packaging in `scripts/package-lambda.sh` and the Docker allowlist in `.dockerignore`. Test UI changes at desktop and mobile widths.
- Keep account and profile boundaries, revocation, file permissions and version checks intact. Exercise both storage paths when changing shared behavior. Keep model-based history extraction opt-in.
- For installer changes, verify the served `connect.py` digest in [docs/agents.md](docs/agents.md#verify-the-cloud-installer) with the gateway tests.
- Report what you ran and what was skipped. For an authorized memrize.ai application release, [use GitHub Actions](docs/deployment.md#release-memrizeai-from-github) on `main` and check the final verification job. Hosted account checks create temporary cloud records.
