# memrize.ai

Local workspaces store Markdown and revision history in SQLite. Project hooks select fresh context for each prompt. The hosted release uses DynamoDB for current bodies, history and profile-scoped vector search. The dashboard retains profile-scoped access, versioned edits, import and export. Skills use the same bundle format locally and on S3. See [storage and costs](docs/storage.md) and [agent setup](docs/agents.md).

## Rollout

- Track indexed recall, weak matches, and suggestion quality with representative project questions.
- Verify profile isolation, history, and graph round trips when changing the storage format.
