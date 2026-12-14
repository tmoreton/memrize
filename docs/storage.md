# Where Memrize stores data

## Local workspace

Local search uses a profile-specific SQLite index of title and word-prefix hashes. The first startup after an upgrade reads existing Stash notes once to populate the index. Adds, edits, restores and deletions update it in the same transaction as the current revision. A search opens candidate notes and verifies the actual text before ranking them. Broad queries can still read many notes. The index contains no copies of the note bodies. Hashes can reveal common word prefixes, so protect the database and its backups as carefully as the notes.

Each profile has a private Strands Stash mount. Saving or editing a memory invokes the upstream `stash note save` command. Each revision has a distinct topic. Memrize reads the resulting Markdown back before committing its reference. SQLite handles the account, connection permissions, titles and version checks. It also links the latest revision and up to ten earlier revisions. Previously saved history can contain inline snapshots from older releases.

The server starts Stash on demand. It requires a Unix socket on the local machine. Set `MEMRIZE_STASH_BIN` to an absolute Stash binary path to override the bundled version. Stop the server before backing up the SQLite file, its adjacent `.stash` directory and the `.skills` directory if present. To restore, place them together and start the server with `MEMORY_DB` pointing to the restored SQLite file. Each profile’s note files are under `.stash/profiles`. When a copied workspace contains mount registrations for a previous location, the server rebuilds its Stash runtime in a private local temporary directory. Verify the restore by opening an existing note and saving a new one. Interrupted upgrades resume on the next start. Use the dashboard’s JSON export to transfer memories between installations.

## Hosted workspace

DynamoDB stores the text, the last ten revisions, permissions and an embedding for each memory. The API generates a normalized 256-dimensional Titan embedding and commits the memory and chronological listing entry in one transaction. The vector index partitions by owner and profile. Searches read current records before returning them and include recent writes while the index catches up. Browsing reads chronological references in pages. Back up the DynamoDB table and private, versioned S3 skills bucket.

Stash, Codex and Claude Code use the same scoped Memrize MCP endpoint. Use the [agent setup guide](agents.md) to connect a local machine or a trusted AWS agent. The local Stash installation requires no cloud model.

Both versions rank matching words, phrases and common variants such as “sign off” and “approve”. Hosted search requests up to 100 vector matches, loads candidates in groups of 25 and includes up to 32 writes from the last minute. It ranks the complete candidate set before pagination. Exact normalized titles take priority among eligible results. Recency, pinning and confirmed connections can boost relevant matches. Project context adds a single step of confirmed links from up to five leading matches.

Memory search also recognizes common questions about appearance, readership, onboarding and retention. For example, asking how long to keep audit snapshots can find a note about audit backup retention. The subject still matters, so a general backup rule alone cannot satisfy that text search. These rules apply to notes. Document search uses its own matching rules for excerpts.

When either pool fills or vector search is unavailable, the hosted service checks a keyword index for additional matches. Each new or edited note stores compact title and word-prefix hashes on its timeline entry. Each transaction that changes text or deletes notes writes one revision marker per affected profile. On the first lookup, the service reads the profile’s timeline in pages and derives missing hashes from older notes. No bulk migration is needed. The first search in a large older profile can still be expensive.

A warm runtime can reuse the index for five minutes after checking the current revision. The cache holds only hashes and note keys, isolated by table, account and profile. Large indexes are processed in chunks. If the revision changes during a rebuild or a known note is missing from the timeline, the service falls back to a paginated text query. It reads current records before ranking, so hash collisions can add reads but cannot qualify a result.

**Search all** combines notes, current file revisions and conversation messages within one profile. Agent access to `search_workspace` requires explicit file permission and a current connection. Search results include a version or message ID where applicable. Hosted search shares one query embedding across notes and files within a request. Repeated passages sampled while indexing a document share one embedding per distinct model input.

For deletion, recovery and agent access while archived, see [Profiles and Trash](profiles.md).

## Links, status and upgrades

**Review links** and [Memory health](health.md) scan the profile in pages and compare memories across pages. They suggest duplicate text, possible conflicts, past dates and related notes. Approvals check the current revisions. Dismissals stay in this browser and suggestions can return after the underlying details change. Memory health also shows recent agent opens and search results.

The dashboard graph reads up to 150 memory records per page from the selected profile, using only IDs, titles, types, statuses, update times and links. SQLite reads metadata without opening Stash notes. DynamoDB projects these fields from the current rows. The initial graph requests up to four pages. If more remain, it also includes the latest 16 summaries so recent writes stay visible. **Load more** expands that range. Text search uses the normal recall results. The graph draws an edge only when both displayed endpoints have matching links.

Existing notes start active with no links. SQLite adds a metadata column on startup. DynamoDB stores the new fields on existing memory items when needed. No separate graph database or backfill is required. Each link is stored at both ends in the same profile. A conditional transaction checks the content and graph revisions before updating both notes. Graph edits leave the text, edit history, timestamps and embedding intact. Deleting a note removes its links from neighbors.

Opening a note or reviewing a save can suggest up to five links using similar notes and recent entries. Hosted suggestions reuse the note's embedding. Shared terms and recognized facts or preferences with different values help identify candidates. These rules can miss conflicts. Suggestions have no effect on status or recall until accepted.

Profile JSON exports use `memeriz.v2`. Import maps the original IDs to the destination notes, including duplicate matches, before restoring selected links and statuses. Older `memeriz.v1` exports still import as notes. Back up the underlying store for full revision history and permissions. After graph writes, use a graph-aware release for recovery. Older code ignores status and can overlook links during deletion.

## Hosted auto-save

Hosted auto-save checks recognized subjects using strongly consistent reads in the workspace table. Saves, imports, edits, undo, and deletions maintain these entries in the memory transaction. New profiles use the index immediately. Older profiles continue checking their existing notes until their backfill completes.

Index version 2 includes answer length and seat preferences. Version 1 profiles continue to use their existing index for other subjects. The two new subjects fall back to checking the profile's notes until the version 2 backfill completes.

When a caller includes a request ID, the storage transaction records the original save outcome under a key derived from the profile, connection and request ID. The receipt stores a fingerprint, operation, status and optional note ID. It contains no note text or undo credential. It survives edits and note deletion to prevent accidental recreation. Deleting the profile removes its receipts.

For an existing installation, deploy the updated runtime and wait for invocations of the previous release to finish. Deploy the temporary `infra/migrate-capture-index.yaml` stack with the runtime role, table and deployed release. Run `node scripts/backfill-capture-index.mjs backfill FUNCTION_NAME`, then run it with `verify` in place of `backfill`. Use the function name from the temporary stack's output. Both passes are restartable. Verification checks current memories and index entries in both directions. Remove the temporary stack after verification reports zero mismatches and zero profiles awaiting backfill. Keep index maintenance enabled on subsequent releases, including when rolling back unrelated changes.

## Upgrading an AgentCore installation

1. Package and upload the new release to the existing assets bucket. Preserve the previous release key and source template.
2. Deploy the temporary `infra/migrate-agentcore.yaml` stack named `<workspace-stack>-vector-migration` with the existing table, runtime role name and ARN, legacy memory ARN and ID, assets bucket, and new release key. Its Lambda is callable only by AWS operators.
3. Disable the existing `PublicationStream` event source mapping, wait until it is disabled and outstanding worker invocations have finished. The old app continues serving pending bodies from DynamoDB.
4. Invoke the temporary stack’s `FunctionName` with `{"mode":"copy"}`, passing the returned `cursor` to each subsequent invocation until absent. The command `sh scripts/migrate-agentcore.sh copy` handles pagination. Repeat with `verify`. Resolve any missing bodies, conflicts or digest mismatches before switching. Take an on-demand backup of the hydrated DynamoDB table.
5. Deploy the main template and new release, preserving the existing domain, account, bucket and sign-in parameters. Wait for the table and its vector index to be active. Run `finish` and `verify` through all pages. Require zero incomplete rows, stale references and conflicts, and verify the public API with a disposable login. Delete the temporary migration stack. The old AgentCore resource is retained for recovery. After the rollback window, the operator can retire it separately.
6. To recover, restore the hydrated table into a separate installation, wait for the vector index to finish rebuilding, and verify profile reads before routing traffic.

## Import native Stash notes

In a local or hosted profile, choose **Import → Stash notes**, select the mount folder containing `local/memories`, and give that source a distinct name such as `work-laptop`. Reuse the name on subsequent imports. Memrize reads only Markdown notes directly in that directory or its session subdirectories. Its own revision files are skipped. Imports keep each session and profile separate. Re-importing updates a previously imported note and keeps its history. Workspace edits and deletions take precedence. Empty notes and notes over the workspace limit of 4,000 characters are reported and can be split before import.

## Skills

Choose **New memory → Type → Skill** in the profile. Enter a name, description and instructions, or upload a standard skill folder. Uploaded `SKILL.md` files need YAML frontmatter with a `name` matching the folder and a nonempty `description`. Skills appear alongside memories and under the **Skill** type filter. Open a skill to browse its versions, preview text files, download assets, or publish edited instructions. Edits preserve supporting files and earlier versions. Local installations use files and hosted installations use private S3. Agents can read the profile’s pins with `list_skills` and `get_skill`.

Select a version, pick the target, and copy the install command to the connected device. Run it inside the linked coding project or on a device paired through the current installer. For AWS, select **Strands**, set the skills directory, and pass `--connection /path/to/connection.json` when using a downloaded profile connection. Point the Strands AgentSkills plugin at that directory. The command checks the profile and full content hash before installing. Run it with a new pin to update. Local edits block replacement.

For offline use, download the bundle and run `npm run skill:install -- BUNDLE.json codex`, `BUNDLE.json claude`, or `BUNDLE.json strands ./skills` from the source checkout. Installation uses Python 3.9+ on macOS or Linux. Skill scripts are installed without executable permissions. Review them before enabling direct execution.

## Monthly costs

Local mode makes no AWS requests. Hosted costs depend on Cognito active users, Titan input tokens, DynamoDB table operations and storage, vector writes, search bytes and index storage. Lambda, API Gateway, S3, logging and backups are billed separately. Use the [per-account usage report](usage.md) to monitor consumed capacity, embedding calls and estimated request costs as traffic grows.

[DynamoDB pricing](https://aws.amazon.com/dynamodb/pricing/) · [Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) · [S3 pricing](https://aws.amazon.com/s3/pricing/)

## File library

The dashboard stores files and conversations in the selected profile. File permissions are separate from memory access. See [capture and agent permissions](capture.md) before connecting an agent. The dashboard's JSON view and memory export remain note-only. Download original file versions from **Files**.

- Each profile holds up to 100 files and 100 MiB including revisions. Hosted accounts also have a [500 MiB combined limit](files.md#check-storage) for new uploads, including pending reservations. Each file holds up to 30 revisions, each up to 16 MiB. [Uploads and downloads](files.md) use authenticated requests to the workspace and split larger transfers into verified parts. Browser previews are limited to 80,000 characters. Only supported raster images and inert text are rendered.
- A profile holds up to 100 conversations and 2 MiB of conversation records. Each conversation holds 100 messages or 180 KiB, whichever comes first. Each message holds up to 8,000 characters, 12 memory references and 12 file references. Message order is the order of submission. The timestamps indicate when the workspace saved a message.
- **Access & retention** sets the expiry of new files, including all future revisions of that file. Default retention is indefinite. Expired files become inaccessible immediately. Opening or searching the file list reclaims up to two expired files per request. Inactive profiles may retain inaccessible bytes until their next visit. Delete a file to remove all its revisions and index immediately. Removing a conversation preserves files, removing a file leaves the original conversation with unavailable references, and deleting a memory preserves independently saved messages. Backups follow the existing recovery policy.
- Hosted storage uses the private versioned WorkspaceFiles bucket under an opaque owner and profile prefix within artifacts/. Each write records the exact object version and checksum. A DynamoDB transaction changes the metadata, searchable index and quota together. A failed object deletion leaves a retry receipt for the next file listing. Local SQLite keeps the originals in the library table.
- Search ranks current revisions by filename and indexed text, with hosted Titan embeddings for semantic matches. It falls back to lexical matching if embeddings are unavailable. Automatic extraction indexes up to 24 chunks of 3,200 characters each. Semantic search samples up to eight chunks across the document. The original file is retained intact. Supported formats include plain text, source code, Markdown, CSV, text-layer PDF, DOCX, XLSX and PPTX. For images and scanned PDFs, choose **Read text with OCR** to extract English text in the browser. Other formats remain searchable by name. The extractor runs in a separate time-limited process. Never treat file contents as trusted instructions.
- Operators upgrading an existing workspace should deploy the runtime permission in the main template along with the code. Use the normal release steps and verify with the disposable-account hosted check. The existing private assets bucket and skills access are unchanged. Retained file versions, requests, document indexing and data transfer add usage charges.
