# Dashboard and automatic capture audit

December 30, 2026 · Compared with revision `20a9bfa`

**Can someone use Memrize without visiting the dashboard?** Yes, with a supported native agent and approved automatic capture. Paste the [setup prompt](https://memrize.ai/connect) into Codex or Claude Code. Open the agent’s link, sign in if needed, match the code and approve the profile, permissions and chat scope. The agent verifies a lookup and starts the helper. The browser can close after approval.

## What was creating work

| Finding | Change |
| --- | --- |
| Copying the prompt required a session on the setup route. Approval also opened the dashboard and loaded its graph. | The public prompt works before sign-in. Approval loads the profile picker and shows the verification result on its own page. |
| Setup prompted for a test write after the installer had already verified access. | Setup ends after a verified lookup. An optional test remains under **Agent connections → Manage**. |
| The dashboard counted possible links on entry and prompted for more after a save. | The default List view shows saved memories. **Tools → Settings → Memory health** runs the scan on request. |
| A full list of 40 unsaved suggestions could halt subsequent batches. A dense message could replay indefinitely. | New proposals can displace older unsaved proposals. A batch can defer actual memory writes to the next pass. Suggestions alone cannot force a replay. |
| A possible link could hold back a clear fact. | The Organizer can save the quoted fact and leave the inferred link optional. A unique, explicitly named project can still link automatically. |
| Older captures could be hard to distinguish from manually entered notes. | **Filters → Saved automatically, unedited** isolates untouched captures. Each list row has Edit and Forget controls. **Undo** and **Trash** support recovery. |

## What gets saved

With model extraction approved, the Organizer uses a short AI-generated title to summarize each selected fact. It checks the original sentence against the user’s message and keeps that wording in the note. For example, a note titled **Database · SQLite** can contain “We use SQLite for Orchard.” **Activity** shows recent saves first. Selecting a note opens its details. Archiving it removes it from ordinary agent recall.

An uncertain statement, a possible duplicate or a proposed correction can remain under **Optional suggestions**. A new, clear statement with the same wording can resolve an earlier uncertain proposal. Conflicting claims cannot silently replace a saved fact. The retention period for unsaved evidence defaults to seven days. The 40-item limit on unsaved suggestions is separate from the 40 suggestions about existing notes. Rotation leaves saved notes and original conversations alone.

## Browser checks

The comparison used fresh Chromium sessions against two local SQLite servers with the same 60 synthetic notes. Counts include requests to `/api/` through initial load and exclude static assets, later clicks and verification polling. Production latency was outside the scope of this test.

| Visit | Before | After | What loaded after the change |
| --- | ---: | ---: | --- |
| Signed-out setup prompt | 2 | 0 | Public prompt |
| Signed-in Codex approval | 8 | 3 | Configuration, session, profiles |
| Returning user’s dashboard | 8 | 5 | Configuration, session, profiles, agent access, memories |

Separate checks at 1360, 390 and 320 pixels covered setup, chat selection, optional suggestions, health, List and Graph filters, editing, deletion and undo. Local tests used synthetic model responses and exercised SQLite and the local DynamoDB emulator.

## Hosted verification

On the first release, Amazon Nova Lite tried to link two statements in a new profile without existing notes. Memrize rejected the link and the retry produced suggestions only. The [follow-up release](https://github.com/tmoreton/memrize/actions/runs/52854135061) asks for links only when an existing target is available and makes the decision to save or withhold each statement explicit.

In a temporary hosted profile, the same three synthetic statements produced three verbatim saves with AI-generated titles and zero pending messages after closing the approval page. Replaying the batch added no copies. A conflicting preference and a question added no new notes. Deletion withdrew agent access and Undo restored it. This was a small functional check. Real account histories and backlogs were outside the audit.

The [Kiro Crew comparison](kiro-crew-memory.md) covers origin checks for background messages and repeated decisions in project briefings.

## December 31 follow-up

A browser check at 390 and 1360 pixels exposed four problems. The regression suite in `npm run test:browser` covers them with synthetic profiles.

- Each approval keeps a separate draft per destination. Switching profiles preserves read-only choices and keeps file access scoped to the selected profile.
- The status under the profile name opens settings. It accounts for profile processing as well as the connection’s permission. Pausing a device leaves queued messages eligible for processing.
- A corrected memory offers the same **Undo update** and **Forget both** controls from the list, linked memories and graph.
- Search displays memory matches while files and conversations are still loading. Changing the query cancels older requests.

## Everyday use

Search and recent memories lead the dashboard. Use the view menu to open Graph or Files. **Tools** groups projects, organization, imports and exports. **Filters → Status → Archived** lets you recover memories that were removed from ordinary recall.

The [agent commands](agents.md#manage-memories-in-chat) cover checking sync, summarizing recent notes, correcting a memory, archiving and restoring. The [automatic cleanup rules](history-sync.md#automatic-cleanup) preserve the originals and skip edited, linked and pinned notes.

## Where automation ends

- New native approvals offer profile-wide file and conversation access separately. By default the agent can manage memories only. Both sources and older chats are selected initially. Narrow the sources or choose **Choose permissions** before approval. [Agent permissions](agents.md)
- Capture needs the helper running on the agent’s computer. On supported systems it can resume at sign-in. Ask the agent to check its last sync or resume a stopped helper. Native grants last up to 30 days. **Agent connections → Manage → Automatic memory** shows status and lets the owner pause or change scope. [Automatic capture](history-sync.md#automatic-capture)
- A pending tool result confirms delivery only. Model failures leave a batch queued until retry or expiry. Other MCP clients can submit only the statements available to them. Tab sharing ends on close or reload.
- Profile-wide AI analysis and automatic promotion of corroborated facts remain separate choices under **Tools → Settings → Automatic memory → Advanced**. Manual history imports still offer a preview before saving.
