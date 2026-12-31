# memrize.ai

Memrize is an **open-source memory MCP server for Claude Code and Codex**. Save a project decision in one agent, open it in another and verify which connection read the note. Each project can have its own profile. Run locally or use the hosted workspace.

**[Try the 30-second demo](https://memrize.ai/welcome#demo)** · **[Open a cloud workspace](https://memrize.ai/signup)** · **[Deploy on AWS](#deploy-to-your-aws-account)** · **[npx](#run-with-npx)** · **[Docker](#run-with-docker)** · **[Node.js](#run-locally)** · **[Develop](#development)**

## What did the next agent read?

[Watch the handoff](https://memrize.ai/guides/share-memory-claude-code-codex#demo) · [Connect an MCP client](https://memrize.ai/integrations/mcp) · [Compare memory tools](https://memrize.ai/guides/compare-mcp-memory-servers)

In a [local handoff test](https://memrize.ai/guides/share-memory-claude-code-codex#verified-handoff), Claude Code saved a rehearsal callsign that was absent from the checkout. A fresh Codex chat retrieved **Copper Finch**. In a second checkout linked to another profile, the same question returned **Ivory Harbor**. We used **Test recall** to check which connection opened the exact note.

![Verified · Codex · Juniper opened this memory in Juniper studio.](public/recall-receipt.png)

In the [local MCP benchmark](https://memrize.ai/guides/memory-benchmark), search improved from **24/32 to 32/32** correct first results on 16 synthetic questions repeated across two profiles. Exact handoffs stayed at 32/32.

When should a search return nothing? On [12 deliberately tricky questions](https://memrize.ai/guides/memory-benchmark#precision) with no matching note, false matches fell from **10 to 0**. All 24 searches with an answer still found the right note first. We used these examples to improve the rules. [Inspect both SQLite tests and reproduce the results](docs/search-precision.md).

To try a changed decision, [review two sample sessions](https://memrize.ai/guides/review-ai-history) without importing your own history.

## Connect an agent

1. [Copy the setup prompt](https://memrize.ai/connect) and paste it into your chat.
2. Open the agent’s link and sign in if needed. Match the code, check the account and profile, choose [access and auto-save](https://memrize.ai/guides/agent-data-access) and approve once.

You can close the page. The agent verifies access and reports the profile, permissions and expiry in chat. If the host paused, say **Continue setup**.

[Codex](https://memrize.ai/integrations/codex) and [Claude Code](https://memrize.ai/integrations/claude-code) prefer a 30-day connection across chats on the agent’s computer. A restricted shell can use a one-hour session. For [ChatGPT desktop or a text-only chat](https://memrize.ai/integrations/chatgpt), share a profile in a supported tab or use **Copy for chat** on one saved note.

**Automatic memory** is preselected for native setup with Node.js 22.13+ and a workspace that supports Inbox sync. It grants profile-wide memory editing. Sharing profile files and conversations is a separate, unchecked option. Older and new Codex and Claude Code chats are included, even without a project. Choose a profile, narrow the scope or select **Choose permissions** before approving. Once setup finishes, the [Inbox helper](docs/history-sync.md#automatic-capture) starts and the Organizer uses Amazon Nova Lite on Bedrock by default. Model charges may apply.

For [Cursor or VS Code](https://memrize.ai/integrations/cursor-vscode) and [other MCP clients](https://memrize.ai/integrations/mcp), choose **Connect an agent → Other setup options → Other MCP client**. Start with **Look up memories** and select a profile. Use **Manual setup** to supply the Streamable HTTP URL and private Authorization value in the client’s settings. Keep it out of Git, chat and project files. For the [official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.tmoreton%2Fmemrize) or [Glama](https://glama.ai/mcp/servers/tmoreton/memrize), check the repository is `tmoreton/memrize` and the hosted endpoint is `https://memrize.ai/mcp` ([manifest](server.json)).

Click the status under the profile name to open **Automatic memory**. With one synced device you can pause or resume it directly. With multiple devices, choose the one to manage. Open **Activity** to see changes and undo eligible saves, corrections or archives. **Agent connections → Manage** controls file access, expiration details and revocation.

**Kiro Crew** can add read-only Memrize context and recall alongside a member’s own memory. [Download the app](https://memrize.ai/download/memrize-kiro-crew.zip) and [bind a private store to one hosted profile](integrations/kiro-crew/README.md). The Crew owner controls remote access.

To try a handoff, paste this into Claude Code or Codex.

> Help me hand off a memory using https://memrize.ai/guides/share-memory-claude-code-codex#start-in-your-agent. If setup is needed, follow https://memrize.ai/agents.md and wait for my approval. Ask which note to share and give me the handoff prompt.

Paste the resulting prompt into the receiving chat. See the [verified handoff](https://memrize.ai/guides/share-memory-claude-code-codex#verified-handoff), [one project brief across three agents](https://memrize.ai/guides/share-project-brief-chatgpt-claude-code-codex) or [other guides](https://memrize.ai/guides).

[Agent setup and permissions](docs/agents.md) · [Agent handoff](docs/agents.md#start-a-handoff-from-codex-or-claude-code) · [Project hooks](docs/agents.md#share-a-git-project-between-codex-and-claude-code) · [ChatGPT and text-only chats](docs/agents.md#chatgpt-desktop-and-text-only-chats) · [Background services](docs/agents.md#connect-a-background-service)

## Run with npx

From this checkout, use Node.js 22.13+ and npm to build the current package. Replace the sample email and keep the one-time link private. Previously published packages such as v0.1.0 use the older storage format. Read the [upgrade steps](docs/storage.md#upgrade-an-existing-workspace) before opening an existing database.

```sh
sh scripts/package-npm.sh "$HOME/memrize.tgz"
npx "file:$HOME/memrize.tgz" init you@example.com
npx "file:$HOME/memrize.tgz" start
```

Open the invitation after the server starts. Keep the package for later starts. The launcher uses `~/.memrize/memory.sqlite`. To reuse an existing database, set `MEMORY_DB` to its full path before starting. Only run one instance per database.

## Run with Docker

Use Docker Desktop in Linux container mode on Windows or macOS, or Docker Engine with Compose on Linux. Both x86-64 and ARM64 are supported. Open this checkout or the extracted [source ZIP](https://memrize.ai/download/memeriz.zip) in a terminal and replace the sample email.

```sh
docker compose up -d --build
docker compose exec workspace node src/invite.js you@example.com
```

Open the one-time invitation in your terminal and choose a password. Return to [127.0.0.1:4317](http://127.0.0.1:4317) on this computer. Use `docker compose stop` and `docker compose start` to pause and resume.

## Run locally

Use Node.js 22.13+ and npm. Markdown, revision history and search stay in local SQLite. No separate daemon or cloud model is required. Clone the repository or open the extracted `memeriz` folder from the [source ZIP](https://memrize.ai/download/memeriz.zip).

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

Follow the [upgrade and backup steps](docs/storage.md#upgrade-an-existing-workspace) before updating the source in place. With a clean Git checkout, use `git pull --ff-only`. Keep the same database location or Compose project name.

- **Docker** · Stop the service and back up the `workspace-data` volume. Rebuild with `docker compose up -d --build`. Removing the volume deletes the workspace.
- **Node.js** · Stop the server and copy `.data/memory.sqlite` with adjacent journals and the skills directory. For the first upgrade keep the matching `.stash` folder beside the database. Conversion preserves its files. Run `npm ci`, then `npm start`. See [storage and recovery](docs/storage.md#local-workspace).

Reopen an existing note to verify the update. Both setups expose the workspace only on loopback by default. [Connect a local agent](docs/agents.md#local-workspace) on the same computer.

## Your memories

With automatic capture running, you can leave the dashboard closed. The Organizer summarizes each clear fact in a short title and keeps the original statement underneath. Conflicting or uncertain suggestions stay out of agent recall. [Dashboard audit and automation limits](docs/dashboard-audit.md)

The dashboard opens with search and recent memories. Use **List** to switch to Graph or Files, and **Tools** for projects, organization and transfers. Archived and superseded notes stay under **Filters → Status**. Use **Filters → Saved automatically, unedited** to find captured notes. Choose the pencil to edit a memory or the trash icon to delete it. **Undo** restores a deletion. Open a memory to change its status, choose **More actions → Copy for chat** or use **More actions (…)** for links, the graph, version history and recall tests. Choose **New memory** to add one yourself.

Open **Tools → Projects → New project** to give a project a name, a description and optional aliases. Choose **Add memories** to attach existing notes. You can group more than 24 notes and search within that project. Titles starting with `Decision ·` or `Next step ·` appear in the corresponding briefing sections. Reopen the briefing to see additions and edits since your last visit.

Try “Resume Project Atlas” in a linked coding agent. [Refresh project setup](docs/agents.md#share-a-git-project-between-codex-and-claude-code) for existing checkouts to enable automatic briefings.

| View | What you can do |
| --- | --- |
| List | Search or filter notes by type and status. Pin important notes or archive them to remove them from ordinary recall. |
| Graph | Focus on a topic in **Highlights**. Choose **All items** to pan across notes, files and conversations or open a point to edit or link a note. |
| Tools → Import / Export → View JSON | Copy or download all profile memories and confirmed links. Filters apply to Graph and List only. |

**Activity** groups recent corrections with their earlier values. **Undo update** brings the earlier fact back. **Forget** removes the current note from recall. When the two automatic notes are untouched and linked only to each other, **Forget both** moves them to Trash together. You can restore them in one step. Other superseded notes stay out of normal recall. The original conversations and files stay in place.

### Bring your history

Choose **Tools → Import / Export → AI history** to [review conversations and notes](docs/history.md) before a manual import. This preview uses local rules. [Automatic capture](docs/history-sync.md#automatic-capture) uses model extraction. [One-time local AI review](docs/history-sync.md#local-review-with-optional-ollama) is also available.

Open **Activity** to see recent saves, inspect optional suggestions or [manage the temporary inbox](docs/history-sync.md#memory-organizer). You can also [preview saved history](docs/history-sync.md#revisit-saved-history) before queuing earlier messages.

On enabled profiles, **Graph → Overview** groups [subjects and their sources](docs/history.md#explore-imported-memories) under headings such as About and Projects. Open a dashed branch to check a suggested connection. **Graph → Runs** shows recent organizer runs and updates.

### Files and conversations

Open **Files** to [upload, search and read scans](docs/files.md), save conversations and [link messages to exact file versions](docs/capture.md). You can also [sync sources](docs/sources.md) from GitHub or Google Drive, including [background checks](docs/sources.md#keep-checking-after-the-browser-closes) while the browser is closed. [Storage limits](docs/storage.md#file-library)

### Search, review and share

- Choose **Filters** to narrow the graph or list by type and status. **Memories only** limits a profile search to notes.
- Choose **Search this profile** or press **Ctrl/⌘ + K** to search notes, current file revisions and messages in this profile. Agents with file access can use `search_workspace`.
- Open **Tools → Settings → [Memory health](docs/health.md)** to check for duplicates, conflicts, expired facts and memories with no recent recorded use. **Agent activity** shows up to 100 recent requests, including which notes were opened or returned.
- Choose **All suggestions** in Memory health to check possible links. Use **Contradicts** for a conflict or **Supersedes** to replace an older decision. [Links and recall](docs/storage.md#links-status-and-upgrades)
- Use [Manage profiles](docs/profiles.md) to rename, archive, restore or permanently delete a profile. **Trash** lets you recover deleted notes for 30 days by default.
- Use **Tools** to transfer notes, [import a Markdown folder](docs/storage.md#import-a-markdown-folder) or [back up and restore a profile](docs/backup.md). Choose **Encrypt and save progress** to resume a download after a reload. Restores can resume for 24 hours.
- [Publish a skill](docs/storage.md#skills) or [share selected notes and files with a team](docs/team.md).

## Development

Run `npm ci` and `npm test` from the repository root with Git and Python 3 available. Tests use disposable workspaces and run without AWS credentials by default. See [AGENTS.md](AGENTS.md) for the code map, focused tests and isolated development setup. Include verification steps and synthetic examples in pull requests.

### Memory benchmark

After `npm ci`, run `npm run --silent benchmark > results.json` to measure local SQLite recall. Run `node scripts/benchmark-storage.mjs` for write timings and revision checks. The [script](scripts/benchmark-memory.mjs) starts a disposable loopback server with separate sending and receiving MCP clients for each profile. It uses synthetic notes and makes no model calls.

The historical [original run](public/memory-benchmark-baseline.json) and [updated run](public/memory-benchmark.json) used the former storage backend. Each covered 16 questions in both profiles, 8 corrections and 320 timed searches. Token counts cover the text returned by `search_memory` using `cl100k_base`. Local timings and token counts can vary.

Run `node scripts/benchmark-queries.mjs` for a separate SQLite check with 24 answerable questions and 12 negative controls. The output includes the expected and returned titles for each question. See the [method and pinned revisions](https://memrize.ai/guides/memory-benchmark#reproduce) to repeat both comparisons.

### Public pages and analytics

[Public routes and opt-in analytics](docs/deployment.md#public-pages-and-analytics) · [Sitemap](https://memrize.ai/sitemap.xml)

## Deploy to your AWS account

For a new invitation-only workspace, open [AWS CloudShell in Ohio](https://us-east-2.console.aws.amazon.com/cloudshell/home?region=us-east-2) in the account you want to use. With Node.js 22.13+ installed, paste this command.

```sh
git clone --depth 1 https://github.com/tmoreton/memrize.git && cd memrize && npm run deploy:aws
```

Already in a checkout? Run `npm run deploy:aws`. Review the AWS account, region and stack, enter the first administrator email and type `deploy`. The installer tests the code, creates the resources, verifies that public signup is closed and sends a Cognito invitation. Open the printed workspace link to sign in. AWS provides the HTTPS address. No domain or separate mail service is needed.

AWS charges apply. Preview without making changes with `npm run deploy:aws -- --plan`. See [requirements, retries and updates](docs/deployment.md#private-quick-start), [public enrollment](docs/deployment.md#standard-deployment), [storage and costs](docs/storage.md) and [account usage](docs/usage.md).

- <a name="regional-domain-with-existing-agent-connections"></a>[Regional domain with existing connections](docs/deployment.md#regional-domain-with-existing-agent-connections) · <a name="redirect-http-on-the-regional-domain"></a>[HTTP redirects](docs/deployment.md#redirect-http-on-the-regional-domain)
- <a name="optional-custom-domain-and-private-enrollment"></a>[Custom domain and private enrollment](docs/deployment.md#optional-custom-domain-and-private-enrollment) · <a name="1-create-the-aws-resources"></a>[Create resources](docs/deployment.md#1-create-the-aws-resources) · <a name="2-publish-the-release"></a>[Publish a release](docs/deployment.md#2-publish-the-release) · <a name="3-invite-your-first-administrator"></a>[Invite the first administrator](docs/deployment.md#3-invite-your-first-administrator)

### Connect Codex or Claude Code to your AWS workspace

Follow the [agent setup guide](docs/agents.md#connect-an-agent) to approve a connection or configure per-prompt project recall.

### Verify and remove a deployment

Check the [verification and teardown steps](docs/deployment.md#verify-and-remove-a-deployment) for retained data and logs.

## License

[Apache License 2.0](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.txt)
