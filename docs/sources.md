# Sync files from GitHub and Google Drive

Open a profile and choose **Tools → Settings → Sync sources**. Select a provider and a single file. The first sync creates a file in **Files**. If the content changes, the next sync appends a revision and updates the search index. The existing retention period and 16 MiB per-file limit apply. Follow [file access and search](files.md) to link the saved revision to a conversation or memory.

- For **GitHub**, enter a path such as `owner/repository/docs/plan.md`. A blank branch uses the repository default. A tag, commit or branch is tracked separately. Public downloads work without a token. For a private repository, grant a fine-grained token read-only Contents access to that repository. [GitHub repository contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content)
- For **Google Drive**, enter the file ID from the sharing link and a short-lived Google OAuth access token authorized to download that file. Prefer a token scoped to the selected file where available. The connector downloads binary files and exports Docs as text, Sheets as XLSX and Slides as PDF. Google also applies its own export limits. [Drive permissions](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) and [Drive downloads and exports](https://developers.google.com/workspace/drive/api/guides/manage-downloads)

**Once** checks immediately. **Every 15 minutes** repeats while the dialog remains open. A sleeping computer or background tab can delay a check. Closing the dialog, stopping sync, or encountering an error clears the token and stops the timer. Reopen the dialog and pick a saved source to check it again.

Each check asks the provider to verify access. GitHub can return a [conditional response](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests-if-appropriate) with no file bytes. When GitHub includes a small file in its metadata, the workspace uses those bytes directly. Drive checks the [file version and available checksum](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) before downloading or exporting. Existing sources may need one download to establish these checks. An unchanged file keeps its revision and search index. Renaming a Drive file or changing its format can create a new revision.

The workspace server uses the supplied token only for the provider's API. It stores the source identifier, revision, checksum and provider metadata used to detect changes. It does not store provider tokens or refresh them. Only use tokens with a workspace server you trust. Agents with file access can read synced content. Revoke access in **Agent connections** when necessary.

Sync is one-way. An upstream deletion leaves existing copies intact. A manual file revision blocks automatic replacement. To preserve local work, download it or save it separately before removing a synced file and starting a new copy. A profile backup includes file versions and omits sync bindings. Reconnect sources explicitly on a restored profile.

## Keep checking after the browser closes

1. Sync the file once in the dashboard. Expand **Keep syncing after closing this dialog**, select the linked file and copy the command. The helper can update only an existing link. It cannot create a new file or change the repository, branch or provider.
2. In **Agent connections**, create a dedicated **Look up, save and edit memories** connection. Download a bearer connection or use **Background service · automatic renewal** for a hosted installation. Enable the connection under **Files → Access & retention**. This grants access across the profile, so choose a separate profile if needed.
3. Keep the connection JSON and provider token in separate private files outside your projects. On macOS and Linux, use files owned by your account with mode 600. The token file contains just the provider token. Omit `--token-file` and its path for public GitHub files.
4. From the [Memrize source folder](https://memrize.ai/download/memeriz.zip), run the copied command using Node.js 22.13 or newer. Substitute your saved Memrize file ID and private file paths.

```sh
node scripts/source-sync.mjs \
  --connection "$HOME/.memrize/connection.json" \
  --file SAVED_FILE_ID \
  --token-file "$HOME/.memrize/provider-token" \
  --watch --interval 900
```

Omit `--watch` for a single check or to run from a scheduler. The watcher checks immediately, then waits 900 seconds by default between checks. It rereads the provider token file each time. Replace an expiring provider token in that file. Automatic renewal covers only the Memrize connection. Network failures retry after the interval. A permission denial, missing file or revision conflict stops the watcher. Press **Ctrl+C** to stop it yourself, or revoke its connection to prevent further writes.
