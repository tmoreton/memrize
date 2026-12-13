# Teams and activity

Open **Teams** from the sidebar to work with other accounts on the same installation. Each team starts empty. Joining leaves your profiles, connected agents, conversations, files and skills private. Your agents keep their existing profile permissions and cannot open a team. Use **Refresh** to see changes from another browser.

## Invite a colleague

1. Choose **Create team**. Enter a team name and the display name you want other members to see.
2. Open **Members** → **Invite member**. Enter your colleague’s account email and choose their role. Viewer is the default.
3. Copy the code and send it privately. Memrize displays it once and stores its hash. Creating another invitation for the same address invalidates the first code.
4. Your colleague signs in with the invited account and selects **Teams** → **Join with code**. The code is single-use and expires after 48 hours. On a local installation, an administrator can create accounts separately with **Invite a user**.

The owner can see members’ account emails and pending invitations. Other members see display names and roles. Choose a display name suitable for sharing. It remains in activity and on content you contributed after you leave.

| Role | Permissions |
| --- | --- |
| Viewer | Read shared notes, decisions and team activity, download shared copies, view members and leave |
| Editor | All viewer permissions plus adding, editing and deleting shared content |
| Owner | All content permissions plus issuing and canceling invitations, changing access, removing members and deleting the team |

Use **Members** to manage access. Removing a member blocks subsequent requests, including downloads. It cannot recall data already viewed or saved. The owner must delete the team to close it. Deletion also removes its membership records, invitations, shared files, notes and team activity.

## Share selected content

- **Notes** → **New note** creates a shared note or decision. **Copy memory** lets you search the current profile, review the text and remove private details before submitting. Only the selected title, type and text enter the team. If another member edits a shared note while you have it open, refresh and review the current version before editing again.
- **Files** → **Share a file** copies the selected revision and filename into the team. All members can download it. Check the contents and embedded metadata before sharing. Only open files from trusted people.
- Both actions make independent copies. Updates, deletion and retention rules in a personal profile leave shared copies intact. To remove shared content, delete it within the team. Personal profile exports and backups exclude teams.

## Activity and storage

**Activity** shows the latest 100 team changes, including membership, invitations, notes and files. Every shared change and its event commit together. **Private activity** shows up to 100 recent actions on the selected profile, including manual memory edits and agent writes. Only the profile owner sees these events. Recording private activity is best effort and excludes content, invitation codes and tokens. It is a convenience history with limited coverage and retention.

Each account can join up to 20 teams. Each team supports 24 members, 24 pending invitations, 200 notes within a combined 160 KiB including metadata, and 12 individual file copies of up to 192 KiB each. Shared copies have their own storage limit. Large personal files remain in the profile library.

Local installations store team records in the workspace SQLite database. Hosted installations use the existing DynamoDB workspace table. Each shared workspace has a dedicated partition separate from account profiles. An authenticated dashboard session and a current membership check are required for access. Writes compare the team generation and update affected account indexes and file copies in one transaction. Concurrent requests that lose a race must refresh.

Run `node --test test/teams.test.js` for local checks. To run the same membership and isolation checks against a disposable DynamoDB emulator, set `MEMRIZE_FILES_EMULATOR` to the loopback URL of a local Moto server, such as `http://127.0.0.1:5000`.
