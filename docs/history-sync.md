# Continuous history sync

Run this helper on the computer where Claude Code or Codex stores the sessions you want to share. It follows only your selected projects and sources while the process is running. Sync is one-way. You can stop at any time and keep the imported items. For occasional transfers or item-by-item review, use **Import / export** in the dashboard.

## Connect one profile

1. Use Node.js 22.13 or later. From the [Memrize source download](https://memrize.ai/download/memeriz.zip), extract the whole folder and open a terminal there. The helper uses built-in Node modules.
2. In **Agent connections**, create a dedicated **Read and add** connection for your destination profile. Choose **Background service · automatic renewal** on the hosted site for ongoing use, or download a bearer connection file from **Other MCP client / Stash**. Store this private JSON file outside your projects and session folders. Restrict it to your user account. Never paste its contents into a command or chat.
3. Choose a mode. For the last two options, enable the connection in **Files → Access & retention**. This grants access to existing files and conversations across the profile. Use a separate profile for private projects.

| Mode | Eligible content |
| --- | --- |
| `memories` (default) | Extracted notes that pass automatic checks |
| `conversations` | Notes plus user and assistant messages |
| `files` | Notes, messages and selected file snapshots under the required `--files` folder |

The helper uses the write access you explicitly grant. It operates independently of the **Auto-save useful memories** switch. Avoid running project chat capture and history sync for the same sessions, as they can produce separate copies of a conversation.

## Preview and start

Replace the connection path and project directory below. Remove any session folder that does not apply. Use your actual session paths if they differ. Without `--apply`, the helper reports counts locally and makes no network requests or checkpoint changes.

```sh
node scripts/history-sync.mjs \
  --connection "$HOME/.memrize/private.json" \
  --project "$HOME/Code/my-app" \
  --source "$HOME/.claude/projects" \
  --source "$HOME/.codex/sessions" \
  --mode memories
```

By default the first applied run records existing messages as the starting point. Include `--include-existing` to preview older messages too. After reviewing your choices, repeat the same command with `--apply` to run once or `--apply --watch` to keep watching. For example, to include earlier work and approved file snapshots from a single project:

```sh
node scripts/history-sync.mjs \
  --connection "$HOME/.memrize/private.json" \
  --project "$HOME/Code/my-app" \
  --source "$HOME/.codex/sessions" \
  --source "$HOME/Code/my-app/AGENTS.md" \
  --mode files --files docs --include-existing --apply --watch
```

The helper checks for changed sources every 30 seconds. Use `--interval 120` to change this to two minutes. To run on a schedule, have a scheduler invoke the same one-time command with `--apply` and absolute paths under the same user. Keep one process per configuration. **Ctrl+C** stops the watcher. **Revoke** in Agent connections prevents future writes. Removing a local source does not remove its imported copies.

## Boundaries and checkpoints

- Repeat `--source` for additional folders or files and `--project` for additional working directories. A session directory is searched recursively for JSONL logs, skipping symlinks, hidden folders, `node_modules` and `subagents`. Logs need a working directory within one approved project. A session with missing or mixed project identification is skipped. The helper reads working directory metadata locally. Review the source folders before approving them.
- Explicit `AGENTS.md`, `CLAUDE.md` and `MEMORY.md` files must be within an approved project. An explicitly selected Claude or ChatGPT JSON export authorizes **all conversations in that file** because exports lack a checkout boundary. Sync monitors the selected file only. Download a fresh export to update it. Use the dashboard for ZIP archives. Each source file can be up to 64 MiB.
- The watcher skips messages flagged by local privacy checks, plus replies to flagged prompts. It excludes uncertain notes, assistant-derived suggestions and detected conflicting notes from automatic memory creation. It never confirms graph relationships. Conversation modes can still save the underlying messages. Filters can miss sensitive information. Use the dashboard for content that needs review.
- File mode considers up to three references per eligible new message. It can read UTF-8 `.txt`, `.md` and `.csv` files up to 64 KiB each under the same named subfolder in each approved project. It skips hidden files, links, suspected secrets and embedded export attachments. A snapshot reflects the file on disk when sync reads it. A historical reference may now point to a newer version. File edits alone do not trigger uploads.
- `baseline` counts existing messages left out on this pass. `eligible` counts candidate messages before extraction. `withheld` counts privacy exclusions. `ignored` counts unsupported, unreadable or out-of-scope sources. Compare the reported notes, messages and files with your profile. Preview counts can be higher because server deduplication and quota checks happen on import.
- The helper keeps private checkpoints containing file and message hashes, counts and timing information under `~/.memrize/history-sync`. Each workspace credential, combination of source and project paths, mode and selected files folder gets its own checkpoint. Changing those choices starts a new baseline. Adding `--include-existing` later includes previously baselined messages. Remove this flag to keep older records in newly discovered sessions out of future passes.
- Unchanged sources are skipped. Changed logs are parsed locally and only pending messages and decisions are submitted. Interrupted imports can be retried with the same options. Check [profile limits](storage.md#file-library) if a sync cannot finish. The watcher retries temporary failures, exits on authorization errors and checks idle access daily. [Background service connections](agents.md#connect-a-background-service) renew through the workspace token endpoint. Standard bearer connections expire and need replacement.
