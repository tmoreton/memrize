# Memory Workspace

Save, search, edit, and delete memories in Work, Personal, or custom profiles. Run it on your computer with SQLite, or host an invite-only workspace in your AWS account. Run the commands below from the directory containing `package.json`.

## Run locally

Install Node.js 22.13 or later, then run the following commands. Use an email address you’ll remember for local sign-in.

```sh
npm ci
npm run invite -- owner@example.test
npm start
```

Open the **one-time URL printed by `npm run invite`** and choose a password. Sign in later at [http://127.0.0.1:4317](http://127.0.0.1:4317).

The local server only listens on your computer and stores data in `.data/memory.sqlite`. To change the port or database path, set the same `PORT` or `MEMORY_DB` values for both `npm run invite` and `npm start`.

For local agents, open **Agent connections → New connection**. Choose a profile and access level, then copy the Streamable HTTP URL and `Authorization` header into your MCP client. The default endpoint is `http://127.0.0.1:4317/mcp`. Keep `npm start` running. Revoke the connection from the dashboard when you’re done.

## Deploy to your AWS account

For guided setup, open this project folder in Codex and enter `$memory-workspace-aws` in chat. The [included skill](.agents/skills/memory-workspace-aws/SKILL.md) walks through account checks, DNS, deployment, and the first sign-in.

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

1. Open **Agent connections → New connection**. Name the connection, pick the profile and app, and create it. Make a separate connection for each app or computer you want to revoke independently.
2. Follow the setup and sign-in instructions shown in the dashboard. Use a current Codex release or Claude Code 2.1.327 or later. Keep the generated configuration in your user settings and outside project files. The connection key is shown once.
3. Start a new session in the app and ask it to run `search_memory` for a known note. `get_memory` opens a full result. Both tools can read the selected profile.

Revoke a connection from **Agent connections**. New requests using that key will be denied. Each connection expires 30 days after creation. Create a new connection when it expires or when you lose its key. OAuth tokens are separate from the connection key and the app can refresh them during that window.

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
