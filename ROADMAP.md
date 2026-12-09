# memrize.ai

The local release uses native Strands Stash notes. The hosted release uses DynamoDB for current bodies, history and profile-scoped vector search. The dashboard retains profile-scoped access, versioned edits, import and export. Skills use the same bundle format locally and on S3. See [storage and costs](docs/storage.md) and [agent setup](docs/agents.md).

## Rollout

- Validate a hosted pilot with the new release, including publication lag, semantic recall, and recovery from a retried write.
- Export each existing profile and verify its record count, history, and agent permissions before retiring its previous release.
