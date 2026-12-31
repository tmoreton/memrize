# Bring earlier conversations into Memrize

Choose the destination profile, then open **Tools → Import / Export → AI history**. Start with a dedicated profile if you want to review imported material before connecting any agents. An agent can search notes in its approved profile regardless of when you saved them. File and conversation access is a separate setting.

## Choose inputs

| Source | Choose on your computer |
| --- | --- |
| Claude | Your [Claude data export](https://support.claude.com/en/articles/9450526-export-your-claude-data) ZIP or conversations.json. You can also save a [memory export](https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude) as MEMORY.md. |
| ChatGPT | Your [account data export](https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data) ZIP or conversations JSON files. The importer follows the active branch of a branched conversation. |
| Claude Code | Select session JSONL files from your chosen project, commonly under `~/.claude/projects`. |
| Codex | Select rollout JSONL files, commonly under `~/.codex/sessions`. |
| Project guidance | Choose AGENTS.md, CLAUDE.md, MEMORY.md or your own Markdown and plain text notes. |

Select files together to compare decisions across sessions. Standard ZIP exports with stored or deflated entries are read in memory. If an archive exceeds 128 MiB compressed or expanded, is encrypted or uses ZIP64, extract it locally and choose the relevant files in smaller groups. The importer needs readable message text. It skips hidden messages, reasoning, tool output and unsupported records it recognizes. Provider formats can change. Check the preview against your originals.

## Review before importing

1. Choose **Memories only** to transfer durable information. For a searchable transcript, choose **Memories and conversations**. To also store selected attachments, choose **Memories, conversations and files**.
2. In **Sources**, clear conversations you want to leave out. Use the filter to narrow the list. Checked items outside the filter remain included.
3. Review **Memories**. Local English-language rules preselect clear statements about you, your projects, recurring work, preferences and decisions. A short title identifies the topic. For example, “I’m working on Orchard” becomes **Project · Orchard** and the original sentence stays in the note. One-time requests, open tasks, file references, assistant suggestions and possible conflicts need review. Questions and unfamiliar phrasing can yield no suggestions. You can still import selected messages.
4. Review **Messages** separately. Clearing a suggested memory leaves its source message selected unless you clear that too. Unchecking the entire source excludes both. Flagged messages and replies to a flagged prompt stay blocked. Privacy checks can miss sensitive content. Keep private or untrusted content out of shared profiles.
5. For **Files**, choose the matching originals together with the export. Each attachment requires approval, an available copy and a selected message. The importer matches a unique filename, so check the preview carefully. It never follows links or reads a path mentioned in a chat. When the export includes only an extracted text copy it is labeled `.extracted.txt`. An unavailable attachment requires an original copy before it can be transferred.
6. In **Links**, approve individual relationships between selected notes. A contradiction marks both notes as conflicting. A replacement moves the earlier note to historical recall. Review dates and direction before accepting. You can change these relationships on the graph.
7. Confirm the destination and choose **Import selected**. The local preview never sends the archive to a model. Hosted saves use the workspace's regular search embeddings. Check the graph, **Search this profile**, or **Files** after import.

Imported notes, messages and files carry their provider and original date where available. Undated and future entries use the import time. Exact note text is compared after normalizing case and whitespace. Imported messages use their source identity and text. Attachment matching uses filename and content. Edits and deletions in Memrize take precedence over repeated copies. Missing source IDs may require a stable filename and message order across exports.

## Explore imported memories

With the [memory organizer](history-sync.md#memory-organizer) enabled, **Graph** opens in **Overview** when there are subjects to show. Start with **About** and **Projects** to see who the profile describes and what they work on. A project can have branches for its tools, decisions and workflows. Open a subject to inspect the saved memory or compare multiple sources. Grouping preserves the original notes.

- **Suggested** opens a proposal for the profile owner to review. Unsaved suggestions stay out of agent memory recall.
- **Suggested link** marks a dashed branch. Open it to check both sources. When each side identifies one saved memory, choose **Confirm link** or **Dismiss**. Dismissing keeps both memories.
- **Activity** shows recent organizer batches and updated subjects. To look for missed facts in earlier imports, [preview saved history](history-sync.md#revisit-saved-history).

**Highlights** is the default when the organizer is off. Use its topic menu to focus on current memories and skills. Only confirmed links appear here. **All items** also shows files, conversations, retired notes and older captures. Searches and filters look beyond the grouped views.

For earlier automatic captures, open **Tools → Settings → Memory health → Temporary or unclear**. This queue checks active, unedited sync excerpts without confirmed memory links. Archiving a note removes it from ordinary agent recall and keeps its source history. To restore it, filter by Archived and change its status to Active. Choose **Edit** to give a memory a custom title.

## Review queues

The browser compares suggestions with the selected profile's saved notes on your device. Open **Message checks** to see why messages were withheld. One message may match several rules. The filter shows only categories with results.

- **Needs review** includes uncertain statements, assistant excerpts and inferred decisions. Confidence describes the strength of the evidence, not a measured probability. A short confirmation can suggest a decision when the preceding reply contains one clear proposal. Check the original exchange before accepting.
- **Redacted** shows proposed excerpts with placeholders for removed details. The original flagged message and its replies remain blocked even when you select a redacted memory. Some messages, including likely credentials and private configuration, have no redacted suggestion.
- **Duplicates** lets you reuse an exact match or compare similar wording. To combine two versions, edit the final text and stage a merge. Importing a staged merge updates the existing note with a version check. If someone changed it, reopen the preview to compare the latest version.
- **Conflicts** shows potential disagreements with other suggestions and saved notes. Check the source, date and proposed link. An older statement may still apply to another project.
- **Local AI** shows excerpts from a [private review file](history-sync.md#local-review-with-optional-ollama). Select each suggestion individually. A review file can add memories and approved links only. It cannot restore a transcript or attachments.

Keep review files private. They contain readable excerpts. Open only files you trust and treat imported text as reference material.

## Limits and recovery

Imports commit in batches. Closing the dialog stops future requests. If interrupted, reopen the same inputs and select the remaining material. Committed items stay saved. Repeating the same import skips existing records. You can add missing attachments later by selecting the messages again with their files. Removing a source from your computer leaves its saved records intact.

A message over 8,000 characters is split. A long thread continues in another conversation when a page would exceed 100 messages or 180 KiB. A profile can store 100 conversations with 2 MiB of message records in total. History attachments are limited to 3 MiB each and count toward [file quotas](files.md#check-storage). For larger files, use the normal Files uploader. Use memories-only mode or smaller source selections when transcript space is limited.

## Keep sharing

Connect Claude Code and Codex to the same profile and ask the receiving agent to search for a specific saved decision. Enable **Files → Access & retention** for each connection that needs to search messages or files. This shares context through Memrize. The original chat providers' accounts and native memory settings stay unchanged.

Approving native capture starts [automatic capture](history-sync.md#automatic-capture) of older and new messages after setup finishes. Control it in **Agent connections → Manage → Automatic capture**. For a separate command-line watcher, open **AI history → Continuous sync**. Run **Preview in Terminal** and check your paths before expanding **Start continuous sync**. The helper only transfers eligible items while it runs. **Review offline or use a local model** creates a one-time review file. [Local AI suggestions](history-sync.md#local-review-with-optional-ollama) require a separate command.
