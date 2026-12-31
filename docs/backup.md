# Back up and restore a profile

Use **Tools → Import / Export → Backup / restore** in the Memories view. You can move a profile between a local workspace and the hosted workspace, or keep a copy for recovery.

## Download

1. Select the profile you want to save. Pause edits and sync jobs for that profile while the download runs.
2. Choose **Backup protection**. The default keeps the original unencrypted format. **Encrypt with a passphrase** protects the downloaded file. **Encrypt and save progress** also keeps encrypted copies of completed steps in this browser so you can resume after a reload.
3. For encryption, enter and repeat a unique passphrase of 12 to 1,024 characters. Keep it somewhere safe. The browser handles encryption locally and Memrize cannot recover the passphrase.
4. Choose **Download backup**. Keep the tab open until your browser saves the `.memrize` file. Store it privately. Previous edits, file contents, message text and author labels may contain sensitive information.

A backup includes all saved memory versions still in history, statuses, relationships, active files and all their revisions, available OCR text, retention settings, conversations and their message references, and every published skill version. The JSON and Markdown exports remain available for transferring notes alone.

The archive excludes Trash, agent read history, sign-in credentials, grants, sharing permissions, remote connection details, external sync settings, team workspaces and activity logs. No search vectors, local storage paths, or S3 keys are exported. Text or files containing credentials are copied as supplied. Protect them accordingly.

### Resume a download

After a connection error, choose **Download backup** again in the same dialog to reuse completed steps. After closing or reloading the tab, only **Encrypt and save progress** can resume. In the same browser and profile, select that option again and enter the original passphrase. Memrize checks your access, file inventory and memory pages before completing the download.

This option uses browser storage for one download per profile. Run one backup at a time. Saved progress is cleared on completion. Choose **Discard saved download progress** to start over after changes or remove a partial copy from this browser. Clearing site data or losing browser storage can also remove progress.

## Check and restore

1. Sign in to the destination workspace over HTTPS or on localhost. Open **Backup / restore → Restore a backup…** from any profile.
2. Choose a trusted backup, enter the passphrase if encrypted and select **Check backup**. The browser decrypts the file locally, verifies checksums and sends records, including memory text, conversations and skill bundles, to the destination for validation. Uploaded file bytes stay in the browser during this check. No profile is created and no records are written.
3. Review the totals, select **Create a new profile**, enter a unique destination profile name and choose **Restore backup**. Keep the tab open and leave the destination untouched until the restore finishes.
4. Check a previous edit, a relationship, and a linked file in the restored profile. Reconfigure any agent connections and external sync settings you want.

The new profile gets fresh IDs. Links between records and references to specific file versions follow those new IDs. A reference to an already deleted item remains unavailable. The original file expiration dates are retained. A backup containing files that have since expired fails validation. Skill bundles must meet the destination's publishing rules.

Before downloading, Memrize reads each memory page again and compares checksums covering history, statuses, and relationships. If a page changed, pause edits and start a fresh backup. Concurrent writes can still occur after a page is checked, so keep edits and sync jobs paused until the download finishes.

### Resume a restore

If a restore stops, check the same file again from the same account. Choose **Resume interrupted restore**, enter the exact destination name from the first attempt and choose **Restore backup**. You have 24 hours from the start. The workspace checks the archive against the partial profile and resumes at the first uncommitted page. It reuses uploaded file parts for up to one hour. Each resume replaces the prior session, so use one tab at a time.

After 24 hours, start a new restore with a different destination name. The partial profile remains in your workspace. Review it before deciding whether to remove it. A resume cannot merge an archive into an unrelated profile.

## Format and verification

Version 1 uses UTF-8 JSON Lines with a trailing newline. The first line is a manifest with format `memrize.profile`, version, source name, creation time, retention period, counts and ordered page digests. Its `sha256` covers the compact JSON serialization of the manifest before adding that field. Each remaining line is a memory batch, relationship batch, file revision, conversation or skill version. Each page digest covers compact JSON in stored property order, excluding the file's base64 `data` field. The file's own `sha256` covers the decoded bytes and is part of the page digest. Checksums detect corruption. They do not establish who created the archive.

Encrypted files wrap the same data in a binary envelope. The ASCII prefix `memrize.aes-gcm1` and a random 16-byte salt precede the encrypted frames. Web Crypto derives a 256-bit key from the UTF-8 passphrase using PBKDF2 with SHA-256 and 600,000 iterations. Each frame holds up to 1 MiB of plaintext encrypted with AES-GCM and a 16-byte tag. The 12-byte IV is the zero-based frame number in big-endian order. The additional authenticated data is the prefix followed by `:more` or `:last`. The browser authenticates every frame before sending records to the destination.

On restore the workspace rebuilds search indexes from the contents. The hosted workspace regenerates embeddings through the same indexing path as ordinary saves. File transfers use bounded chunks, with the usual limits of 16 MiB per file and 100 MiB per profile including revisions.

Run `node --test test/backup.test.js` for local checks. With a disposable loopback Moto server running, set `MEMRIZE_FILES_EMULATOR=http://127.0.0.1:5000` to also exercise a local-to-hosted-to-local round trip using emulated DynamoDB and S3.
