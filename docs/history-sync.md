# Continuous history sync

## Automatic capture

Start **Connect an agent** on the computer where Codex or Claude Code keeps your sessions. The native installer needs Node.js 22.13+ for capture. To build the approval picker it reads local session metadata and includes up to 120 short project labels and installation-specific identifiers in the approval link. Keep the link private. Messages stay on the computer until you approve.

**Automatic capture is on by default** for new profiles. It starts after you approve setup. To change this default before connecting, open **Tools → Settings → Automatic memory**, change the checkbox and save. Turning it off also stops existing managed helpers for the profile. You can still choose automatic memory when approving a later connection.

**Automatic memory** preselects both agents, all current and future projects, projectless chats and older messages. Pick the destination profile. Expand the chat selection to adjust each source before approving. **Choose permissions** skips the watcher and file access. Capture lets the agent read and change all notes in the profile. Sharing profile files and conversations is a separate option that starts off. The project choices limit automatic capture. Use separate profiles to keep clients’ saved material apart.

Once you approve, Memrize enables the Organizer for this profile and the installer starts a background Inbox helper after verifying the connection. It checks Codex `sessions` and `archived_sessions` and Claude Code `projects` on this computer. Setup honors `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. A project is the session’s working directory. Sessions with no directory, a home or root directory, or an automatically dated Codex chat folder count as projectless. Mixed directories, subagent logs, links, unsupported formats and files over 64 MiB are skipped.

Only filtered user messages up to 8,000 characters go to the Inbox, along with the source, timestamps and opaque IDs. The helper also reports short project labels and counts. It excludes assistant replies, tool output and attachments. Privacy filters can miss sensitive text. The helper checks for changes about every 30 seconds and requests one bounded Organizer batch at a time. Older histories can take several passes. The default extraction model is [Amazon Nova Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html) on Amazon Bedrock. Model charges may apply.

Some tools record background work as user messages. The helper skips Codex sessions marked as internal, delegated, guardian review or memory consolidation. In Claude Code it skips turns marked as synthetic, delegated or from a source other than a person, including scheduled tasks and peer messages. Older logs without origin labels still use the usual content checks. These checks cannot identify every automated message.

You can leave the dashboard closed. Click the sync status under the profile name to open **Automatic memory**. If several devices sync this profile, choose a device. Expand **Advanced** for skipped items or choose **View activity** for recent saves. **Pause sync** stops new submissions from that device. It leaves saved memories and queued messages in place. Resuming or changing scope starts with new messages unless you select **Include older messages in this scope**. To inspect a conflicting or uncertain claim, choose **Activity → Optional suggestions** in the profile. The Organizer must stay enabled. Earlier connections approved with file access still pause when it is revoked.

The private helper and checkpoint live under `~/.memrize/history-sync`. With **Resume capture at computer sign-in** selected, the installer adds a per-user LaunchAgent on macOS or a user service on Linux with systemd. The startup entry contains no credentials. A lock prevents a second watcher from running. Each pass checks the approval and scope before reading chats. Access lasts up to 30 days and ends on revocation.

Ask the connected agent “Is my memory working?” to check its last sync. A healthy helper checks in at least every five minutes. Ten minutes without a check-in is reported as stale. Network errors retry automatically and failed model batches stay queued until retry or expiry. To restart a stopped helper, ask the agent on the same computer to [repair capture](../public/agents.md#check-or-repair-capture). This reuses the existing approval. It cannot resume a grant paused by the owner.

Other writable MCP clients, project hooks and shared tabs preselect auto-save. Where the approval shows the model, choosing auto-save enables the same Organizer for the profile. Each new tool submission can trigger one batch. These clients can only submit user statements that the host provides. They cannot read back older chats through MCP. Approving auto-save alone grants no file access.

## Automatic cleanup

The enabled Organizer can archive up to four unedited auto-saves per pass. It keeps the saved copy of an exact match on type, title and text, preferring the owner's copy. A single statement starting with “Today only,”, “For today only,”, “Just for tonight,” or “For this session only,” can be archived after seven days or the Inbox retention period, whichever is longer. Pinned, linked, corrected and manually restored memories are protected. Other possible duplicates and uncertain dates stay optional suggestions.

Use **Filters → Status → Archived**, open the note and change its status to **Active** to bring it back. An agent with edit access can also restore it. Archiving preserves the note and its history.

## Manual sync

For separate command-line sync, run the helper below on the computer where Claude Code or Codex stores the sessions you want to share. Avoid running two helpers for the same sessions. For occasional transfers or item-by-item review, use **Tools** in the dashboard.

## Connect one profile

1. Use Node.js 22.13 or later. From the [Memrize source download](https://memrize.ai/download/memeriz.zip), extract the whole folder and open a terminal there. The helper uses built-in Node modules.
2. In **Agent connections**, create a dedicated **Look up and save memories** connection for your destination profile. Choose **Background service · automatic renewal** on the hosted site for ongoing use, or download a bearer connection file from **Other MCP client**. Store this private JSON file outside your projects and session folders. Restrict it to your user account. Never paste its contents into a command or chat.
3. Choose a mode. For any mode except `memories`, enable the connection in **Files → Access & retention**. This grants access to existing files and conversations across the profile. Use a separate profile for private projects.

| Mode | Eligible content |
| --- | --- |
| `memories` (default) | Extracted notes that pass automatic checks |
| `inbox` | Filtered user messages for the enabled organizer, without saving transcripts or attachments |
| `conversations` | Notes plus user and assistant messages |
| `files` | Notes, messages and selected file snapshots under the required `--files` folder |

The helper uses the write access you explicitly grant. It operates independently of the **Automatic memory for facts and preferences** switch. Avoid running project chat capture and history sync for the same sessions, as they can produce separate copies of a conversation.

## Memory organizer

Approving native capture enables the Organizer. To enable it separately, select the destination profile, open **Tools → Settings → Automatic memory**, select **Save memories automatically** and choose **Save settings**. The helper processes approved captures in the background. Open **Activity** to see recent saves. **Advanced → Run now** processes one batch manually and checks earlier notes for clutter and missing project links. Manual profiles show **Run now** directly.

- **Collect** with `--mode inbox` in the command below. The watcher sends user messages up to 8,000 characters after local privacy checks. Assistant replies, tools, attachments, Markdown sources and larger turns are omitted. It sends a provider, timestamp and opaque identifiers with the text. Filters can miss sensitive information. Only select projects appropriate for this profile.
- **Keep** explicit saves immediate. Eligible auto-saves from MCP and the ChatGPT tab enter the Inbox for processing. The existing sync modes stage automatic notes too, reported as `staged`. Conversation and file modes still store their selected originals. The organizer reads eligible user messages from newly synced or agent-saved conversations. Staged items are separate from notes, search results, graph data and backups.
- **Activity** with model extraction. The model summarizes each fact in a short title. Memrize checks the quote against the user message, skips repeated claims and saves clear statements with their original wording. A suggested link can stay optional while the fact saves. If a newer claim disagrees with a saved one, review the evidence before replacing the earlier note or flagging a conflict. An accepted replacement retains history. Archive a recent addition to exclude it from normal recall and restore it in List view. Opaque receipts help prevent retries from recreating a deleted note.
- **Choose retention** of 1, 7 or 30 days for pending messages and unsaved proposals. Seven days is the default. The Organizer keeps up to 40 unsaved suggestions per profile, retiring older ones to make room. Suggestions about existing notes have a separate limit. Neither list blocks automatic saves. Expired content is ignored and reclaimed on the next organizer visit, inbox write or sweep. Turning the organizer off clears the pending queue and proposals. Existing files, conversations and saved memories have separate controls.

The local server checks for a nightly run at 07:00 UTC and catches up on restart. [Hosted scheduling](deployment.md#optional-hosted-memory-organizer) is optional. Automatic capture can process the Inbox without a nightly job. Each batch processes up to 12 messages and 16,000 characters, with up to ten batches per profile each night. If the inbox fills, process pending messages and retry sync.

Check **Graph → Runs** for the inbox count, the last seven batches and recently updated subjects. The saved total includes promoted facts. Open [Overview](history.md#explore-imported-memories) to inspect sources and review suggested links.

### Revisit saved history

Open **Activity → Advanced → Revisit saved history** to check earlier Codex and Claude material already in this profile. Previewing reports counts without queuing messages or sending text to a model.

- **Preview conversations** checks saved history imports and synced conversations. The inbox stores references to their user messages.
- **Preview history files** checks matching filenames such as `Codex history 2026-10.txt` and `Claude Code session.jsonl` up to 512 KiB each. Use supported JSON exports or text transcripts with a speaker on every line, such as `User: I maintain Orchard.` Queuing copies filtered text into the inbox. New memories from these files require owner approval.

The preview counts filtered user messages up to 8,000 characters each. It excludes assistant replies, tool output and attachments. Choose **Queue** with the displayed count to stage up to 120 messages or 512 KiB of records per confirmation. Preview again for remaining messages. The organizer uses the settings in effect when it processes the batch.

### Optional model settings

Model extraction sends filtered Inbox text and up to 12 relevant, filtered notes from this profile to Amazon Bedrock. This includes messages already queued in the profile. Uncertain suggestions and proposed corrections need review. The model cannot edit or delete memories. Failed batches stay available for retry until expiry. Automatic capture never switches to rule-based extraction on failure.

**Tools → Settings → Automatic memory → Advanced** offers two additional choices. Both start off.

- **Connect topics across this profile** sends filtered saved memories and pending suggestions to Bedrock to group subjects and suggest connections in Overview. Each pass covers up to 60 sources and 16,000 characters of note text. Nightly runs check for new evidence. Choose **Advanced → Update overview** for a manual pass, even with an empty inbox. You can leave inbox extraction on rules and still use analysis. The analysis model only sees eligible memories and suggestions, so it can miss facts that rules skipped. Amazon Ergo can process these records across US AWS Regions.
- **Save corroborated facts** requires model-based inbox extraction. It can save a pending suggestion automatically when matching first-person statements appear in two distinct saved conversations. Repeated messages from one conversation, inbox-only captures and history files cannot corroborate a fact. Conflicts still need review.

For local development, configure an AWS Region and credentials with permission to invoke `amazon.nova-lite-v1:0`. Set `MEMORY_CONSOLIDATION_MODEL` to override the default and `MEMORY_PROFILE_MODEL` for optional profile analysis. Existing Organizer settings remain in effect until the owner changes them or approves full capture. See [deployment settings](deployment.md#optional-hosted-memory-organizer) for permissions and model tests.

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

## Local review with optional Ollama

Run the following from a fresh Memrize source download. Choose a new JSON path in a private folder outside your project and session folders. The destination must not already exist. The review reads existing history regardless of checkpoints, requires no connection file, and never uploads or changes the sync cursor.

```sh
mkdir -p "$HOME/.memrize"
node scripts/history-sync.mjs --project "$HOME/Code/my-app" \
  --source "$HOME/.claude/projects" --source "$HOME/.codex/sessions" \
  --review "$HOME/.memrize/review.json"
```

For optional AI classification, start Ollama with a local GGUF text model that supports structured output. Use `ollama list` to find its name. Repeat the command with a new output path and add `--model qwen3:1.7b --limit all` if that model is installed. The default is 32 ranked passages. A numeric limit can range from 1 to 2,048. Use `all` for every eligible passage. Large scans can take several minutes.

The helper sends small batches of eligible user excerpts to `127.0.0.1:11434`. It skips sensitive turns, code and likely instructions, checks local weight metadata, rejects cloud aliases and redirects, and has no external model fallback. Use a trusted local installation. The model chooses categories for original passages. It cannot author memories, call tools or approve writes. Model classifications may be wrong.

Open **Tools → Import / Export → AI history** on the destination profile and select the review JSON by itself. It contains proposed text, source positions, dates and aggregate counts. It omits raw transcripts, private paths, credentials detected by the filters and attachments. Review excerpts carefully. No filter detects every secret. Redacted, contextual and model suggestions always require individual approval.

## Reprocess notes

To check previously scanned messages with improved rules, run the original one-time command with `--mode memories --reprocess`. Inspect the local preview and repeat with `--apply` to save eligible notes. The server checks existing text and import receipts, including prior edits and deletions. The command never replays transcripts or attachments and leaves the ongoing sync checkpoint intact. Use a review file first if you need to compare similar wording, conflicting decisions or inferred relationships.

## Boundaries and checkpoints

- Repeat `--source` for additional folders or files and `--project` for additional working directories. A session directory is searched recursively for JSONL logs, skipping symlinks, hidden folders, `node_modules` and `subagents`. Logs need a working directory within one approved project. A session with missing or mixed project identification is skipped. The helper reads working directory metadata locally. Review the source folders before approving them.
- Explicit `AGENTS.md`, `CLAUDE.md` and `MEMORY.md` files must be within an approved project. An explicitly selected Claude or ChatGPT JSON export authorizes **all conversations in that file** because exports lack a checkout boundary. Sync monitors the selected file only. Download a fresh export to update it. Use the dashboard for ZIP archives. Each source file can be up to 64 MiB.
- The watcher skips messages flagged by local privacy checks, plus replies to flagged prompts. It looks for lasting details such as a role, a named project, a preference or a recurring workflow. For example, “We use pnpm for this repo” is saved as **Package manager · pnpm** with the original text. Open tasks, one-time requests, uncertain statements, assistant suggestions and detected conflicts stay out of automatic memory creation. Conversation modes can still save the underlying messages. The watcher never confirms graph relationships. Filters can miss sensitive information. Use the dashboard for content that needs review.
- File mode considers up to three references per eligible new message. It can read UTF-8 `.txt`, `.md` and `.csv` files up to 64 KiB each under the same named subfolder in each approved project. It skips hidden files, links, suspected secrets and embedded export attachments. A snapshot reflects the file on disk when sync reads it. A historical reference may now point to a newer version. File edits alone do not trigger uploads.
- `baseline` counts existing messages left out on this pass. `eligible` counts candidate messages before extraction. `withheld` counts privacy exclusions. `ignored` counts unsupported, unreadable or out-of-scope sources. Compare the reported notes, messages and files with your profile. Preview counts can be higher because server deduplication and quota checks happen on import.
- The helper keeps private checkpoints containing file and message hashes, counts and timing information under `~/.memrize/history-sync`. Each workspace credential, combination of source and project paths, mode and selected files folder gets its own checkpoint. Changing those choices starts a new baseline. Adding `--include-existing` later includes previously baselined messages. Remove this flag to keep older records in newly discovered sessions out of future passes.
- Unchanged sources are skipped. Changed logs are parsed locally and only pending messages and decisions are submitted. Interrupted imports can be retried with the same options. Check [profile limits](storage.md#file-library) if a sync cannot finish. The watcher retries temporary failures, exits on authorization errors and checks idle access daily. [Background service connections](agents.md#connect-a-background-service) renew through the workspace token endpoint. Standard bearer connections expire and need replacement.

### Recent activity and recovery

**Activity** lists up to 24 recent Organizer changes for this profile. Undo archives a new note, restores an archived note or reverses a correction and restores its predecessor. An edit, pin or relationship change disables an outdated Undo. The activity list uses the current note title and drops deleted notes. To keep the earlier fact out of recall, open the current note and choose **Forget**. For an unchanged automatic pair, **Forget both** moves both versions to Trash and **Restore** brings them back together. If the earlier note has been changed or linked elsewhere, it stays in the profile, archived or superseded.

With approved model extraction and edit access, a clear standalone update such as “I now prefer light mode” can supersede one earlier, untouched automatic preference. The older note stays in history. Only specific first-person preferences, home city and occupation are eligible. Pinned, edited, linked or manually saved notes, older imports and ambiguous statements stay out of automatic replacement. A suggested relationship from the model alone cannot authorize this.

Agent connections distinguishes unused access, the first sync, a recent check-in, retries and a missed check-in. Updated native helpers recover malformed checkpoints using server receipts, back off during network failures and restart after unexpected exits with delays of 2, 10 and 60 seconds. A normal shutdown, revocation or expiry stops the watcher. An existing installation can use the repair procedure above to install the new helper when the previous watcher has stopped.
