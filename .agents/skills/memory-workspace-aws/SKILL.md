---
name: memory-workspace-aws
description: Set up the Memory Workspace dashboard in a user's own AWS account. Use for a first deployment, another workspace on a domain the user controls, or a deployment walkthrough that includes invite-only sign-in and an optional Codex or Claude Code connection.
---

# Deploy Memory Workspace

Use the copy of Memory Workspace in the current project. Read the [deployment guide](../../../README.md#deploy-to-your-aws-account) for the exact stack parameters and release commands. Run commands from the project root, alongside `package.json`. For a local-only workspace, follow [Run locally](../../../README.md#run-locally).

## Choose a deployment path

For a new invitation-only workspace on an AWS-generated HTTPS address, use the [private quick start](../../../docs/deployment.md#private-quick-start). Run `npm run deploy:aws -- --plan` to check the account, region and stack first. Review the charges and target with the owner. With authorization, run `npm run deploy:aws` in an interactive terminal. The installer tests and packages the application, provisions the stack, checks closed signup and private API access, and invites the first administrator. Keep the email and invitation private. Use the printed workspace address and the dashboard's **Agent connections** for the first handoff. The installer owns its own private stack and can resume an interrupted release.

Use the steps below for an invitation-only installation on a custom domain. For releases of the existing memrize.ai service, use the [GitHub Actions workflow](../../../docs/deployment.md#release-memrizeai-from-github).

## Prepare the account

1. Find the caller's AWS account and role with STS `GetCallerIdentity`. Confirm the target if the user hasn't supplied it or if it differs from the active credentials. Use that account consistently for both Regions. Check for a stack with the chosen name before deploying. If one exists, resolve whether this is an update or a separate install.
2. Collect two available hostnames on a domain the user controls. The workspace hostname needs an issued ACM certificate in `us-east-1`. The API origin hostname needs one in `us-west-2`, where the main stack runs. Confirm the certificates belong to the target account and cover the respective names. If a user or DNS administrator needs to add validation records, provide the exact record types, names, and values. Resume after the certificates are issued.
3. Choose a stack name, a globally unique assets bucket name, and an available Cognito prefix. Ask who should receive the first administrator invitation when that information is missing. AWS charges apply, including Cognito Plus and the customer-managed KMS key. Use the project's invite-only sign-in and private storage settings.

## Deploy and verify

1. Deploy `infra/serverless-stack.yaml` in `us-west-2` without a `ReleaseKey` for a new stack. Create the API hostname's DNS record from the `GatewayTarget` output and confirm it resolves.
2. Build the ZIP with `scripts/package-lambda.sh`, upload it to the deployment bucket at the SHA-256-based release key, and update the stack with that key. Point the workspace hostname at the `DistributionDomain` output. Deploy `infra/serverless-edge-logs.yaml` in `us-east-1` using the stack outputs. Upload `app.js` and `styles.css` with the content types in the guide.
3. After DNS and CloudFront are ready, check that the workspace's HTTPS `/health` returns `200` and that `/api/profiles` and `/api/agent/profile` return `401` when unauthenticated. Check that both browser assets return `200`. If a deployment fails, inspect the failed stack events and resolve the specific failure before proceeding.
4. Create the invited Cognito user and add them to `workspace-admins` using the [first administrator steps](../../../README.md#3-invite-your-first-administrator). Give the user the actual `WorkspaceUrl` from CloudFormation. Have them sign in through the managed login page, create a temporary note, reload to check persistence, and delete the note. Keep credentials and temporary passwords in their normal sign-in or invite flow.
5. When the user wants a desktop agent, follow the [Codex and Claude Code setup](../../../README.md#connect-codex-or-claude-code-to-your-aws-workspace). Create a named connection scoped to one profile, configure the app, and have the user complete OAuth sign-in. Test `search_memory`. Report which checks passed and identify any DNS or sign-in steps still pending.

For teardown, use the [removal steps](../../../README.md#verify-and-remove-a-deployment). The templates retain data and logs, so include those resources only when the user asks to erase them.
