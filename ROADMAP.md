# Memory Workspace roadmap

The workspace supports local SQLite and an invite-only AWS deployment. The dashboard manages profiles and memories. Local agents can receive a read-only or read-and-add connection. Hosted agents use named, independently revocable connections scoped to one profile. See the [setup guide](README.md) for both modes.

## How Stash fits

Stash already handles local harness attachment, selects context by mount, and serves memory search and saved notes over stdio. It can also consume existing remote MCP tools. Use Stash for that work. Memory Workspace adds hosted account sign-in, profile management in a browser, and a single HTTPS MCP endpoint with per-connection access. [Stash command reference](https://github.com/strands-agents/stash/blob/0a9077a19490127b6c5c48f93e730737031e35df/docs/user/commands.md#stash-mcp) · [MCP source guide](https://github.com/strands-agents/stash/blob/0a9077a19490127b6c5c48f93e730737031e35df/docs/user/sources/mcp.md)

## Next steps

- Verify a fresh AWS deployment under an owned domain. Test sign-in, memory changes, and MCP access from two devices.
- Add profile export and deletion, then test recovery from a DynamoDB backup.
- Add a profile-scoped keyword index when search volume warrants it.
- Evaluate a Stash adapter for projecting selected memories into a local workspace. Test deletion and revocation behavior for files already downloaded.
