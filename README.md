# memrize.ai

Memrize is an **open-source memory MCP server for Claude Code and Codex**. Save a project decision in one agent, open it in another and verify which connection read the note. Each project can have its own profile. Run locally or use the hosted workspace.

**[Try the 30-second demo](https://memrize.ai/welcome#demo)** · **[Open a cloud workspace](https://memrize.ai/signup)** · **[npx](#run-with-npx)** · **[Docker](#run-with-docker)** · **[Node.js](#run-locally)** · **[Develop](#development)**

## What did the next agent read?

[Watch the handoff](https://memrize.ai/guides/share-memory-claude-code-codex#demo) · [Connect an MCP client](https://memrize.ai/integrations/mcp) · [Compare memory tools](https://memrize.ai/guides/compare-mcp-memory-servers)

In a [local handoff test](https://memrize.ai/guides/share-memory-claude-code-codex#verified-handoff), Claude Code saved a rehearsal callsign that was absent from the checkout. A fresh Codex chat retrieved **Copper Finch**. In a second checkout linked to another profile, the same question returned **Ivory Harbor**. We used **Test recall** to check which connection opened the exact note.

![Verified · Codex · Juniper opened this memory in Juniper studio.](public/recall-receipt.png)

In the [local MCP benchmark](https://memrize.ai/guides/memory-benchmark), search improved from **24/32 to 32/32** correct first results on 16 synthetic questions repeated across two profiles. Exact handoffs stayed at 32/32.

When should a search return nothing? On [12 deliberately tricky questions](https://memrize.ai/guides/memory-benchmark#precision) with no matching note, false matches fell from **10 to 0**. All 24 searches with an answer still found the right note first. We used these examples to improve the rules. [Inspect both SQLite tests and reproduce the results](docs/search-precision.md).

To try a changed decision, [review two sample sessions](https://memrize.ai/guides/review-ai-history) without importing your own history.

## Connect an agent

Find Memrize in the [official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.tmoreton%2Fmemrize) or [Glama](https://glama.ai/mcp/servers/tmoreton/memrize). Check that the repository is `tmoreton/memrize` and the hosted endpoint is `https://memrize.ai/mcp`.

| Client | Setup |
| --- | --- |
| [Claude Code](https://memrize.ai/integrations/claude-code) or [Codex](https://memrize.ai/integrations/codex) | Use the approval flow below. Give each agent its own connection. |
| [Cursor or VS Code](https://memrize.ai/integrations/cursor-vscode) | Set the URL and a private Authorization header in the editor’s user configuration. |
| [Other MCP clients](https://memrize.ai/integrations/mcp) | Use Streamable HTTP at `https://memrize.ai/mcp` or `http://127.0.0.1:4317/mcp` for a local workspace. |

For a client using the [registry manifest](server.json), choose **Agent connections → New connection → Other MCP client / Stash**. Start with **Read only**, select a profile and create the connection. Supply the full **Authorization** value from **Manual setup** as a private client secret. Keep it out of Git, chat and project files. Ask the client to call `search_memory` and confirm the profile name.

### Set up Claude Code or Codex

1. [Copy the cloud setup prompt](https://memrize.ai/#single-agent) into your agent chat, or open **Agent connections → New connection** in your workspace.
2. Confirm the account, profile and [permissions](https://memrize.ai/guides/agent-data-access). Each agent can read all notes in its approved profile. Choose **Read only** for recall or **Read and add** to save notes. File access is off by default. Enabling it shares all files and conversations in that profile.
3. Choose **Test memory** and paste the question into a fresh chat. For a second agent, repeat setup with the same account and profile.

Open **Agent connections → Manage** to change file access or auto-save, check expiration or revoke a connection.

To try a handoff, paste this into Claude Code or Codex.

> Help me hand off a memory using https://memrize.ai/guides/share-memory-claude-code-codex#start-in-your-agent. If setup is needed, use --begin, show me the approval link and finish after I approve. Use a session-only connection if needed. Ask which note to share and give me the handoff prompt.

Paste the resulting prompt into the receiving chat. See the [verified handoff](https://memrize.ai/guides/share-memory-claude-code-codex#verified-handoff), [one project brief across three agents](https://memrize.ai/guides/share-project-brief-chatgpt-claude-code-codex) or [other guides](https://memrize.ai/guides).

[Agent setup and permissions](docs/agents.md) · [Terminal handoff](docs/agents.md#start-a-handoff-from-codex-or-claude-code) · [Project hooks](docs/agents.md#share-a-git-project-between-codex-and-claude-code) · [ChatGPT and text-only chats](docs/agents.md#chatgpt-desktop-and-text-only-chats) · [Background services](docs/agents.md#connect-a-background-service)

## Run with npx

Use Node.js 22.13+ on Apple silicon macOS or x64/ARM64 Linux with glibc. The [release](https://github.com/tmoreton/memrize/releases/tag/v0.1.0) includes an npm package you can run directly from GitHub. Replace the sample email and keep the one-time link private.

```sh
package_url=https://github.com/tmoreton/memrize/releases/download/v0.1.0/memrize-0.1.0.tgz
npx "$package_url" init you@example.com
npx "$package_url" start
```

Open the invitation after the server starts. For later visits, run the same `start` command and open [127.0.0.1:4317](http://127.0.0.1:4317). This launcher uses `~/.memrize/memory.sqlite` and its sibling directories. To reuse an existing local database, set `MEMORY_DB` to its full path before starting. Only run one instance per database.

## Run with Docker

Use Docker Desktop in Linux container mode on Windows or macOS, or Docker Engine with Compose on Linux. Both x86-64 and ARM64 are supported. Replace the sample email and choose one setup.

With [Compose support for Git repositories](https://docs.docker.com/reference/cli/docker/compose/), run the tagged release from a shell with Git installed.

```sh
config=https://github.com/tmoreton/memrize.git#v0.1.0:compose.yaml
docker compose -p memrize -f "$config" up -d --build
docker compose -p memrize -f "$config" exec workspace node src/invite.js you@example.com
```

Keep the same project name and `-f "$config"` for later Compose commands. If you already have the repository or [extracted source ZIP](https://memrize.ai/download/memeriz.zip), open that folder in a terminal and use the local configuration.

```sh
docker compose up -d --build
docker compose exec workspace node src/invite.js you@example.com
```

Open the one-time invitation in your terminal and choose a password. Return to [127.0.0.1:4317](http://127.0.0.1:4317) on this computer. Use `docker compose stop` and `docker compose start` to pause and resume.

## Run locally

Use Node.js 22.13+ and npm on Apple silicon macOS or x64/ARM64 Linux with glibc. The install includes Strands Stash. Clone the repository or open the extracted `memeriz` folder from the [source ZIP](https://memrize.ai/download/memeriz.zip).

```sh
git clone https://github.com/tmoreton/memrize.git
cd memrize
```

From the source folder, replace the email and run the following commands.

```sh
npm ci
npm run invite -- you@example.com
npm start
```

Open the one-time URL printed in your terminal and choose your password. Keep the server running. To sign in again, run `npm start` in the same folder and open [127.0.0.1:4317](http://127.0.0.1:4317). If you customize `MEMORY_DB` or `PORT`, use the same values for invite and start.

<details>
<summary>Ask a coding agent to set up a local workspace</summary>

> Set up the open-source memrize.ai workspace on this computer using https://github.com/tmoreton/memrize#run-locally. Check the prerequisites and ask for my local account email. Install the project, start the server and show me where to open the one-time invitation privately. I’ll choose my password in the browser.

</details>

### Update a local workspace

Back up first, then update the source in place. With a clean Git checkout, use `git pull --ff-only`. Keep the same database location or Compose project name.

- **Docker** · Stop the service and back up the `workspace-data` volume. Rebuild with `docker compose up -d --build`. Removing the volume deletes the workspace.
- **Node.js** · Stop the server and copy `.data/memory.sqlite` and its adjacent `memory.sqlite.stash/` and `memory.sqlite.skills/` directories when present. Run `npm ci`, then `npm start`. See [storage and recovery](docs/storage.md#local-workspace).

Reopen an existing note to verify the update. Both setups expose the workspace only on loopback by default. [Connect a local agent](docs/agents.md#local-workspace) on the same computer.

## Your memories

Choose a profile and select **New memory**. If prompted to connect an agent first, choose **Skip for now**. Use **Copy for chat** to share just one note.

| View | What you can do |
| --- | --- |
| Graph | Focus on a topic in **Highlights**. Choose **All items** to pan across notes, files and conversations or open a point to edit or link a note. |
| List | Search or filter notes by type and status. Pin important notes or archive them to remove them from ordinary recall. |
| JSON | Copy or download all profile memories and confirmed links. Filters apply to Graph and List only. |

### Bring your history

Choose **Import / export → AI history** to [review conversations and notes](docs/history.md) before import. Extraction uses rules by default. [Continuous sync](docs/history-sync.md) and [one-time local AI review](docs/history-sync.md#local-review-with-optional-ollama) are separate options.

Open **Organize** to [set up a profile's temporary inbox](docs/history-sync.md#memory-organizer). Memrize can process new captures nightly or on demand. You can also [preview saved history](docs/history-sync.md#revisit-saved-history) before queuing earlier messages.

On enabled profiles, **Graph → Overview** groups [subjects and their sources](docs/history.md#explore-imported-memories) under headings such as About and Projects. Open a dashed branch to check a suggested connection. **Activity** shows recent organizer runs and updates.

### Files and conversations

Open **Files** to [upload, search and read scans](docs/files.md), save conversations and [link messages to exact file versions](docs/capture.md). You can also [sync sources](docs/sources.md) from GitHub or Google Drive, including [background checks](docs/sources.md#keep-checking-after-the-browser-closes) while the browser is closed. [Storage limits](docs/storage.md#file-library)

### Search, review and share

- Choose **Filters** to narrow the graph or list by type and status.
- Choose **Search all** or press **Ctrl/⌘ + K** to search notes, current file revisions and messages in this profile. Agents with file access can use `search_workspace`.
- Open [Memory health](docs/health.md) to check for duplicates, conflicts, expired facts and memories with no recent recorded use. **Agent activity** shows up to 100 recent requests, including which notes were opened or returned.
- Choose **Review links** to check suggestions. Use **Contradicts** for a conflict or **Supersedes** to replace an older decision. [Links and recall](docs/storage.md#links-status-and-upgrades)
- Use [Manage profiles](docs/profiles.md) to rename, archive, restore or permanently delete a profile. **Trash** lets you recover deleted notes for 30 days by default.
- Use **Import / export** to transfer notes, [import Stash notes](docs/storage.md#import-native-stash-notes) or [back up and restore a profile](docs/backup.md). Choose **Encrypt and save progress** to resume a download after a reload. Restores can resume for 24 hours.
- [Publish a skill](docs/storage.md#skills) or [share selected notes and files with a team](docs/team.md).

## Development

Run `npm ci` and `npm test` from the repository root with Git and Python 3 available. Tests use disposable workspaces and run without AWS credentials by default. See [AGENTS.md](AGENTS.md) for the code map, focused tests and isolated development setup. Include verification steps and synthetic examples in pull requests.

### Memory benchmark

After `npm ci`, run `npm run --silent benchmark > results.json` for local SQLite and Stash. Use `npm run --silent benchmark -- --sqlite` for SQLite alone. The [script](scripts/benchmark-memory.mjs) starts a disposable loopback server with separate sending and receiving MCP clients for each profile. It uses synthetic notes and makes no model calls.

The [original run](public/memory-benchmark-baseline.json) and [updated run](public/memory-benchmark.json) each cover 16 questions in both profiles, 8 corrections and 320 timed searches. Token counts cover the text returned by `search_memory` using `cl100k_base`. Local timings and token counts can vary.

Run `node scripts/benchmark-queries.mjs` for a separate SQLite check with 24 answerable questions and 12 negative controls. The output includes the expected and returned titles for each question. See the [method and pinned revisions](https://memrize.ai/guides/memory-benchmark#reproduce) to repeat both comparisons.

### Public pages and analytics

[Public routes and opt-in analytics](docs/deployment.md#public-pages-and-analytics) · [Sitemap](https://memrize.ai/sitemap.xml)

## Deploy to your AWS account

Read the [deployment guide](docs/deployment.md) before provisioning or upgrading. AWS usage charges apply. See [storage and costs](docs/storage.md) and [account usage](docs/usage.md).

- <a name="regional-domain-with-existing-agent-connections"></a>[Regional domain with existing connections](docs/deployment.md#regional-domain-with-existing-agent-connections) · <a name="redirect-http-on-the-regional-domain"></a>[HTTP redirects](docs/deployment.md#redirect-http-on-the-regional-domain)
- <a name="optional-custom-domain-and-private-enrollment"></a>[Custom domain and private enrollment](docs/deployment.md#optional-custom-domain-and-private-enrollment) · <a name="1-create-the-aws-resources"></a>[Create resources](docs/deployment.md#1-create-the-aws-resources) · <a name="2-publish-the-release"></a>[Publish a release](docs/deployment.md#2-publish-the-release) · <a name="3-invite-your-first-administrator"></a>[Invite the first administrator](docs/deployment.md#3-invite-your-first-administrator)

### Connect Codex or Claude Code to your AWS workspace

Follow the [agent setup guide](docs/agents.md#connect-codex-or-claude-code-from-the-dashboard) to approve a connection or configure Stash.

### Verify and remove a deployment

Check the [verification and teardown steps](docs/deployment.md#verify-and-remove-a-deployment) for retained data and logs.

## License

[Apache License 2.0](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.txt)
