# Testing Memrize recall through Crew

Run from the Memrize repository root with Node.js 22.13+ and the Python interpreter that has Kiro Crew 0.17.1 installed. Use `npm ci` once on a fresh checkout. Substitute the actual Crew interpreter path below. The tests use only synthetic records.

```sh
CREW_PYTHON=/path/to/crew-env/bin/python
"$CREW_PYTHON" -BI integrations/kiro-crew/tests/verify.py -v
"$CREW_PYTHON" -BI integrations/kiro-crew/tests/verify.py --benchmark Integration.test_memory_benchmark
npm run benchmark -- --sqlite
```

The [Python suite](tests/verify.py) sets an isolated home under the repository's ignored `.data` directory before importing Crew. It installs the app, grants only this local app execution trust in the disposable configuration, imports synthetic service files, and exercises the v0.17.1 client and actual provider contract. The `Supervised` test starts and stops Crew's real sandboxed app process. If the machine cannot launch Crew's sandbox, run the first command with `Integration` appended for the in-process checks and report the supervisor check as unverified.

The suite covers signature verification and replay, permission and binding errors, consent withdrawal, endpoint rejection, grant checks, concurrent profile separation, project filtering, request budgets, safe errors, token expiry, Crew's augment prompt and recall evidence. Crew's own `conformance.run(write=True)` tests connect, health, context, search and read-only refusal. Its reserved scope has no notes. Separate tests send signed write requests directly because Crew can refuse writes on the client.

## Retrieval measurement

The [Node fixture](tests/fixture.mjs) seeds two in-memory SQLite profiles from the [public synthetic case set](../../public/memory-benchmark.json). Each has 16 decisions and four distractors. Identical questions have different correct answers across profiles. The fixture runs Memrize's hosted HTTP routes for the OAuth exchange and stateless MCP reads with an in-memory service grant repository. The test harness redirects the two fixed destinations to its loopback fixture only within the test process. The installed app has no test endpoint switch.

A measured call begins at Crew's async provider client and ends with validated Crew items. Each route gets one warm-up pass and ten measured passes over 32 cases. Search requests five previews. Context requests a 2,000-character budget. Every hit's UUID and text must match the selected profile. The first result must match the expected note ID. Character counts include the title, body or preview and Crew's bullet punctuation. Percentiles use nearest rank.

### Local run on 2026-12-30

Apple silicon, macOS, Crew 0.17.1, Python 3.12.13, Node.js 22.23.2. Both routes passed all 32 distinct cases. Repetition measures timing and consistency.

| Signed call | Correct first | All hits in profile | Latency p50 / p95 | Returned characters p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Context | 320/320 | 320/320 | 2.02 / 3.26 ms | 51 / 109 |
| Search | 320/320 | 320/320 | 1.92 / 2.89 ms | 51 / 109 |

The independent repository benchmark (`npm run benchmark -- --sqlite`) also scored 32/32 first results and 32/32 cross-profile denials. It picked up all eight replacements with zero stale results. Its writes and exact handoff checks are performed by the benchmark's own clients.

## Limits

- These timings cover a warm local process and loopback HTTP. They exclude public TLS, hosted database and embedding latency, cold starts, production traffic, model generation and answer grading. The fixture uses SQLite keyword ranking. Results do not establish hosted recall quality or a speedup over built-in Crew memory.
- The benchmark scores the provider's results. The final prompt and recall tool may have less room after Crew includes its own memories. The separate rendering checks confirm that both sources can appear together.
- Crew's native provider benchmark needs an ingestion path to populate disposable stores. This read-only app declares no ingestion, scratch, reset or historical replay capability and refuses benchmark scopes. Use the synthetic fixture above. Never map a benchmark store to a real profile.
- Test execution does not contact a live account. Local readiness and conformance cannot prove that a particular hosted connection is active. See [owner verification](README.md#verify-and-disconnect) for that step.
