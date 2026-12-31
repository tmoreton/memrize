# Deploy to your AWS account

For routine **memrize.ai** application releases, use [GitHub Actions](#release-memrizeai-from-github). The provisioning procedures below are for administrators of AWS installations.

Run commands from the project root. Choose the procedure for your installation before running the deploy script.

- **Private quick start** · [Run the installer](#private-quick-start) for an invitation-only workspace with an AWS address.
- **Public signup** · The [standard script](#standard-deployment) sets `PublicSignup=true` for a new stack. A domain is optional.
- **Existing connections on an AWS address** · [Add a regional domain](#regional-domain-with-existing-agent-connections) while keeping the original endpoint active.
- **Private custom domain** · Use the [custom domain procedure](#optional-custom-domain-and-private-enrollment) to manage the stack parameters directly.

For a stack already running the AgentCore publisher, [migrate its existing memories](storage.md#upgrading-an-agentcore-installation) before deploying this release.

## Release memrize.ai from GitHub

Open [Actions → Deploy to AWS](https://github.com/tmoreton/memrize/actions/workflows/deploy.yml), choose **Run workflow**, select **main** and run. From a GitHub-authenticated terminal in this repository, use `gh workflow run deploy.yml --ref main`. Pushes and pull requests run tests only. No local AWS session is needed for a release.

1. GitHub runs the local tests, the isolated Python suite against a checksum-pinned Kiro Crew release and both Docker checks, then packages the tested commit on a separate runner without AWS credentials.
2. The production job rejects stale commits, obtains temporary AWS credentials and verifies the current deployment. It uploads a checksum-verified ZIP and updates only `ReleaseKey` in the existing `Memeriz` stack in `us-east-2`. It reuses the deployed template and retains all other parameters, including masked settings.
3. Check that **verify** passes. The workflow verifies the Lambda code hashes for `Workspace`, `SignInMessage` and, when enabled, `ConsolidationWorker`. A runner without AWS credentials then checks public pages, sign-in screens, private route access controls and the hashes of the live source and [Kiro Crew](../integrations/kiro-crew/README.md) ZIPs.

If the stack update fails, check CloudFormation events and wait for rollback to finish. A failed public check after a successful update leaves the new code live. To revert an application change, revert it on `main` and start a fresh deployment. For template changes, migrations or changes to sign-in settings, plan a separate administrator release.

### One-time production setup

The workflow targets `tmoreton/memrize` and the existing regional deployment. Anyone who can modify trusted code on `main` can affect production. Review changes to workflow files, release scripts and packaged code accordingly.

1. In GitHub, create the `production` environment with a selected deployment **branch** rule for `main` only. Check the repository's immutable OIDC subject prefix with `gh api repos/tmoreton/memrize/actions/oidc/customization/sub --jq .sub_claim_prefix` and its numeric ID with `gh api repos/tmoreton/memrize --jq .id`.
2. In the AWS account with the [GitHub OIDC provider](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws) and audience `sts.amazonaws.com`, deploy [infra/github-release.yaml](../infra/github-release.yaml) as a separate `MemrizeGitHubRelease` stack in `us-east-2` with `CAPABILITY_IAM`. Supply the parameters in the table below. The role trusts the production environment on main through the reusable `release-aws.yml` workflow.
3. Save the `ReleaseRoleArn` output as the `AWS_DEPLOY_ROLE_ARN` environment secret in `production`. Never store AWS access keys in GitHub. Run the workflow and confirm that the public checks pass.

| Release role parameter | Value |
| --- | --- |
| `Repository`, `RepositoryId`, `SubjectPrefix` | `tmoreton/memrize`, the numeric ID and the immutable prefix from GitHub |
| `WorkspaceStackArn` | Full ARN of the `Memeriz` stack |
| `WorkspaceFunction`, `SignInFunction` | Physical names of `Workspace` and `SignInMessage` |
| `WorkspaceRoleArn`, `SignInRoleArn` | Execution role ARNs for `RuntimeRole` and `SignInMessageRole` |
| `ConsolidationFunction`, `ConsolidationRoleName` | Physical names of `ConsolidationWorker` and `ConsolidationRole`. Leave both empty when [nightly processing](#optional-hosted-memory-organizer) is off. |
| `ApiId`, `UserPoolId` | Physical IDs of `Api` and `CognitoPool` |
| `DistributionArn`, `AssetsBucket` | Corresponding workspace stack outputs |
| `AssetsKeyArn` | KMS key ARN from the assets bucket encryption settings |

## Optional hosted memory organizer

The Organizer starts when the owner approves automatic capture or enables it in **Tools → Settings → Automatic memory**. New activations use model extraction. Automatic capture processes the Inbox while the helper runs, independently of the optional nightly schedule.

1. On **memrize.ai**, first release the application through GitHub Actions. The release ZIP must contain `src/consolidation-worker.js`. The workflow preserves the deployed template, so the hosted organizer remains unavailable until an administrator updates the infrastructure.
2. In a separate, approved CloudFormation change, apply [infra/serverless-stack.yaml](../infra/serverless-stack.yaml) with `CAPABILITY_IAM`. Preserve the current `ReleaseKey` and unrelated parameters. Review the DynamoDB policy and IAM changes. The application receives permission to enroll and remove profiles from the scheduler registry.
3. Set `NightlyConsolidation=true` to add the scheduled Lambda and its own execution role. The default is `false`. For GitHub releases, update the `MemrizeGitHubRelease` stack with the [release role template](../infra/github-release.yaml) and both physical names in the table above before the next application deployment. Clear both names when removing the worker.
4. `ConsolidationModelId` defaults to [Amazon Nova Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html) (`amazon.nova-lite-v1:0`). For an existing stack with an empty parameter, set it explicitly and verify that the application and worker roles can invoke the model. An application-only release preserves the existing permissions. To override the default, choose a foundation model available directly in the workspace Region with [Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html) and system prompt support. Existing embeddings still use Titan. Review model access, retention, invocation logging and cost.
5. Leave `ProfileModelId` empty to reuse the extraction model for [optional profile analysis](history-sync.md#optional-model-settings). Set a regional model or `us.amazon.ergo-1.0` to allow analysis independently of inbox extraction. Each profile owner opts in separately. The equivalent local override is `MEMORY_PROFILE_MODEL`. Before switching an existing analysis model to a different routing scope, confirm consent for that scope.

For Ergo, check the US destination Regions with `GetInferenceProfile` from the source Region before deploying. The application and worker can invoke the US profile. Their access to the four US foundation model ARNs requires that profile. The template grants no global inference permission. Review costs, routing, and logging before enabling analysis.

Before removing a model, turn off its associated option in **Tools → Settings → Automatic memory**. Pending extraction batches remain queued until success, a settings change or expiry.

### Verify the organizer

Use a disposable profile and synthetic sessions. Confirm that the native approval shows the intended model and capture scope. **Connect topics across this profile** separately enables analysis of filtered memories and pending suggestions and starts off.

After approval, sync “I maintain Orchard.” and “We use SQLite for Orchard.” as two user messages. Check **Agent connections → Manage → Automatic capture** for Inbox activity and inspect the saved, skipped and review counts. Confirm that another profile stays unchanged.

For a scheduled test, leave a new synthetic message pending. The worker starts a daily sweep at 07:00 UTC and can catch up on first activation. EventBridge invokes it every 15 minutes to resume unfinished work. Each sweep processes up to ten batches per profile. Check **Last run** and the pending count after the sweep. Failed batches stay queued until retry or expiry. The worker logs aggregate profile failures without message text.

With **Connect topics across this profile** enabled, the worker also checks one window of up to 60 eligible sources after processing the inbox. It prioritizes unseen revisions and skips model calls for unchanged windows. **Update overview** forces a pass. The organizer caches up to eight windows of revision hashes, label positions and relationship references. Turning analysis off clears those annotations and keeps confirmed links.

To compare models before enabling one, run `node scripts/benchmark-profile.mjs MODEL_ID` with regional AWS credentials. You can supply multiple space-separated IDs. Each distinct model receives two billable synthetic requests. The script scores five expected links, 15 relevant statements and three distractors after source validation. It does not read profiles. Treat this as a small regression check.

For [Amazon Ergo 1.0](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html), the benchmark supports `us.amazon.ergo-1.0`. This inference profile can route synthetic requests across US Regions. The benchmark uses the same request and response handling as the organizer. Use `MEMORY_CONSOLIDATION_WORKER=1 node scripts/benchmark-profile.mjs --challenge us.amazon.ergo-1.0` to test one larger synthetic profile with the nightly timeout. This makes one billable request. Check `sentenceLabels` for labels that repeat a whole source sentence.

## Private quick start

[Open AWS CloudShell in Ohio](https://us-east-2.console.aws.amazon.com/cloudshell/home?region=us-east-2) and use the [one-line checkout command](../README.md#deploy-to-your-aws-account), or work in an existing checkout on macOS or Linux. CloudShell uses the signed-in console identity. For a local terminal, sign in with AWS CLI v2 and select the intended `AWS_PROFILE`. Use Node.js 22.13+, npm, Git, Python 3 and zip. Check `node --version` before starting. [CloudShell software](https://docs.aws.amazon.com/cloudshell/latest/userguide/vm-specs.html)

The deploying role needs the [standard deployment permissions](#standard-deployment) plus permission to list Cognito group members, create a user and add them to a group. AWS bills the deploying account, including a customer-managed KMS key, Cognito Plus and storage. A private workspace still has a public HTTPS endpoint. Its data requires authentication and public registration is disabled.

1. Optionally run `npm run deploy:aws -- --plan` to check prerequisites, AWS identity, region, stack name and enrollment. This reads stack information without creating resources or sending email. It cannot predict IAM permissions or every service quota.
2. Run `npm run deploy:aws`. Confirm the displayed account and region. The default stack is `MemrizePrivate` in `AWS_REGION` or `us-east-2` when unset. Set `MEMERIZ_STACK` for a separate installation. Enter the first administrator's email and type `deploy` to proceed. Press Enter at confirmation to cancel.
3. The installer runs the local tests, packages Lambda, creates the stack, configures MCP callbacks and verifies the site, login, closed signup, unauthenticated API responses and agent downloads. Cognito then emails the administrator a temporary password. Open the printed `/app` link to sign in and replace it.
4. In **Agent connections**, select **Connect an agent**. Choose a profile and lookup access for a receiving agent. Use a separate connection with save access for a sender. [Try a handoff](agents.md#start-a-handoff-from-codex-or-claude-code).

### Retry or update

Run the same command in the same checkout and region after correcting an error, or from a reviewed newer checkout to update. The installer checks the generated bucket, signup setting, domain settings and `MemrizeSetup=private-v1` stack tag. It refuses to adopt other stacks. Existing administrators skip the invitation step. A new release keeps the original address. To inspect a failed or pending stack, open **CloudFormation → Stacks → Events** in that region. A rollback can leave retained resources. Review [removal and retention](#verify-and-remove-a-deployment) before any cleanup.

If an invitation arrived but the group assignment failed, use only the `admin-add-user-to-group` step under [Invite your first administrator](#3-invite-your-first-administrator). Read `CognitoUserPoolId` from this stack's **Outputs**, use the same email and select this stack's region. Creating another user is unnecessary.

## Standard deployment

Use this path for **public enrollment**. Use macOS, Linux or AWS CloudShell with Node.js 22.13+, npm, Git, Python 3, AWS CLI v2 and zip. In CloudShell, omit `AWS_PROFILE` to use the signed-in console identity. Set `MEMERIZ_STACK` for a separate installation. AWS usage is billed to the deploying account.

Run the command with AWS CLI credentials that can provision CloudFormation, Lambda, API Gateway, Cognito, IAM, Bedrock embeddings, DynamoDB, S3, KMS, and CloudWatch Logs.

```sh
AWS_PROFILE=default AWS_REGION=us-east-2 sh scripts/deploy.sh
```

The script installs the locked dependencies, runs the tests, packages the application, and creates or updates the **Memeriz** CloudFormation stack. It prints the AWS-generated HTTPS address after checking the landing page, download, account screens, and private API gates.

### Email sign-in

On the hosted service, enter your email and paste the emailed code into the sign-in tab. This keeps ChatGPT desktop in its built-in browser. You can also open **Sign in to memrize.ai** in the email. Clicking the link signs you in and opens your workspace automatically, including on a different browser or device. The same flow creates a new account or opens an existing one. Links last 15 minutes and work once. On the same browser, your session renews automatically for up to 30 days from sign-in. Signing out ends that browser’s session. DynamoDB holds memory text, grants, edit history, and a vector index scoped to each owner and profile. See the [backend and cost guide](storage.md) and [per-account usage report](usage.md).

To enable email links on your own deployment, set `MEMRIZE_EMAIL_SENDER` to your sending email address and `MEMRIZE_SES_IDENTITY_ARN` to its verified SES identity ARN before running the deployment script. Set `MEMRIZE_EMAIL_CONFIGURATION_SET` to an SES configuration set with click and open tracking disabled for authentication mail. Use an SES region supported by your Cognito pool and request production sending access for public signup. With email links enabled, existing password recovery is administrator-managed. Users can request another email link themselves. Installations without these parameters use Cognito’s email-and-password screens. Local SQLite sign-in uses its own credentials. [Cognito email delivery regions](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html)

## Regional domain with existing agent connections

The hosted workspace uses [memrize.ai](https://memrize.ai). The original AWS address keeps serving existing agent connections. Both use the same accounts and memories. Sign in once when you first visit the new address.

To attach a domain to a generated-endpoint installation, issue a DNS-validated ACM certificate for the domain and its `www` name in the API's region. Deploy `infra/regional-domain.yaml` with the existing HTTP API ID, domain, and certificate ARN. Point the apex ALIAS and the `www` CNAME to the stack’s respective `ApexTarget` and `WwwTarget`. Keep the certificate validation records for renewal.

Set `RegionalWorkspaceDomain` on the workspace stack. Set `RegionalCodexCallbackId` to the value from the command below and keep the original `CodexCallbackId` for installed clients. The public domain serves the app and new sign-in links. Its `www` alias redirects to the same path on the apex.

```sh
node --input-type=module -e 'import {codexCallbackId} from "./src/remote-connection.js"; console.log(codexCallbackId(process.argv[1]))' https://memory.example.com
```

### Redirect HTTP on the regional domain

The regional API serves HTTPS directly. To accept plain HTTP links, enable the optional CloudFront distribution on the **workspace** stack. Keep both regional API mappings and their certificates. The distribution forwards the original host, cookies, credentials and query strings over HTTPS without caching workspace responses.

1. Request an ACM certificate in `us-east-1` covering the apex and `www`. Leave the DNS validation records in place for renewal.
2. Set `RegionalEdgeOrigin` to the regional domain stack’s `ApexTarget`, and `CloudFrontCertificateArn` to the issued certificate ARN. Supply the IDs of the CloudFront managed policies `Managed-CachingDisabled` and `Managed-SecurityHeadersPolicy` as `RegionalEdgeCachePolicyId` and `RegionalEdgeHeadersPolicyId`. Do not use the public site name as the origin because that would route back to CloudFront.
3. Pass a fresh, cryptographically random 64-character alphanumeric value as the masked `RegionalEdgeToken` parameter through a secure deployment client. Keep it out of Git, command history and logs. Treat read access to the distribution configuration and Lambda environment as sensitive. CloudFront overwrites that origin header. Only requests with the matching value can supply a viewer address for sign-in rate limits. Retain existing parameters on subsequent releases.
4. Once the distribution is deployed, use the `DistributionArn` and `AccessLogsBucketArn` outputs with `infra/serverless-edge-logs.yaml` in `us-east-1`, using the configured `EdgeLogSourceName` as the logging stack name. Standard logs omit cookies, addresses, paths and query strings.
5. Before changing DNS, run `node scripts/check-redirects.mjs https://memory.example.com DIST.cloudfront.net` with the actual site and `DistributionDomain`. Point the apex ALIAS and the `www` CNAME to that distribution only after the checks pass. Repeat the check without the distribution argument after DNS propagation, then run `node scripts/check-public.mjs https://memory.example.com`.

To roll back routing, restore the apex ALIAS to `ApexTarget` and the `www` CNAME to `WwwTarget`. Keep CloudFront active until cached DNS answers expire. The original generated API address and OAuth audience are unchanged.

## Optional custom domain and private enrollment

The following procedure uses two custom hostnames and an invitation-only Cognito pool. Use it for a separate private deployment. The stack retains existing enrollment settings on update unless you explicitly change `PublicSignup`.

For guided setup from the repository, open this project folder in Codex and enter `$memory-workspace-aws` in chat. The [included skill](../.agents/skills/memory-workspace-aws/SKILL.md) walks through account checks, DNS, deployment, and the first sign-in.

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

## Connect Codex or Claude Code to your AWS workspace

Follow the [agent guide](agents.md#connect-an-agent) for browser approval and project hooks.

## Public pages and analytics

The page catalog in `src/public-metadata.js` supplies public routes, titles, descriptions, breadcrumbs and sitemap entries. The public homepage includes Google Search Console and Bing Webmaster Tools verification for `https://memrize.ai/`. The sitemap is at [memrize.ai/sitemap.xml](https://memrize.ai/sitemap.xml).

Analytics is off by default. On the official memrize.ai deployment, set `MEMRIZE_GA4_ID` to the GA4 web stream’s public measurement ID when running `scripts/deploy.sh`. This sets the CloudFormation parameter `AnalyticsMeasurementId`. Omit the variable to keep the existing setting or pass an empty value to disable tracking. A local workspace, a self-hosted domain or a private installation never receives the tag.

Visitors can allow or decline Google Analytics cookies and change their choice through **Analytics settings** in the footer. The public pages honor Global Privacy Control and Do Not Track. After opt-in, GA4 receives page views, a referring origin when available, and optional campaign labels from `utm_source`, `utm_medium` and `utm_campaign`. Use short campaign names with letters, numbers, underscores or hyphens. The exact source `utm_source=chatgpt.com` appears as `chatgpt`. Keep personal information out of campaign labels.

Use the GA4 Realtime report to check `mcp_guide_click`, `handoff_demo_play`, `handoff_click`, `signup_click`, `setup_prompt_copy`, `chatgpt_setup_click`, `source_download_click` and `github_click`. The video event counts the first playback after consent per page view. The `handoff_click` event counts clicks on the [handoff starter link](https://memrize.ai/guides/share-memory-claude-code-codex#start-in-your-agent). Clicks measure interest. Account creation, completed handoffs and other workspace activity stay outside analytics. Turn off enhanced measurement on this stream to keep automatic form, search, download and outbound-link events out of the reports.

### Publish an MCP listing

The [manifest](../server.json) describes the hosted Streamable HTTP endpoint. The required Authorization header is a private input each user obtains from their own profile. Keep credentials out of the manifest. Check a new listing version with `mcp-publisher validate` and `node --test test/remote-mcp.test.js`. Update the version in the manifest and the MCP server information together.

After verifying the application release, run `gh workflow run publish-mcp.yml --ref main` for a new registry version. This separate manual workflow uses [GitHub OIDC](https://modelcontextprotocol.io/registry/github-actions) and a checksum-pinned publisher. Check [the published versions](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.tmoreton%2Fmemrize) for the intended name, version, URL and secret header prompt. The GitHub MCP Registry curates its own catalog separately.

### Package the local workspace

Run `sh scripts/package-npm.sh /path/to/memrize-0.1.0.tgz` with a new output path and the release version. This creates a standalone npm archive from the source allowlist with a CLI and a shrinkwrap. The root package stays private. Test `npx file:/path/to/memrize-0.1.0.tgz --help` and check the contents with `tar -tzf` before attaching the tarball and its SHA-256 checksum to the matching GitHub release. Keep the download links in the README and local guide in sync.

## Verify and remove a deployment

Run `npm test` for local tests covering memory operations, account isolation, MCP permissions, and API Gateway request handling.

To retire your own deployment, delete the edge logging stack first, then the main stack, and remove both DNS records. CloudFormation retains the Cognito user pool, DynamoDB table, KMS key, S3 buckets, and function logs. Review those resources separately if you intend to erase data or stop their storage charges.
