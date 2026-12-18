# Memory health

Open a profile and choose **Review → Memory health** from Graph or List. The dashboard scans that profile on demand. It counts all memories and shows how many are current. Archived and superseded memories stay out of the current count and suggestions.

## Review decisions

Only categories with matching notes appear. Choose one to inspect its notes, or use **Review → Review links** to open all suggestions.

- **Duplicate text** finds identical bodies after folding case and whitespace, even if titles differ. Check the titles and context before deciding whether to replace one.
- **Possible conflicts** highlights different values for recognized preferences and facts, or different details under a matching title. **Flagged conflicts** lists individual memories already marked as conflicting.
- **Past dates** checks active facts, workflows and preferences for an explicit date such as “valid until 2024-12-31”. A date passes at the end of that day in UTC.
- **Related memories** looks for matching titles or shared terms. A topic can be similar even when two notes have different purposes.

Open a memory to read it in full. **Replace older memory** makes the first entry supersede the second, keeping the earlier decision for historical searches. **Flag conflict** marks both sides for review. **Dismiss** hides a suggestion in this browser. **Show dismissed suggestions** resets dismissals for the profile. Approvals recheck the saved versions. Scanning alone never edits a memory.

The quick count checks one page. Opening either review dialog checks every page in batches of up to 50 memories, including matches across pages. Close the dialog to stop requesting pages. The browser compares the summaries and fingerprints of full bodies without making model calls. To keep large imports responsive, it compares a limited set of peers for each subject, body, title and keyword. Common keywords lose priority. It shows up to 500 suggestions per category, 16 at a time. This can miss pairs in large clusters. Resolve or dismiss some and refresh to surface more. If notes changed while scanning, refresh before relying on the counts.

## See what agents read

**Agent activity** shows up to 100 recent recorded requests for this profile. An open means the connection fetched the full memory. A result means a memory preview appeared in a list, including through note search, project context and workspace search. A preview alone cannot show whether an agent used the information in its answer. Open a result list to see the matched notes. Previews use current text, and removed memories show as unavailable.

Choose **Opened or returned** to see the current notes with recorded activity and their counts. **No recorded opens** includes notes seen only in previews. **No opens or results** narrows the list to current notes absent from that history. These counts cover only retained events since recording began. Earlier activity, untracked tools and failed log writes can leave gaps.

For a live check, open a note and choose **More actions (…) → Test recall**. The dashboard checks for a new open of that note by a connection active at the start of the test. Opening another note immediately afterward still leaves a receipt for the first one within the retained history. **Test memory** on an agent connection also accepts a search that returned the sample. If the connection is revoked, it can no longer verify a test.

Only the signed-in owner can inspect the history. Each event records a sequence, time, connection identifier and note identifiers. It excludes queries, note text, credentials and file contents. It stays outside profile backups, team activity and agent tool responses. For recent manual edits and agent writes, see [private activity](team.md).
