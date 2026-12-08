# Where Memrize stores data

## Local workspace

Each profile has a private Strands Stash mount. Saving or editing a memory invokes the upstream `stash note save` command. Each revision has a distinct topic. Memrize reads the resulting Markdown back before committing its reference. SQLite handles the account, connection permissions, titles and version checks. It also links the latest revision and up to ten earlier revisions. Previously saved history can contain inline snapshots from older releases.

The server starts Stash on demand. It requires a Unix socket on the local machine. Set `MEMRIZE_STASH_BIN` to an absolute Stash binary path to override the bundled version. Keep the SQLite file and its adjacent `.stash` and `.skills` directories together. Before upgrading an existing workspace, stop the server and back up these files. Interrupted upgrades resume on the next start. Use the dashboard’s JSON export to transfer memories between installations.

## Hosted workspace

The default stack creates an AgentCore Memory resource. The service writes curated long-term records directly. Accounts, connections, memory IDs, edit history and a temporary copy of each unpublished revision stay in DynamoDB. A memory write and its permission checks commit in one DynamoDB transaction. A stream worker publishes the body to the owner’s profile namespace and clears the temporary copy only after AgentCore accepts it. Retried events reuse a publication token. Edits keep the dashboard memory ID stable and retire the prior AgentCore record. Deletes and auto-save undo retire the cloud record as well.

A saved memory is available immediately through Memrize. Search combines unpublished notes with AgentCore semantic results. The index determines which revisions are current. A user’s machines only need their Memrize connections. A Stash mount can call these tools locally or on a dedicated AWS agent. The public API runs on Lambda and requires no always-on Stash instance.

An older record moves to AgentCore when opened, exported, or included in a page of results. To migrate an entire profile, export it through the new release. An export lists all its records. Keep exports and a recoverable database backup before cutover. Rolling back to a release that only reads DynamoDB requires restoring the pre-migration backup or importing a fresh export into a separate workspace. Turning off the worker while pointers exist is not a rollback.

The worker retries failed stream batches. Exhausted batches are saved to the private workspace bucket under `aws/lambda/` for 30 days. Inspect the worker’s CloudWatch errors and Lambda iterator age after deployment. For a failed batch, fix the underlying error and pass `JSON.parse(destination.payload)` to the worker. This recovers the original event containing `Records`. Publication and cleanup handle duplicate events. Unpublished bodies remain readable in the meantime. The retained AgentCore resource and workspace bucket contain user data and require separate handling on stack retirement.

### Native Stash on a trusted AWS agent

For user devices, use the profile connection in the [agent guide](agents.md). A deployment operator can also mount the cloud records as browsable files on an IAM-equipped AWS agent using Stash’s native AgentCore source. The following creates a read-only Stash configuration for one profile. Use the stack’s `MemoryResourceArn` output, the owner’s Cognito subject, and their Memrize profile ID.

```sh
node scripts/stash-cloud-config.mjs "$MEMORY_ARN" "$OWNER_ID" "$PROFILE_ID" ./mounted-memories > stash.toml
stash create memrize --config stash.toml
stash search memrize "How do we install dependencies?" --path /agentcore-memory/memrize
```

The host needs AWS permissions to list, get, and retrieve memory records. The mount’s namespace setting controls what Stash displays. IAM controls what the host can access. Keep service-wide credentials on trusted infrastructure. Use the Memrize connection for user grants, edits, and automatic saves. [Stash AgentCore source](https://strandsagents.com/docs/user-guide/stash/sources/agentcore-memory/)

## Skills

Open a profile and choose **Skills**. Publish a folder containing `SKILL.md`. Its folder name must be lowercase letters or numbers, optionally separated by hyphens. Each content change produces a new version. Local installations store the files in a directory. Hosted installations store versioned bundles in a private S3 bucket. Choose a saved version to download its JSON bundle. Agents with read access can use `list_skills` and `get_skill`.

From the Memrize source directory install the downloaded version on the target machine.

```sh
npm run skill:install -- ~/Downloads/example-skill-VERSION.json codex
npm run skill:install -- ~/Downloads/example-skill-VERSION.json claude
npm run skill:install -- ~/Downloads/example-skill-VERSION.json strands ./skills
```

The installer creates a new skill directory and preserves file contents, including binary assets. Move a previous installation aside before installing an update. Use the selected directory when configuring the Strands AgentSkills plugin. If an agent invokes a script directly, set its executable permission after review.

## Monthly costs

Local mode makes no AWS requests. Hosted estimates below use AWS’s published US example rates for self-managed long-term records, USD 0.25 per 1,000 records held for a month and USD 0.50 per 1,000 retrieval calls. Direct writes do not post conversation events or run an extraction model. Stash running on user devices adds no hosted compute charge.

| Average current records | Monthly retrieval calls | Estimated AgentCore Memory |
|---:|---:|---:|
| 4 | 1,000 | $0.50 |
| 1,000 | 10,000 | $5.25 |
| 10,000 | 100,000 | $52.50 |

These are incremental memory-service estimates. The total bill also includes the publication Lambda, DynamoDB staging and index operations, S3 skill storage and requests, and the existing authentication, API, encryption, logging and delivery services. A dashboard action or agent turn can issue multiple requests. Use billed retrieval counts for forecasting. AWS publishes a separate rate of $0.75 per 1,000 record-months for built-in extraction and separate short-term event usage rates.

For an existing deployment, compare the old table’s consumed read and write capacity units with on-demand DynamoDB rates. Those units include account and workspace activity. Measure AgentCore retrievals separately when estimating the cost of semantic search.

[Amazon Bedrock AgentCore pricing](https://aws.amazon.com/bedrock/agentcore/pricing/) · [DynamoDB pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/) · [S3 pricing](https://aws.amazon.com/s3/pricing/) · [Stash local notes](https://strandsagents.com/docs/user-guide/stash/integrations/local-store/)
