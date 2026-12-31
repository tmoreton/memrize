# Memrize for Kiro Crew

[Install the app directory](app/) on the machine running **Kiro Crew 0.17.1**. It contributes `app:memrize/recall` as an external memory provider. Crew keeps its own memory and learning in **augment** mode. The provider adds relevant Memrize notes to startup context and `memory_recall`.

Use a dedicated Crew member with a private, named memory store and a dedicated read-only Memrize service connection. The global `default` store and Shared Crew are unsupported. **Owner consent allows the beginning of a chat message or recall query to leave the machine.** See [what crosses the boundary](#what-crosses-the-boundary) before enabling it.

## Guided setup

1. [Download the app](https://memrize.ai/download/memrize-kiro-crew.zip), unzip it and install the `memrize` folder in Crew’s Library. Review, trust and enable this app. Open **Memrize** in a signed-in owner dashboard.
2. Select the private member and store. If Crew does not expose the roster, enter the immutable member ID and the exact store name. Choose **Pair**. Open the approval link, match the displayed code, choose one profile and approve read-only access. Return to Crew and choose **Finish pairing** within 15 minutes.
3. Select **Augment** and grant remote access in Crew as in step 5 below. This is a separate decision from approving a profile. Check recall in a new chat outside a project. **Test memory** in Memrize gives you a five-minute query without adding a note.

For signed owner setup, app 0.3.0 reads the installed Crew home's local `config.json` when accessible. The picker shows only unused, uniquely owned version 2 stores that inherit the provider. It checks ownership again before finishing. It returns only member IDs and store names to the owner page. When the roster is unavailable, verify the two IDs yourself before pairing. After upgrading the app, renew Crew's version-specific remote access approval.

Pairing requires a signed owner session. An agent, app token or shared user cannot link a profile. The browser gets a link with a public challenge. The app keeps the proof in memory until completion, expiry or restart. Finish contacts `https://memrize.ai/api/crew-setup/status` with the request ID and proof. The app saves the resulting credential to the same private file as manual setup. If pairing is interrupted after approval, revoke the unused grant before starting again. The setup page does not send your member or store name to Memrize.

For a project, a custom installation or a host without a signed owner session, use [Connect Kiro Crew → Use a file instead](https://memrize.ai/connect#kiro-crew) and the manual steps below. Keep the file private. The generated command uses the selected profile ID and a file in Downloads.

## Install and bind

The backend uses the gateway's Python, `aiohttp` and installed `kiro_crew` package on macOS or Linux. Tested with Python 3.12. No separate server, npm installation or pip dependencies are needed for the app. Node is needed only for the repository's synthetic tests.

1. [Download the app ZIP](https://memrize.ai/download/memrize-kiro-crew.zip), extract it and install the resulting `memrize` directory from Crew’s Library. To install directly from Git instead, run the following on the gateway computer using its Crew home and account.

   ```sh
   kirocrew app install https://github.com/tmoreton/memrize.git --subdirectory integrations/kiro-crew/app
   APP_DIR="${KIROCREW_HOME:-$HOME/.kiro/crew}/apps/memrize"
   ```

   From a source checkout use `kirocrew app install "$PWD/integrations/kiro-crew/app"`. Review the code and grant execution trust to **Memrize alone**. Leave the app disabled during initial configuration. Set `APP_DIR` to its installed path before step 4, including when using the ZIP. Keep the source checkout free of data and credentials.

2. In Memrize, select **Agent connections → Connect an agent → Other setup options → Background service**. Choose one profile, **Look up memories** only, with auto-save, file access and capture off. Save the private connection file outside repositories and agent workspaces. Use a new connection for each binding. [Service connection details](../../docs/agents.md#connect-a-background-service)

3. In the same dialog, confirm the displayed profile name, then open **Profile ID for setup** and copy the UUID. Memrize gets this ID from your signed-in profile list. The download filename contains a different UUID for the connection. In Crew, identify the intended member's immutable `member_id` and `memory_store` in its configuration. Check that the store's `owner_member_id` matches and that it inherits the provider. Keep unrelated named stores on `provider_mode: builtin`.

4. As the OS owner, run the **installed** helper outside agent sessions. Replace the example values below. Supply a path to the download, never the credential on the command line.

   ```sh
   CONNECTION="$HOME/private/memrize-connection.json"
   chmod 600 "$CONNECTION"
   python3 -BI "$APP_DIR/bindings.py" add \
     --store atlas-store --member atlas \
     --profile-id 00000000-0000-4000-8000-000000000001 \
     --connection "$CONNECTION"
   python3 -BI "$APP_DIR/bindings.py" check
   ```

   This example admits **projectless** requests only. For a Crew session with a project, include `--crew-project "/exact/project/path"` on the add command. Matching is literal and case-sensitive. To further restrict both Memrize calls to a project note and its confirmed members, supply `--project-id` with its Memrize UUID. Without this option, searches span the bound profile. The project filter does not narrow the underlying Memrize grant.

   `add` and `check` work offline. The helper checks file ownership, private permissions, regular files, link counts, endpoint literals and unique bindings. It saves the service credential in plaintext in `data/private/bindings.json` (0600) inside a Crew-masked directory (0700). Protect the original download and backups as secrets. Neither belongs in chat, logs or version control. The adapter verifies the remote grant before sending the first query.

5. Enable the app in Crew's Library. In the owner's dashboard, select **Memrize** as an augment source and explicitly approve remote egress. The owner API for this choice is `PUT /api/memory/provider` with the following JSON in the owner's authenticated dashboard session.

   ```json
   {"mode":"augment","id":"app:memrize/recall","egress_consent":true}
   ```

   An app or worker must never manufacture this consent. Crew records it for the provider ID, version and installation. The backend checks the matching record on reads and refuses missing, duplicate, stale or unbound grants. Reconfirm after updates or reinstalling. Start a **new** chat for the change to apply.

## Verify and disconnect

- In the owner's dashboard, inspect `GET /api/memory/provider?probe=1`. Look for the expected ID, `augment`, `egress_consented: true`, `read_only: true` and healthy local configuration. The unsigned `GET /health` is liveness only.
- With the gateway running, use its Python interpreter to run `python -m kiro_crew.memory_provider.conformance --app memrize/recall`. The optional `--port` selects the gateway. The reserved conformance store always answers with zero items locally. Both probes leave Memrize untouched.
- For an intentional end-to-end check after consent, use two test profiles with different answers to the same question. Start a fresh persistent chat in each mapped member and matching project. Request `memory_recall` and check the result's provider, note ID and answer against that profile. An unmapped member should get no Memrize evidence. A failed source leaves Crew's built-in memory available.
- For a refusal, check the exact store, member, project, private file modes, grant scope and consent first. If the grant expired or was revoked, obtain a new read-only connection. To rotate locally, revoke the old grant and run `python3 -BI "$APP_DIR/bindings.py" remove --store atlas-store` before adding the new binding. The helper never silently overwrites a mapping.
- To stop access, revoke the service connection in Memrize and disable the app in Crew. Switching to `{"mode":"builtin"}` through the owner API affects new chats. Existing chats can retain their provider selection and previously delivered text. Remove private bindings before uninstalling if they should not be retained. Crew normally keeps app data on uninstall.

## What crosses the boundary

| Operation | Behavior |
| --- | --- |
| Crew transport | Crew supervises a process on `127.0.0.1:$PORT`. Every `POST /api/memory/v1/<op>` requires Crew's v2 signature over the timestamp, nonce, method, exact target and body. One replay cache lasts for the process lifetime. V1 alone is refused. |
| `connect`, `health` | API v1 capabilities and local readiness. Neither contacts Memrize. |
| `context` | `get_context` with `forPrompt: true`, up to three full notes. Whole notes that exceed the remaining character budget are skipped. |
| `search` | `search_memory` with `includeAccess: true`, up to 20 previews. Crew kind filtering applies to the returned candidates. |
| All writes and ingestion | Refused with `read_only`. No capture, transcript ingestion, consolidation, migration, file tools or arbitrary RPC dispatch. The separate pairing endpoint accepts signed owner requests only. |

Only persistent calls matching the exact **store + member + Crew project** binding may leave the process. Each store, member, profile and connection must be unique across the installation. A bad or ambiguous file blocks all lookups. Temporary, incognito, benchmark, default, missing-member and principal-bearing requests cannot use a binding. The conformance scope has no access to any profile.

During recall the only network destinations are `https://memrize.ai/oauth/token` for client credentials and `https://memrize.ai/mcp` for bearer-authenticated reads. Redirects, environment proxies and cookie storage are disabled. The adapter verifies the owner and connection encoded in the bearer, the returned connection and profile IDs, expiry, read scope and disabled auto-save. It rechecks the profile on each structured MCP result. Tokens are cached in memory per binding until shortly before expiry. A 429 pauses that binding for 30 seconds. An authorization failure drops the cached token. No automatic replay occurs.

Crew screens queries first. The provider skips common credential patterns, normalizes whitespace and sends up to 200 UTF-16 units of the query, the lookup options and any fixed Memrize project ID. This can include sensitive user text. Screening is best effort. It never forwards the Crew scope object, session history, member IDs, local project path or principal. The adapter keeps no result cache or query logs. Memrize can renew service grants, record read receipts and account for usage. Crew and its model receive the returned data.

Only active and pinned notes are eligible. Memrize facts and preferences retain their kinds. Notes and workflows become Crew notes. Nothing becomes a rule. Crew frames the results as untrusted data. Hosted result records lack timestamps, so Crew's time-filtered recall can exclude them. There is no `get`, enumeration, history, as-of search or write support. The provider limits upstream JSON to 256 KiB and allows 2.5 seconds for context or 4.5 seconds for search. Crew can impose shorter deadlines.

**Application boundary.** Crew's scope identifies a memory store and member. It does not authenticate an end user. The provider declares `principal_auth: false`. Applications must authorize each user and select an isolated worker and Crew identity before invoking Crew. Never share a bound worker across mutually untrusted users. Keep the installed code and Crew home protected from agent writes, for example with Crew's `agent.sandbox_readonly_paths` for this app tree. Credential masks alone cannot protect against code replacement or a malicious process running as the owner.

## Synthetic verification and benchmark

Use the [test instructions and recorded results](BENCHMARK.md). The tests exercise a temporary installation, Crew's signed client, conformance suite, prompt assembly, recall and the real Memrize HTTP handlers without using any live accounts or external services.
