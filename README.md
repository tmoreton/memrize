# memrize.ai

memrize.ai is an open-source memory workspace for project decisions, preferences and notes. A decision saved in Claude Code can be recalled in Codex when both are connected to the same profile.

**[Copy the cloud setup prompt](https://memrize.ai/)** · **[Create a free cloud workspace](https://memrize.ai/signup)** · **[Run locally](#run-locally)**

Follow the [Claude Code and Codex walkthrough](https://memrize.ai/guides/share-memory-claude-code-codex#verified-handoff) to see a verified handoff, or try [one project brief in ChatGPT and your coding agents](https://memrize.ai/guides/share-project-brief-chatgpt-claude-code-codex). The [guides](https://memrize.ai/guides) also cover client profiles, local setup, and when to use repository instructions or shared memory.

## Bring your history

Choose **Import / export → AI history** in a destination profile. Review notes from Claude, ChatGPT, Claude Code, Codex or Markdown on your own device. Select conversations, attachments and graph links to keep. See the [history guide](docs/history.md) and [optional continuous sync helper](docs/history-sync.md).

The review dashboard shows withheld messages, possible duplicates, conflicts and suggested links. For [optional on-device AI review](docs/history-sync.md#local-review-with-optional-ollama), the helper can use a locally installed Ollama model to classify user excerpts. You choose which suggestions to save.

## Files and conversations

Open **Files** in any profile to upload a document, view its revisions, or save a conversation. Link messages to the exact files they used or produced, and connect them to decisions in the graph. File access starts off for every agent. See [capture and cross-agent handoffs](docs/capture.md) and [storage and search limits](docs/storage.md#file-library).

## Search, review and share

- Choose **Search all** or press **Ctrl/⌘ + K** in a profile to search memories, current file revisions and saved messages. Select a result to open its source. Agents with file access can use `search_workspace`.
- **Review links** checks the 128 most recently updated memories for related details, differing facts and explicit past deadlines. Confirm each proposed link, conflict, replacement or archive. Dismissals stay on this device.
- See [Files and OCR](docs/files.md) for 16 MiB uploads and [Sync sources](docs/sources.md) to pull selected GitHub and Google Drive files into a profile.
- Open **Import / export → Backup / restore** to [back up a whole profile](docs/backup.md) and restore it into a new one. Store the unencrypted archive privately.
- Use [Teams](docs/team.md) to share selected notes and small file copies with other accounts and review recent activity.

## Run with Docker

Use Docker Desktop in Linux container mode on Windows or macOS, or Docker Engine with Compose on Linux. The image supports x86-64 and ARM64. Open a terminal in the extracted source folder or repository and replace the example email.

```sh
docker compose up -d --build
docker compose exec workspace node src/invite.js you@example.com
```

Open the invitation printed in the terminal. After setup, visit http://127.0.0.1:4317 on this computer. The port is published on loopback only. The named volume `workspace-data` keeps the database, Stash notes, files and skills across restarts. Use `docker compose stop` to pause or `docker compose start` to resume. Keep the project name and volume when upgrading. Removing the volume deletes the stored workspace. Back up profiles before changing installations.

## Run locally

Install Node.js 22.13 or later with npm on Apple silicon macOS or x64/ARM64 Linux with glibc. The npm install includes the upstream Strands Stash binary for these platforms. To have a coding agent set up a private workspace on this computer, paste this into a chat with local terminal access.

> Run the open-source memrize.ai workspace locally on this computer using https://github.com/tmoreton/memrize#run-locally. Check the prerequisites, ask which email address I want for my local account, install the project, start the server and show me how to open the one-time invitation from my terminal. I’ll choose my password in the browser.

For manual setup, clone the repository with Git and open its folder.

```sh
git clone https://github.com/tmoreton/memrize.git
cd memrize
```

Alternatively, [download the source ZIP](https://memrize.ai/download/memeriz.zip), unzip it, and open the extracted `memeriz` folder in Terminal. From either source folder, install dependencies, create the first invitation with your email address, and start the server.

```sh
npm ci
npm run invite -- you@example.com
npm start
```

Open the one-time URL printed in your terminal and choose a local password. The first invitation is printed locally. Keep the `npm start` process running while you use the workspace. Later, restart it from the same folder and sign in at [127.0.0.1:4317](http://127.0.0.1:4317).

To try a first note, choose a profile, select **New memory**, and save a short project decision. If the first screen offers agent setup, **Skip for now** opens the notes list. To connect a local coding agent, open **Agent connections → New connection**, choose an agent and profile, and follow its setup instructions on the same computer. For a text-only chat, open a saved note and choose **Copy for chat**.

The local server listens on the loopback interface. SQLite keeps accounts, profile membership, edit versions and the index linking each memory to its note. To back up the workspace, stop the server with Ctrl+C and copy `.data/memory.sqlite` together with its sibling `memory.sqlite.stash/` and `memory.sqlite.skills/` directories when present. On upgrade the server verifies each legacy note in Stash before clearing that row’s old body. To change the port or database location, set the same `PORT` or `MEMORY_DB` for both the invite and start commands.

## Connect an agent

You can start in Codex or Claude Code on the computer where your decision lives. Paste this into the source chat.

> Help me hand off a memory to my other coding agent. Follow https://memrize.ai/guides/share-memory-claude-code-codex#start-in-your-agent. If setup is needed, use --begin, show me the approval link, and finish after I approve. Use the session-only option if needed. Ask which note I want to share and give me its handoff prompt.

Verify your email and approve the connection in your browser. Paste the resulting prompt into the receiving agent, even on another computer. Approve read access to the same account and profile there. The receiver can then open the exact note by ID. [Agent setup commands and a worked handoff](docs/agents.md#start-a-handoff-from-codex-or-claude-code)

For project hooks or other clients, sign in and choose **Agent connections → New connection**.

| Agent | How to connect |
| --- | --- |
| Codex or Claude Code | Start a handoff from chat, or choose **Coding project** for automatic recall in a particular Git checkout. |
| ChatGPT desktop with site tools | Open the setup prompt in the built-in browser, choose a profile, and select **Share in this tab**. |
| Other agents with a network-enabled macOS or Linux shell | The cloud prompt can start a one-hour MCP session inside the current chat. Approve the profile and permissions in your browser. |
| Strands Stash or another remote MCP client | Choose **Other MCP client / Stash** and configure its Streamable HTTP endpoint and bearer token. |
| Background service with a secure credential store | Choose **Background service · automatic renewal** for [one-hour access tokens](docs/agents.md#connect-a-background-service) scoped to one profile. |
| Text-only chat | Open a memory, choose **Copy for chat**, and paste that note into the conversation. |

Choose **Test memory** on a connection and paste the question into a fresh agent chat to verify recall. Project hooks can capture standalone facts and preferences. [Agent setup and permissions](docs/agents.md)

## Your memories

Profiles open in **Graph**. Points represent saved memories, skills, files and conversations. Color identifies its type. Pins, confirmed connections and recent edits increase the size of a memory. Archived and superseded memories appear as hollow points. Lines show confirmed links between visible memories, and a dashed line marks a contradiction.

Select a point to read or edit a note, review its history or choose **Related memories → + Link**. Hover or focus a point to highlight its neighbors. Drag a point to move it, drag the background to pan, or use the zoom and fit controls. Moving points changes only the display. Suggested links and possible conflicts need confirmation. Each memory can have up to 24 links within its profile.

Use **List** for the searchable timeline or **JSON** to inspect, copy or download all memories and confirmed links in the current profile. Search and filters apply to Graph and List. JSON always shows the whole profile. Graph and List remember your choice in the current browser tab.

Pin a note to favor it among relevant results. Archive it to remove it from recall and use the status filter to find it again. If two instructions disagree, link them with **Contradicts**. When one replaces the other, choose **Supersedes** on the new note and select the old one. Search for “previous package manager” to include earlier decisions. Removing the replacement link brings the old decision back into ordinary recall.

Export a profile as Markdown to read it elsewhere, or as JSON to transfer notes, confirmed links and statuses into another workspace. Connections have their own permissions and can be revoked from the dashboard.

Choose **Import → Stash notes** to bring notes from a native mount into the selected profile. Under **New memory → Type → Skill**, write instructions or upload a standard skill folder. Open a skill in the profile list to browse its versions and files or copy an install command. [Memory and skill storage](docs/storage.md)

## Development

Run `npm ci` and `npm test` from the repository root. The project-hook tests use Git and Python 3 on macOS or Linux. The tests create disposable workspaces and run locally without AWS credentials.

- `public/` contains the browser UI and downloadable agent setup scripts.
- `src/` contains the HTTP and MCP servers, authentication, the Stash note adapter, and the hosted DynamoDB vector store.
- `infra/` and `scripts/` contain AWS templates, packaging, and deployment tools.

To contribute, open an issue or a pull request with a description of the change and how you tested it. Use example data in reports and test fixtures.

### Public pages and analytics

The page catalog in `src/public-metadata.js` supplies public routes, titles, descriptions, breadcrumbs and sitemap entries. The public homepage includes Google Search Console verification for `https://memrize.ai/`. The sitemap is at [memrize.ai/sitemap.xml](https://memrize.ai/sitemap.xml).

Analytics is off by default. On the official memrize.ai deployment, set `MEMRIZE_GA4_ID` to the GA4 web stream’s public measurement ID when running `scripts/deploy.sh`. This sets the CloudFormation parameter `AnalyticsMeasurementId`. Omit the variable to keep the existing setting or pass an empty value to disable tracking. A local workspace, a self-hosted domain or a private installation never receives the tag.

Visitors can allow or decline Google Analytics cookies and change their choice through **Analytics settings** in the footer. The public pages honor Global Privacy Control and Do Not Track. After opt-in, GA4 receives page views, a referring origin when available, and optional campaign labels from `utm_source`, `utm_medium` and `utm_campaign`. Use short campaign names with letters, numbers, underscores or hyphens. Keep personal information out of campaign labels.

Use the GA4 Realtime report to check `signup_click`, `setup_prompt_copy`, `chatgpt_setup_click`, `source_download_click` and `github_click`. A signup click measures interest. Account creation and workspace activity stay outside analytics. Turn off enhanced measurement on this stream to keep automatic form, search, download and outbound-link events out of the reports.

## License

[Apache License 2.0](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.txt)

## Deploy to your AWS account

From the extracted source or repository, run this command with AWS CLI credentials that can provision CloudFormation, Lambda, API Gateway, Cognito, IAM, Bedrock embeddings, DynamoDB, S3, KMS, and CloudWatch Logs.

```sh
AWS_PROFILE=default AWS_REGION=us-east-2 sh scripts/deploy.sh
```

For a stack already running the AgentCore publisher, [migrate its existing memories](docs/storage.md#upgrading-an-agentcore-installation) before deploying this release.

The script installs the locked dependencies, runs the tests, packages the application, and creates or updates the **Memeriz** CloudFormation stack. It prints the AWS-generated HTTPS address after checking the landing page, download, account screens, and private API gates. A domain purchase and DNS setup are optional. Set `MEMERIZ_STACK` for a separate installation. AWS usage is billed to the deploying account. Run this script on macOS, Linux, or AWS CloudShell with Node.js 22.13+, npm, AWS CLI v2, and zip. In CloudShell, omit `AWS_PROFILE` to use the signed-in console identity.

On the hosted service, enter your email and paste the emailed code into the sign-in tab. This keeps ChatGPT desktop in its built-in browser. You can also open **Sign in to memrize.ai** in the email. Clicking the link signs you in and opens your workspace automatically, including on a different browser or device. The same flow creates a new account or opens an existing one. Links last 15 minutes and work once. On the same browser, your session renews automatically for up to 30 days from sign-in. Signing out ends that browser’s session. DynamoDB holds memory text, grants, edit history, and a vector index scoped to each owner and profile. See the [backend and cost guide](docs/storage.md) and [per-account usage report](docs/usage.md).

To enable email links on your own deployment, set `MEMRIZE_EMAIL_SENDER` to your sending email address and `MEMRIZE_SES_IDENTITY_ARN` to its verified SES identity ARN before running the deployment script. Set `MEMRIZE_EMAIL_CONFIGURATION_SET` to an SES configuration set with click and open tracking disabled for authentication mail. Use an SES region supported by your Cognito pool and request production sending access for public signup. With email links enabled, existing password recovery is administrator-managed. Users can request another email link themselves. Installations without these parameters use Cognito’s email-and-password screens. Local SQLite sign-in uses its own credentials. [Cognito email delivery regions](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html)

<details>
<summary>Custom domains, private deployments, and administrator invitations</summary>

### Regional domain with existing agent connections

The hosted workspace uses [memrize.ai](https://memrize.ai). The original AWS address keeps serving existing agent connections. Both use the same accounts and memories. Sign in once when you first visit the new address.

To attach a domain to a generated-endpoint installation, issue a DNS-validated ACM certificate for the domain and its `www` name in the API's region. Deploy `infra/regional-domain.yaml` with the existing HTTP API ID, domain, and certificate ARN. Point the apex ALIAS and the `www` CNAME to the stack’s respective `ApexTarget` and `WwwTarget`. Keep the certificate validation records for renewal.

Set `RegionalWorkspaceDomain` on the workspace stack. Set `RegionalCodexCallbackId` to the value from the command below and keep the original `CodexCallbackId` for installed clients. The public domain serves the app and new sign-in links. Its `www` alias redirects to the same path on the apex.

```sh
node --input-type=module -e 'import {codexCallbackId} from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]))' https://memory.example.com
```

#### Redirect HTTP on the regional domain

The regional API serves HTTPS directly. To accept plain HTTP links, enable the optional CloudFront distribution on the **workspace** stack. Keep both regional API mappings and their certificates. The distribution forwards the original host, cookies, credentials and query strings over HTTPS without caching workspace responses.

1. Request an ACM certificate in `us-east-1` covering the apex and `www`. Leave the DNS validation records in place for renewal.
2. Set `RegionalEdgeOrigin` to the regional domain stack’s `ApexTarget`, and `CloudFrontCertificateArn` to the issued certificate ARN. Supply the IDs of the CloudFront managed policies `Managed-CachingDisabled` and `Managed-SecurityHeadersPolicy` as `RegionalEdgeCachePolicyId` and `RegionalEdgeHeadersPolicyId`. Do not use the public site name as the origin because that would route back to CloudFront.
3. Pass a fresh, cryptographically random 64-character alphanumeric value as the masked `RegionalEdgeToken` parameter through a secure deployment client. Keep it out of Git, command history and logs. Treat read access to the distribution configuration and Lambda environment as sensitive. CloudFront overwrites that origin header. Only requests with the matching value can supply a viewer address for sign-in rate limits. Retain existing parameters on subsequent releases.
4. Once the distribution is deployed, use the `DistributionArn` and `AccessLogsBucketArn` outputs with `infra/serverless-edge-logs.yaml` in `us-east-1`, using the configured `EdgeLogSourceName` as the logging stack name. Standard logs omit cookies, addresses, paths and query strings.
5. Before changing DNS, run `node scripts/check-redirects.mjs https://memory.example.com DIST.cloudfront.net` with the actual site and `DistributionDomain`. Point the apex ALIAS and the `www` CNAME to that distribution only after the checks pass. Repeat the check without the distribution argument after DNS propagation, then run `node scripts/check-public.mjs https://memory.example.com`.

To roll back routing, restore the apex ALIAS to `ApexTarget` and the `www` CNAME to `WwwTarget`. Keep CloudFront active until cached DNS answers expire. The original generated API address and OAuth audience are unchanged.

### Optional custom domain and private enrollment

The following procedure uses two custom hostnames and an invitation-only Cognito pool. Use it for a separate private deployment. The stack retains existing enrollment settings on update unless you explicitly change `PublicSignup`.


For guided setup from the repository, open this project folder in Codex and enter `$memory-workspace-aws` in chat. The [included skill](.agents/skills/memory-workspace-aws/SKILL.md) walks through account checks, DNS, deployment, and the first sign-in.

You’ll need AWS CLI v2 with permissions to deploy CloudFormation resources in your account, Node.js 22.13 or later, `zip`, `shasum`, and two DNS names on a domain you control. Issue and validate ACM certificates for the workspace in `us-east-1` and for the API origin in `us-west-2`. Keep [S3 Block Public Access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/configuring-block-public-access-account.html) enabled.

The stack creates its own Cognito user pool, DynamoDB table, API Gateway, Lambda functions, and private S3 buckets. CloudFront serves the workspace and its static assets. Cognito Plus enforces advanced security. AWS usage charges apply.

### 1. Create the AWS resources

Set these values for your account. Choose a globally unique S3 bucket name and a Cognito prefix available in `us-west-2`. Keep the same shell open through the administrator invitation so the variables and functions remain available.

```sh
region=us-west-2
stack=MyMemoryWorkspace
edge_stack="${stack}-EdgeLogs"
workspace_domain=memory.example.com
api_domain=api.memory.example.com
assets_bucket=replace-with-a-unique-bucket-name
cognito_prefix=replace-with-a-unique-login-prefix
viewer_cert=arn:aws:acm:us-east-1:123456789012:certificate/REPLACE
api_cert=arn:aws:acm:us-west-2:123456789012:certificate/REPLACE
codex_callback_id=$(node --input-type=module -e \
  'import { codexCallbackId } from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]));' \
  "https://$workspace_domain")

deploy_workspace() {
  aws cloudformation deploy --region "$region" --stack-name "$stack" \
    --template-file infra/serverless-stack.yaml --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset \
    --parameter-overrides "WorkspaceDomain=$workspace_domain" "GatewayDomain=$api_domain" \
      "AssetsBucketName=$assets_bucket" "CognitoDomainPrefix=$cognito_prefix" \
      "CloudFrontCertificateArn=$viewer_cert" "GatewayCertificateArn=$api_cert" \
      "EdgeLogSourceName=$edge_stack" "CodexCallbackId=$codex_callback_id" "$@"
}

stack_output() {
  aws cloudformation describe-stacks --region "$region" --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}

deploy_workspace
stack_output GatewayTarget
```

In DNS, create a CNAME from `api_domain` to the printed gateway target. Wait for it to resolve before continuing.

### 2. Publish the release

```sh
release_dir=$(mktemp -d)
sh scripts/package-lambda.sh "$release_dir/workspace.zip"
release_key="releases/$(shasum -a 256 "$release_dir/workspace.zip" | cut -d ' ' -f 1).zip"
aws s3 cp "$release_dir/workspace.zip" "s3://$assets_bucket/$release_key" --region "$region"
deploy_workspace "ReleaseKey=$release_key"
stack_output DistributionDomain
```

Create a CNAME from `workspace_domain` to the printed CloudFront domain. Then attach CloudFront log delivery and check that the deployed API requires authentication.

```sh
aws cloudformation deploy --region us-east-1 --stack-name "$edge_stack" \
  --template-file infra/serverless-edge-logs.yaml --no-fail-on-empty-changeset \
  --parameter-overrides "DistributionArn=$(stack_output DistributionArn)" \
    "AccessLogsBucketArn=$(stack_output AccessLogsBucketArn)"

workspace_url=$(stack_output WorkspaceUrl)
curl --fail --silent --show-error "$workspace_url/health"
curl -si "$workspace_url/api/profiles"
curl -si "$workspace_url/api/agent/profile"
curl -si "$workspace_url/mcp"
curl --fail --silent --show-error "$workspace_url/.well-known/oauth-protected-resource/mcp"
```

`/health` should return `{"status":"ok"}`. The profiles API should return `401` with a `Workspace` challenge. Both agent endpoints should return `401` with a `Bearer` challenge. The MCP challenge should point to the public metadata URL, which should return the workspace `/mcp` URL and the Cognito issuer. Once those checks pass, upload the browser assets.

```sh
aws s3 cp public/app.js "s3://$assets_bucket/site/app.js" --region "$region" \
  --content-type 'text/javascript; charset=utf-8' --cache-control 'max-age=300'
aws s3 cp public/styles.css "s3://$assets_bucket/site/styles.css" --region "$region" \
  --content-type 'text/css; charset=utf-8' --cache-control 'max-age=300'
```

Repeat the release and asset uploads for updates. CloudFront may serve cached assets for up to five minutes. To refresh them immediately, use `aws cloudfront create-invalidation --distribution-id "$(stack_output DistributionId)" --paths /app.js /styles.css`.

### 3. Invite your first administrator

```sh
admin_email=you@example.com
pool_id=$(stack_output CognitoUserPoolId)
aws cognito-idp admin-create-user --region "$region" --user-pool-id "$pool_id" \
  --username "$admin_email" --desired-delivery-mediums EMAIL \
  --user-attributes "Name=email,Value=$admin_email" Name=email_verified,Value=true
aws cognito-idp admin-add-user-to-group --region "$region" --user-pool-id "$pool_id" \
  --username "$admin_email" --group-name workspace-admins
printf '%s\n' "$workspace_url"
```

Open the printed workspace URL and sign in using the temporary password in your invitation. Cognito prompts you to change it. Create a note, reload to verify it persists, then delete it. Invite additional users from **Invite a user** in the sidebar. Each user gets separate Work and Personal profiles.

</details>

## Connect Codex or Claude Code to your AWS workspace

Follow the [agent guide](docs/agents.md#connect-codex-or-claude-code-to-your-aws-workspace) for the terminal command, connection approval, and Stash configuration.

## Verify and remove a deployment

Run `npm test` for local tests covering memory operations, account isolation, MCP permissions, and API Gateway request handling.

To retire your own deployment, delete the edge logging stack first, then the main stack, and remove both DNS records. CloudFormation retains the Cognito user pool, DynamoDB table, KMS key, S3 buckets, and function logs. Review those resources separately if you intend to erase data or stop their storage charges.
