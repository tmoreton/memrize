# Hosted usage by account

The hosted runtime emits one `memrize_usage_v1` summary for each authenticated profile, Teams, connection, desktop memory or MCP request. Local mode and public pages produce no usage events. The runtime uses the existing function log group and the capacity fields in normal SDK responses. It creates no billing table or extra service calls. Existing CloudWatch log ingestion, retention and query charges apply.

## Month-to-date report

1. Run `node scripts/usage.mjs` to print a [CloudWatch Logs Insights QL](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax-Stats.html) query. Add `--by-operation` for a breakdown of each account's traffic by feature.
2. In the workspace stack's **Resources** tab, locate the `RuntimeLogs` log group. In CloudWatch Logs Insights, select just this group. Set an absolute UTC window from the first day of the month to now. Paste the printed query and run it. Log scans incur charges, so choose a smaller window when investigating a spike.
3. Review `estimatedUSD`, `readsPerRequest` and `sentBytes`. Compare `search_workspace` or dashboard `search` with `search_memory`. When comparing releases, use comparable traffic windows and look at both total reads and reads per request. Split the time window or filter by account if the result reaches 10,000 groups.

The summary uses the first 128 bits of SHA-256 over `memrize-usage-v1/YYYY-MM/<subject>` using UTC and the random Cognito subject. It changes each month. Keep the logs private since an operator who knows the subject can recompute the pseudonym. The summary records fixed feature names, numeric status and resource counters. It excludes URLs, queries, message text, filenames, provider identifiers, email addresses, credentials and raw account or profile IDs. Existing security access logs are separate. The supplied stack retains runtime logs for 3,653 days.

## What the estimate covers

The query uses December 2026 US East (Ohio) on-demand list prices. Adjust them for other deployments. These are partial operating cost estimates. Never use this report to invoice a customer.

- [DynamoDB Standard](https://aws.amazon.com/dynamodb/pricing/) costs $0.125 per million read units and $0.625 per million write units. `rru` and `wru` include capacity returned for successful operations, including batches and transactions. [Vector usage](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/VectorSearchMonitoring.html) uses the reported bytes at $0.002/GB searched and $0.52/GB written.
- [Titan Text Embeddings V2](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-2/index.json) costs $0.02 per million input tokens. The summary counts actual model calls and their [reported token counts](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-titan-embed-text.html).
- [S3 Standard](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-2/index.json) costs $5 per million PUT and LIST requests and $0.40 per million GET requests. Object bytes include temporary uploads and reads of specific ranges. They measure transfer volume and cannot determine stored GB-months.
- [HTTP API](https://aws.amazon.com/api-gateway/pricing/) charges are approximated at $1 per million requests in 512 KiB input increments. `receivedBytes` and `sentBytes` are application body sizes before HTTP compression and headers. [Lambda](https://aws.amazon.com/lambda/pricing/) uses $0.20 per million requests plus $0.0000133334 per GB-second at 512 MiB on ARM64. Handler wall time is an approximation of billed duration and excludes initialization.

The report excludes storage, internet transfer charges, static assets, CloudFront, authentication, key management, logs, credits, discounts, taxes and free tiers. It also misses requests that time out before logging, retries and any capacity or token counts absent from service responses. Use account billing and native service metrics to reconcile totals.
