# memrize.ai

Keep a private set of memories across Codex, Claude Code, Strands Stash, and other MCP agents. From the dashboard you can create, search, edit, delete, or download memories by profile. Choose which profile and permissions each agent gets.

| Use memrize.ai | Get started |
| --- | --- |
| Free hosted workspace | Choose **Create free workspace** on the hosted landing page and verify your email. |
| Free local workspace | Choose **Copy local setup prompt** on the landing page, or download the ZIP for manual installation. SQLite stores the memories on your computer. |
| Your own AWS deployment | Run the deployment script below to get a generated HTTPS address with Cognito signup. |

[Open memrize.ai](https://memrize.ai) · [Download the local edition](https://memrize.ai/download/memeriz.zip)

## Use the setup prompt in ChatGPT, Codex, or Claude Code

On the first workspace screen, choose your agent. For ChatGPT desktop, copy the prompt into your chat. For Codex, Claude Code, or another MCP client, choose access to connect directly. Direct connections work from any folder. Optional project hooks are under **Advanced**.

In **ChatGPT desktop**, the prompt opens [ChatGPT setup](https://memrize.ai/chatgpt) in the built-in browser. Sign in there, choose a profile and select **Share in this tab**. Ask “Which memrize.ai profile is connected?” and then ask about a saved note. **Read only** enables search and recall. **Read and propose changes** also lets ChatGPT draft a new note or an edit. Review it in the tab and choose **Save memory** to apply it. Sharing ends when you stop it, reload, or close the tab. This works in ChatGPT desktop modes that support [site tools](https://help.openai.com/en/articles/20001423-using-site-tools-in-the-chatgpt-desktop-app).

In a **text-only chat**, open a memory in your workspace, choose **Copy for chat**, and paste it into the conversation. This shares a copy of that one note. For a larger snapshot, use the profile’s Markdown export.

## Share a Git project between Codex and Claude Code

On the first workspace screen, open **Advanced → Set up Git project hooks**. Open **Other setup options → Copy terminal command** and paste it into Terminal on the computer where you use Codex or Claude Code. Setup uses the current Git checkout. If you open Terminal outside a checkout, drag in your project folder or enter its path when prompted. For another project, open **Agent connections → New connection → Advanced → Set up Git project hooks**. Local and hosted workspaces support macOS and Linux with Git, curl, Python 3.9+, and a current Codex or Claude Code CLI.

To run setup through chat, open the checkout in a local agent that can write user settings and paste the setup prompt. In a restricted coding chat, use the Terminal command on your computer.

The installer detects installed agents. Match their codes on the approval screen, choose one profile, and set each agent to read, add, edit, or disconnected. Both start with **Read and add** and **Auto-save useful memories** selected. You can turn off capture or choose read-only access before approving. After approval, choose **Test memory** and copy the question into a fresh chat. The dashboard confirms when that agent finds the sample. To test a handoff, grant Claude Code **Read and add** and Codex **Read only**. Save a note through Claude Code, then ask Codex to find it. Start fresh chats. In Codex, use `/hooks` to review and trust the memrize.ai hook.

In Claude, say **Remember this decision: We use pnpm for this project.** In Codex, ask **How should I install dependencies here?** The prompt hook searches the linked profile and supplies relevant notes before the agent answers. Exact repeats reuse the saved decision. If a related note exists, the hook offers to update it or save a separate decision. Editing requires edit permission. To capture a statement without saying “remember,” keep **Auto-save useful memories** selected during setup. Change it later under **Agent connections**. Existing connections keep their saved setting. If you installed the project helper before this feature, run project setup again and approve the new connection.

Auto-save recognizes short, standalone statements such as “My cat’s name is Juniper,” “I prefer dark mode,” or “We use pnpm for this repo.” It saves the original statement in the selected profile and records the agent that supplied it. Repeats reuse the existing note. A different value for the same subject prompts review. Open a newly captured note and choose **Undo auto-save** to remove it. Editing the note retires that undo action.

In ChatGPT Work, **Read and auto-save useful memories** is preselected. Choose a profile and select **Share in this tab** to start, or choose a different access level first. Keep the tab open. Capture happens when ChatGPT calls the site tool, so it can miss a statement. The tab shows each new save with **Undo auto-save**, or offers to review a conflict. Text-only chats support pasted snapshots.

Each local checkout has its own binding in `~/.memrize/projects`. Subdirectories share it. Link other clones and worktrees explicitly. Running setup again lets you choose another profile. Existing manual MCP connections keep their own scopes. Removing a binding stops automatic recall in that checkout. Revoke its project connections from the dashboard to invalidate credentials. To uninstall hooks, remove the memrize.ai command from the user’s Codex `hooks.json` and Claude Code `settings.json`.

When you connect Claude Code, setup disables its optional usage telemetry and error reporting in this checkout’s `.claude/settings.local.json`. memrize.ai does not use Datadog. Hosted requests use your AWS workspace. Local requests use your local server.

Project lookups send search words from short, single-line prompts to the selected workspace. Prompts containing common credential patterns, URLs, or email addresses skip automatic lookup. Explicit saves send the decision text. The helper keeps credentials in private user files outside the repository. A disconnected or unavailable workspace lets ordinary chats continue.

## Run locally

On the [homepage](https://memrize.ai/welcome#local), choose **Copy local setup prompt** and paste it into a coding agent with terminal access on your computer. The prompt walks the agent through installing memrize.ai and opening your workspace.

For manual setup, install Node.js 22.13 or later, then run the following commands. Use an email address you’ll remember for local sign-in.

```sh
npm ci
npm run invite -- owner@example.test
npm start
```

Open the **one-time URL printed by `npm run invite`** and choose a password. Sign in later at [http://127.0.0.1:4317](http://127.0.0.1:4317).

The local server only listens on your computer and stores data in `.data/memory.sqlite`. To change the port or database path, set the same `PORT` or `MEMORY_DB` values for both `npm run invite` and `npm start`.

Open a profile to see which agents can access it. **Export → Download Markdown** saves readable notes for a repo or editor. **Export → Download JSON** saves a complete copy of the current memories for import. To bring a local export into the hosted app or back again, open the destination profile and choose **Import JSON**. Review the count, then confirm. Import skips exact matches on type, title, and text. Imported copies start with a new history.

After connecting an agent, choose **Test memory** on the connection or its approval screen. This adds one reusable sample to the selected profile. Paste the copied question into a fresh agent chat. The dashboard confirms when that connection finds the sample in the selected profile. For a specific note, open it and choose **Test recall** to verify that the agent opens it. **Agent connections** also shows the last successful search. Questions such as “What’s my dog’s name?” rank matching words in titles and text within the connected profile. Returning to the dashboard refreshes the list and shows who last updated each memory.

Choose **History** on a memory to review its current version and up to ten earlier edits. Expand a version to see its contents, editor, and changed fields. Restoring it creates a new version. History is recorded as edits happen, including edits by agents.

On your first sign-in, choose the agent you want to connect. Setup shows the instructions for that agent. **Skip for now** opens your workspace, and you can return through **Agent connections → New connection** anytime. Existing workspaces keep their usual starting page.

For local agents, open **Agent connections → New connection**. Choose an agent, profile, and access level. Select **Save file & copy prompt** and paste the prompt into that agent on the same computer. The private JSON download contains the token. **Manual setup** also provides the Streamable HTTP URL and authorization header. The default endpoint is `http://127.0.0.1:4317/mcp`. Keep `npm start` running. Revoke the connection from the dashboard when you’re done.

## Deploy to your AWS account

From the extracted source or repository, run this command with AWS CLI credentials that can provision CloudFormation, Lambda, API Gateway, Cognito, IAM, DynamoDB, S3, KMS, and CloudWatch Logs.

```sh
AWS_PROFILE=default AWS_REGION=us-east-2 sh scripts/deploy.sh
```

The script installs the locked dependencies, runs the tests, packages the application, and creates or updates the **Memeriz** CloudFormation stack. It prints the AWS-generated HTTPS address after checking the landing page, download, account screens, and private API gates. A domain purchase and DNS setup are optional. Set `MEMERIZ_STACK` for a separate installation. AWS usage is billed to the deploying account. Run this script on macOS, Linux, or AWS CloudShell with Node.js 22.13+, npm, AWS CLI v2, and zip. In CloudShell, omit `AWS_PROFILE` to use the signed-in console identity.

On the hosted service, enter your email and paste the emailed code into the sign-in tab. This keeps ChatGPT desktop in its built-in browser. You can also open **Sign in to memrize.ai** in the email. Clicking the link signs you in and opens your workspace automatically, including on a different browser or device. The same flow creates a new account or opens an existing one. Links last 15 minutes and work once. Each account has its own private profiles in DynamoDB.

To enable email links on your own deployment, set `MEMRIZE_EMAIL_SENDER` to your sending email address and `MEMRIZE_SES_IDENTITY_ARN` to its verified SES identity ARN before running the deployment script. Set `MEMRIZE_EMAIL_CONFIGURATION_SET` to an SES configuration set with click and open tracking disabled for authentication mail. Use an SES region supported by your Cognito pool and request production sending access for public signup. With email links enabled, existing password recovery is administrator-managed. Users can request another email link themselves. Installations without these parameters use Cognito’s email-and-password screens. Local SQLite sign-in uses its own credentials. [Cognito email delivery regions](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html)


### Regional domain with existing agent connections

The hosted workspace uses [memrize.ai](https://memrize.ai). The original AWS address keeps serving existing agent connections. Both use the same accounts and memories. Sign in once when you first visit the new address.

To attach a domain to a generated-endpoint installation, issue a DNS-validated ACM certificate for the domain and its `www` name in the API's region. Deploy `infra/regional-domain.yaml` with the existing HTTP API ID, domain, and certificate ARN. Point the apex ALIAS and the `www` CNAME to the stack’s respective `ApexTarget` and `WwwTarget`. Keep the certificate validation records for renewal.

Set `RegionalWorkspaceDomain` on the workspace stack. Set `RegionalCodexCallbackId` to the value from the command below and keep the original `CodexCallbackId` for installed clients. The public domain serves the app and new sign-in links. Its `www` alias redirects to the same path on the apex.

```sh
node --input-type=module -e 'import {codexCallbackId} from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]))' https://memrize.ai
```

### Optional custom domain and private enrollment

The following procedure uses two custom hostnames and an invitation-only Cognito pool. Use it for a separate private deployment. The stack retains existing enrollment settings on update unless you explicitly change `PublicSignup`.


For guided setup from the repository, open this project folder in Codex and enter `$memory-workspace-aws` in chat. The [included skill](.agents/skills/memory-workspace-aws/SKILL.md) walks through account checks, DNS, deployment, and the first sign-in.

You’ll need AWS CLI v2 with permissions to deploy CloudFormation resources in your account, Node.js 22.13 or later, `zip`, `shasum`, and two DNS names on a domain you control. Issue and validate ACM certificates for the workspace in `us-east-1` and for the API origin in `us-west-2`. Keep [S3 Block Public Access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/configuring-block-public-access-account.html) enabled.

The stack creates its own Cognito user pool, DynamoDB table, API Gateway, Lambda function, and private S3 buckets. CloudFront serves the workspace and its static assets. Cognito Plus enforces advanced security. AWS usage charges apply.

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

## Connect Codex or Claude Code to your AWS workspace

1. Open **Agent connections → New connection**, choose **Codex** or **Claude Code**, then select the profile and permissions. **Read and add** with auto-save is the default for new connections.
2. Open **Other setup options → Copy terminal command** and paste it into Terminal on the computer that runs your agent. Use Python 3.9+, curl, and the Codex or Claude Code CLI. To use chat, choose **Copy setup prompt**. Both use the same command.
3. Match the code in Terminal to the one on memrize.ai, then choose **Approve connection**. If needed, sign in on the memrize.ai page first. Wait for **Verified search_memory** in Terminal and open a new chat. **Read only** offers search and get, **Read and add** includes `remember`, and **Read, add and edit** includes version-checked `edit_memory`.

Choose **Set up** on an existing active connection to install it on this computer, including one previously configured with OAuth. The command contains public identifiers. The installer generates a private device token locally and the dashboard approves its fingerprint for that connection. Revoking the connection removes access for all paired devices. Connections expire 30 days after creation.

For Stash or another bearer-token client choose **Other MCP client / Stash**. **Save file & copy prompt** downloads private credentials and copies instructions for the agent to apply on that computer. The token stays in the file. Keep it private. For manual Stash setup, put this source in your mount configuration and set `MEMERIZ_TOKEN` in the daemon environment.

```toml
[sources.memeriz]
kind = "mcp"
description = "My saved memories"
url = "https://YOUR-WORKSPACE/mcp"
auth = { bearer = { env = "MEMERIZ_TOKEN" } }
```

Use `stash tool list <mount>` and `stash tool call <mount> memeriz/search_memory --input '{"query":"release"}'`. memrize.ai stores the records and Stash calls the MCP tools. [Stash MCP source documentation](https://strandsagents.com/docs/user-guide/stash/sources/mcp/)

### Existing desktop helper

If you already use the stdio helper, **Manage existing helper access** controls its shared profile. To keep using it on macOS or Linux, install the project dependencies with `npm ci`, then set `workspace_url` to your deployed HTTPS URL and sign in.

```sh
workspace_url=https://memory.example.com
node scripts/desktop-mcp.mjs "$workspace_url" --login
```

Finish signing in in the browser. Register the helper from the project directory with the MCP client you use.

```sh
codex mcp add memory-workspace -- node "$PWD/scripts/desktop-mcp.mjs" "$workspace_url"
claude mcp add --transport stdio memory-workspace -- node "$PWD/scripts/desktop-mcp.mjs" "$workspace_url"
```

Start a new agent session and ask it to run `search_memory` for a note in the shared profile. The helper is read-only. Run `--login` again when the 30-minute token expires. Use **Access off** in the workspace to revoke desktop access on all computers.

## Verify and remove a deployment

Run `npm test` for local tests covering memory operations, account isolation, MCP permissions, and API Gateway request handling.

To retire your own deployment, delete the edge logging stack first, then the main stack, and remove both DNS records. CloudFormation retains the Cognito user pool, DynamoDB table, KMS key, S3 buckets, and function logs. Review those resources separately if you intend to erase data or stop their storage charges.
