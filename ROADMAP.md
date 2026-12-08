# memrize.ai

memrize.ai stores private profiles in SQLite locally and DynamoDB when hosted. Each MCP connection grants access to one profile. Users can export and import profile memories, verify agent lookups, and restore earlier edits from the dashboard.

Strands Stash can attach memrize.ai as an MCP source and call its search and memory tools. The [setup guide](docs/agents.md#connect-codex-or-claude-code-to-your-aws-workspace) includes a mount configuration.

## Future work

- Add a hosted keyword index as search volumes grow.
- Evaluate projecting selected memories into a local Stash mount and document how downloaded copies behave after revocation.
