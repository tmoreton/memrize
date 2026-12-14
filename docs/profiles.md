# Profiles and Trash

Each profile has separate memories, files, conversations and agent permissions. In the sidebar, choose **Manage profiles** to see active and archived profiles for your account.

- **Rename** changes the display name. Existing links and connections keep the same profile ID. Update any setup instructions that refer to the old name.
- **Archive** hides the profile from the sidebar, search and agent tools. Its data still counts toward your storage. Keep at least one profile active.
- **Restore** brings an archived profile back. Connections that are still valid regain access. You can revoke an agent in **Agent connections** before restoring. Restart any local sync helpers that stopped when access paused.
- **Delete profile** appears on archived profiles. Back up the profile before archiving it if you may need the data. To confirm permanent deletion, type the exact profile name. Keep the tab open until deletion completes. If a large hosted deletion stops, choose **Finish deletion** in the same menu. Once deletion begins the profile cannot be restored.

Profile deletion removes the profile's notes and revisions, Trash, files, pending uploads, messages, agent access and private activity. A new profile with the same name has a fresh ID. Local skill bundles are deleted. On hosted installations previously published skills remain in private, versioned storage and become inaccessible through the workspace. Consumed approval identifiers are retained to prevent reuse. Deletion does not remove separate team copies, downloaded backups, encrypted download progress on other devices, or records kept by an installation's backup policy.

## Recover a memory

Open a memory, select **Details and actions → Delete**, then **Move to Trash**. If the note or its links changed since you opened it, reopen the memory and review the new version before deleting. The memory leaves ordinary search, agent access, the graph and profile backups immediately.

Choose **Undo** in the notice or open **Trash** from the sidebar in the same profile. **Restore** brings back that memory and its available history. It reconnects unchanged neighbors and leaves edits to other memories intact. If a conflicting or superseded memory cannot recover all its links it returns as archived for review. A new note with the same ID blocks a restore, so it cannot be overwritten.

**Trash** keeps memories for 30 days by default. Set the period to 7, 30 or 90 days for future deletions. Each entry shows its own expiry. **Delete forever** removes a selected entry immediately. Expired items cannot be restored. Storage cleanup runs when you visit the dashboard or open Trash, in bounded batches on the hosted service. Inactive profiles may retain inaccessible data until the next visit. Deleting an entire profile bypasses Trash, as does undoing an automatic save.

For longer-term recovery use a [profile backup](backup.md). See [Memory health](health.md) to check for changed decisions and recent agent use.
