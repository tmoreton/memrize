# Back up and restore a profile

Use **Import / export → Backup / restore** in the Memories view. You can move a profile between a local workspace and the hosted workspace, or keep a copy for recovery.

## Download

1. Select the profile you want to save. Pause edits and sync jobs for that profile while the download runs.
2. Choose **Download backup**. Keep the tab open until your browser saves the `.memrize` file.
3. Store the file in a private, encrypted location. The archive itself is unencrypted. It includes previous edits, file contents, message text, and author labels, which can contain sensitive information.

A backup includes all saved memory versions still in history, statuses, relationships, active files and all their revisions, available OCR text, retention settings, conversations and their message references, and every published skill version. The JSON and Markdown exports remain available for transferring notes alone.

The archive excludes sign-in credentials, grants, sharing permissions, remote connection details, external sync settings, team workspaces and activity logs. No search vectors, native Stash paths, or S3 keys are exported. Text or files containing credentials are copied as supplied. Protect them accordingly.

## Check and restore

1. Sign in to the destination workspace over HTTPS or on localhost. Open **Backup / restore → Restore a backup…** from any profile.
2. Choose a trusted backup and select **Check backup**. The browser verifies checksums and sends records, including memory text, conversations and skill bundles, to the destination for validation. File bytes stay in the browser during this check. No profile is created and no records are written.
3. Review the totals, enter a unique profile name and choose **Restore to new profile**. Keep the tab open. Existing profiles are never merged or replaced.
4. Check a previous edit, a relationship, and a linked file in the restored profile. Reconfigure any agent connections and external sync settings you want.

The new profile gets fresh IDs. Links between records and references to specific file versions follow those new IDs. A reference to an already deleted item remains unavailable. The original file expiration dates are retained. A backup containing files that have since expired fails validation. Skill bundles must meet the destination's publishing rules.

Before downloading, Memrize reads each memory page again and compares checksums covering history, statuses, and relationships. If a page changed, pause edits and start a fresh backup. Concurrent writes can still occur after a page is checked, so keep edits and sync jobs paused until the download finishes.

Each restore session lasts one hour. If the connection fails during restore, a partially filled new profile may remain. Retry from the original archive with a different name.

## Format and verification

Version 1 uses UTF-8 JSON Lines with a trailing newline. The first line is a manifest with format `memrize.profile`, version, source name, creation time, retention period, counts and ordered page digests. Its `sha256` covers the compact JSON serialization of the manifest before adding that field. Each remaining line is a memory batch, relationship batch, file revision, conversation or skill version. Each page digest covers compact JSON in stored property order, excluding the file's base64 `data` field. The file's own `sha256` covers the decoded bytes and is part of the page digest. Checksums detect corruption. They do not establish who created the archive.

On restore the workspace rebuilds search indexes from the contents. The hosted workspace regenerates embeddings through the same indexing path as ordinary saves. File transfers use bounded chunks, with the usual limits of 16 MiB per file and 100 MiB per profile including revisions.

Run `node --test test/backup.test.js` for local checks. With a disposable loopback Moto server running, set `MEMRIZE_FILES_EMULATOR=http://127.0.0.1:5000` to also exercise a local-to-hosted-to-local round trip using emulated DynamoDB and S3.
