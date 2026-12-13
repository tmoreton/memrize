# Sync files from GitHub and Google Drive

Open a profile and choose **Import / export → Sync sources**. Select a provider and a single file. The first sync creates a file in **Files**. If the content changes, the next sync appends a revision and updates the search index. The existing retention period and 16 MiB per-file limit apply. Follow [file access and search](files.md) to link the saved revision to a conversation or memory.

- For **GitHub**, enter a path such as `owner/repository/docs/plan.md`. A blank branch uses the repository default. A tag, commit or branch is tracked separately. Public downloads work without a token. For a private repository, grant a fine-grained token read-only Contents access to that repository. [GitHub repository contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content)
- For **Google Drive**, enter the file ID from the sharing link and a short-lived Google OAuth access token authorized to download that file. Prefer a token scoped to the selected file where available. The connector downloads binary files and exports Docs as text, Sheets as XLSX and Slides as PDF. Google also applies its own export limits. [Drive permissions](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) and [Drive downloads and exports](https://developers.google.com/workspace/drive/api/guides/manage-downloads)

**Once** checks immediately. **Every 15 minutes** repeats while the dialog remains open. A sleeping computer or background tab can delay a check. Closing the dialog, stopping sync, or encountering an error clears the token and stops the timer. Reopen the dialog and pick a saved source to check it again.

The workspace server uses the supplied token only for the provider's API. It stores the source identifier, revision and checksum. It does not store provider tokens or refresh them. Only use tokens with a workspace server you trust. Agents with file access can read synced content. Revoke access in **Agent connections** when necessary.

Sync is one-way. An upstream deletion leaves existing copies intact. A manual file revision blocks automatic replacement. To preserve local work, download it or save it separately before removing a synced file and starting a new copy. A profile backup includes file versions and omits sync bindings. Reconnect sources explicitly on a restored profile.
