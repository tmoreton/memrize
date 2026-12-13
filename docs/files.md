# Files and document search

Open **Files** in the profile that should hold your documents. Upload a file or open an existing file and choose **Upload version**. Each revision keeps its original bytes. A conversation can refer to the exact revision an assistant read or created.

A profile can hold 100 files and 100 MiB across all revisions. Each file can have up to 30 revisions of up to 16 MiB each. [Access and retention](storage.md#file-library) apply to every revision. A connection needs explicit [file access](capture.md) in this profile to read files or conversations.

## Check storage

Open **Files → Access & retention** to see how much space your files, revisions and pending uploads use across all profiles. Only the account owner can see this total. Hosted accounts have a **500 MiB** file limit across profiles. Self-hosted SQLite workspaces keep the individual profile limits with no combined cap.

An upload reserves its declared size until you finish or cancel it. Open **Files** in the original profile to reclaim expired uploads. Revisions, synced files and files restored from backups count toward the same limit. Conversations, search indexes and OCR text are excluded.

If an existing account is over the limit, you can still view and download saved files. To make space for new files or revisions, cancel unfinished uploads or delete files you no longer need. Deleting a file removes every revision.

## Find the passage

Search for a filename or text in the current revision. Opening a match highlights the passage in the preview. **Jump to match** returns to it. For a semantic match or a passage outside the preview, the preview shows the cited excerpt. Conversation matches open the matching message.

The index covers Markdown, plain text, code, CSV, TSV, PDF text layers, Word documents (.docx), Excel workbooks (.xlsx) and PowerPoint slides (.pptx). A result can cite a line, row, sheet, paragraph, page or slide. Search falls back to filenames for unsupported, unreadable and encrypted documents.

Automatic extraction indexes up to 24 passages of 3,200 characters each. The PDF reader examines up to 48 pages. Hosted semantic search samples up to eight passages spread through the document. Text search remains available if embeddings fail. Choose **Reindex file** to retry extraction or update an older index. If the parser finds no text, the existing index stays in place.

The preview shows up to 80,000 characters. Markdown previews show up to 600 lines and CSV tables up to 60 rows and 24 columns. Use **Download** for the complete original.

## Read a scan

Open the current version of a PNG, JPEG, GIF, WebP or PDF and choose **Read text with OCR**. Confirm to recognize English text on your device. The workspace serves the reader and its language data. Recognition uses a local browser worker. No separate OCR account or service is needed.

The reader examines one image or the first 12 PDF pages, up to 76,800 characters. Recognized text goes back to the selected profile for storage and search, including configured hosted embeddings. It replaces the searchable preview of that revision. The original file stays intact. Check names, dates and numbers against the original before relying on them.

## Agent transfers

With write access, use `save_file` for a single request up to 3 MiB. For a larger file, use the following sequence on the same approved connection.

1. Call `begin_file_upload` with `name`, exact byte `size`, and optionally `mime`, `memoryIds` and a lowercase hexadecimal `sha256`. To revise a file, include its `id` and current `version` using an edit connection.
2. Call `upload_file_chunk` for each zero-based `index` from 0 through `parts - 1`. Include the returned `uploadId` and base64 `data`. Split the original bytes at `chunkBytes` boundaries before encoding. Only the final part can be shorter. Resend identical parts safely after a connection failure.
3. Call `finish_file_upload` with `uploadId` to check and publish one revision, or `cancel_file_upload` to discard unfinished parts. If the completion response is lost, check `search_files` and `get_file_context` before starting another upload.
4. Use `get_file` with the same `id`, `version` and `format` on every read. Pass `nextOffset` as `offset` until it is null. For an exact copy, choose `base64`, concatenate all returned `data` strings before decoding and verify the SHA-256 digest. Text mode returns original UTF-8 for supported text files or extracted text for documents.

Incomplete uploads expire after one hour. A profile can stage up to four uploads totaling 32 MiB within its available quota. Opening the file list or starting another upload reclaims expired parts. Hosted storage uses the same private versioned objects as saved files. Incomplete uploads stay out of search results and backups.

## Dashboard API

These routes are relative to `/api/profiles/{profileId}` and use the signed-in workspace session. Writes require the workspace origin. JSON request fields correspond to the agent tools above.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/file-settings` | Read owner settings and `accountStorage` with `usedBytes`, `reservedBytes` and `limitBytes` (null on SQLite) |
| POST | `/file-uploads` | Start an upload |
| POST | `/file-uploads/{uploadId}` | Store one part with `index` and `data` |
| POST | `/file-uploads/{uploadId}/complete` | Verify and save the revision |
| DELETE | `/file-uploads/{uploadId}` | Discard an unfinished upload |
| GET | `/files/{id}/{version}?part=0` | Read the first part and preview. Follow `part` through `parts - 1` for the remaining bytes |
| POST | `/files/{id}/reindex` | Reindex the current `version`. For browser recognition, include `ocrPages` and `ocrTruncated` |
