# Stash dependency audit and Neptune Memory decision

December 16, 2026 · Memrize [`264899c`](https://github.com/tmoreton/memrize/commit/264899c76563d72f731e714952508389290dfbab) · [Strands Stash 0.1.0](https://github.com/strands-agents/stash/tree/v0.1.0) · [Neptune Memory `90eb6b3`](https://github.com/aws/neptune-memory/tree/90eb6b39bb328af80beae78d3ffc66675fe1e18a)

**Decision** — Store Markdown and its revision history in SQLite locally. Keep DynamoDB for hosted workspaces. Leave Neptune Memory out of both deployments. See the [upgrade instructions](storage.md#upgrade-an-existing-workspace) for existing data.

## What changed

At the audited revision, local startup resolved the native Stash binary. Saving a revision wrote an external Markdown file and stored its reference in SQLite. Memrize already handled search ranking, link traversal, version checks, permissions and project prompt hooks. Hosted note storage was independent. Optional integrations attached agent tools and imported Markdown from local folders.

The replacement commits note text, history and [keyword signatures](../src/keyword-signatures.js) in one SQLite transaction. [The one-time reader](../src/local-migration.js) converts referenced files without starting a daemon. The [project hook](../public/project.py) uses the scoped MCP endpoint and refreshes relevant notes for each eligible prompt. [Markdown imports](../src/markdown-import.js) preserve previous source tracking.

## What the tests showed

The [write benchmark](../scripts/benchmark-storage.mjs) used four fresh databases per configuration on an Apple M4 running macOS and Node 24.14.1. Each run timed the first write separately, then created 100 short notes and edited each once through `Store`. Times below are milliseconds per operation, excluding HTTP. A separate [MCP benchmark](../scripts/benchmark-memory.mjs) checked 16 questions in two profiles over loopback.

| Local configuration | Create median / p95 | Edit median / p95 | Correct first MCP result | Accent checks |
| --- | ---: | ---: | ---: | ---: |
| Former server with Stash | 17.94 / 22.76 | 18.79 / 23.32 | 32/32 | 2/2 |
| Former SQLite test path with FTS5 | 0.27 / 0.32 | 0.27 / 0.33 | 32/32 | 0/2 |
| SQLite with Memrize’s keyword index | 0.86 / 1.23 | 0.90 / 1.18 | 32/32 | 2/2 |

Each native run issued one `create`, one `status` and 201 `note save` calls. The first write took 211–242 ms. Reopening the database, reading history and searching issued zero CLI calls. With the daemon stopped and the files intact, reads and Trash restoration worked. An edit with an unusable binary failed and preserved the prior revision. Opening a copy of the database alone without the adapter still showed graph nodes but could not open their text.

All three configurations passed 32 handoffs, 32 cross-profile denial checks and eight corrections with zero stale results. Median MCP search took 0.87 ms with Stash and 0.89 ms with FTS5 across 320 timed searches each. These small synthetic tests show a write cost. They do not establish a search speed advantage or predict production traffic.

FTS5 missed `Αθήνα` for `Αθηνα` and `Hồ` for `Ho`. Both matched with the retained keyword index. Median MCP search with the new storage was 0.83 ms. A synthetic two-profile workspace created with the old binary retained its exported notes, links, earlier versions, Trash and import tracking across migration and restart with the old folder disconnected.

### Release comparison

A second check alternated the deployed revision and the release candidate on the same Mac. Each version used four fresh databases, 400 measured creates, 400 edits and four runs of the MCP benchmark. The old version used its bundled binary for all tests, including the two additional question sets.

| Measurement | Previous version | Release candidate |
| --- | ---: | ---: |
| Median create | 17.53 ms | 0.93 ms |
| Median edit | 17.59 ms | 0.94 ms |
| Median of four MCP search medians | 0.85 ms | 0.84 ms |
| Median of four MCP search p95s | 1.16 ms | 1.38 ms |
| Correct first MCP results per run | 32/32 | 32/32 |
| Additional answerable questions | 48/48 | 48/48 |
| Unanswered questions with false matches | 0/24 | 0/24 |

Both versions returned the same ranked titles, passed profile isolation and handoff checks, and excluded stale results after corrections. Local writes were about 19 times faster. Search timings varied, including a higher p95 on the candidate. Hosted persistence already used DynamoDB, so the local write improvement does not predict a hosted speedup.

With identical project prompts, both hooks included the required prerequisite. Only the new hook skipped the unrelated linked note and surfaced a matching sentence near the end of a long note. It explicitly withdrew context after a miss, sensitive prompt, checkout switch, deletion, archive and revocation. These checks measured the context delivered to the agent. A client still controls its own transcript.

To measure the current implementation after `npm ci`, run the following with synthetic data.

```sh
node scripts/benchmark-storage.mjs
npm run --silent benchmark
node --test test/local-storage.test.js test/markdown-import.test.js test/project-hooks.test.js
```

## Why leave Neptune Memory out?

Neptune Memory’s strongest addition is [tracing a decision through alternatives, evidence and outcomes](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/README.md#decision-support--context-graphs). Memrize already has `decided_because`, `depends_on` and `supersedes` links. A useful next test is whether an agent can explain why a decision changed and cite the supporting notes across several links.

- **Local operation.** Neptune Memory is a Python MCP server. It supports [local episode logs](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/neptune_memory/server.py#L4273-L4322) and [Ollama embeddings](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/docs/embedding-providers.md). Its full graph requires Neptune Analytics. Setting `NEPTUNE_GRAPH_ID=local` can list tools without a graph. The [graph test container](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/README.md#testing) is unavailable publicly.
- **Hosted operation.** The [documented setup](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/docs/getting-a-graph.md) adds a graph, S3 and S3 Vectors. Memrize would need to embed the notes again because the index requires 1,024 dimensions and Memrize stores 256. In Ohio, the [AWS price list](https://aws.amazon.com/neptune/pricing/) quoted $0.48/hour for a 16 m-NCU graph without replicas (SKU `UCF5UDQZFN4UHEA3`), or **$350.40 for 730 hours** before other services.
- **Access and deletion.** [GraphSearch](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/neptune_memory/server.py#L2320-L2371) takes an optional scope filter and [GraphQuery](https://github.com/aws/neptune-memory/blob/90eb6b39bb328af80beae78d3ffc66675fe1e18a/neptune_memory/server.py#L2001-L2015) accepts raw queries. Sharing those tools directly would not enforce Memrize’s per-connection profile and file permissions. A second copy would also need revocation, deletion, restore and capture consent handling.

Reconsider a hosted graph only if representative multi-step questions expose a repeatable gap after testing Memrize’s existing links. Compare answer accuracy, evidence, latency and cost on the same synthetic cases. Keep any trial read-only, rebuildable and behind Memrize’s access checks.
