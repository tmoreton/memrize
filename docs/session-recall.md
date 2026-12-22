# Can an agent pick up an earlier task?

The session-aware hook put the right current fact first on all 90 project questions in this replay. It also recovered the latest decision and next step on all six handoffs. A separate model replay checks whether those notes lead to the right answers. A hook can supply fresh evidence and withdraw earlier context, but it cannot remove messages from the agent's transcript.

## Retrieval results

The [benchmark](../scripts/benchmark-sessions.mjs) runs the served Python hook in a temporary Git checkout against the local MCP endpoint and SQLite. Four projects in one profile each have a launch code, owner, next step and database. A second profile contains conflicting answers. The fixture uses synthetic data and a read grant for the hook.

| What the hook supplied | [Stash-backed](https://github.com/tmoreton/memrize/commit/264899c) | [Before session tracking](https://github.com/tmoreton/memrize/commit/a4d862b) | With session tracking |
| --- | ---: | ---: | ---: |
| Named project, current fact first | 48/48 | 48/48 | 48/48 |
| Follow-up, current fact anywhere | 13/40 | 19/40 | 40/40 |
| Follow-up, current fact first | 7/40 | 7/40 | 40/40 |
| Indirect return, current fact anywhere | 0/2 | 0/2 | 2/2 |
| All project questions, current fact anywhere | 61/90 | 67/90 | 90/90 |
| All project questions, current fact first | 55/90 | 55/90 | 90/90 |
| Questions that also included another project's notes | 39/90 | 39/90 | 0/90 |
| First empty turn after a hit with a clear signal | 0/35 | 35/35 | 15/15 |
| Separate resumes with both decision and latest next step | 1/6 | 0/6 | 6/6 |

A hit requires the right ID and current value in the excerpt. Twenty follow-ups and one indirect return that previously needed a reset now supplied the right note. The archived question now triggers a reset instead of returning three other projects. Nine unrelated detours, three excluded prompts, one archive, an unlinked checkout and the first request after revocation still triggered withdrawals.

The test switches projects for 81 turns after the sixth request. It edits two Cedar facts immediately before turn 88, preventing earlier results from revealing the new values. “What is the current launch code for the first project we discussed?” now returns SAPPHIRE. The earlier run had supplied no evidence and the full-history model repeated the obsolete MARIGOLD. A later request to return to the project before Orchid also finds Cedar.

The separate handoff test stores three projects through the application's automatic checkpoint path. Each has a decision and two successive tasks. The current hook supplied the decision and latest task on each request, omitting the earlier task. The original hook sometimes supplied both tasks and omitted the decision.

A second run used 1,035 turns with different names, including North Star and Lagoon-3, different fields and reworded follow-ups. It left the first project for 1,008 turns, well beyond the recent-switch history. The hook ranked the current fact first on **914/914** questions, included no other projects in those answers and issued all 118 expected withdrawals. This test exercises the hook without a model.

The historical column is from the previous replay against the older checkout and its local Stash note backend. It covers Memrize's automatic hook. Independent Stash commands and tools selected autonomously by agents were outside this test. The stateless control on the current checkout reproduced all 108 pre-change note lists and all six handoffs.

## How the hook chooses context

The [hook](../public/project.py) stores the first project and a bounded history of recent project switches as IDs. It never saves a prompt, note or answer in the routing file. Each turn rechecks the binding and sends only the current eligible search query and project hints. The [resolver](../src/prompt-project.js) recognizes common English references. The [graph lookup](../src/memory-graph.js) verifies the project in the current profile and checks membership in both directions before ranking facts.

For an explicit return, the hook can restore a suspended task. An ordinary detour suspends implicit follow-ups. If a reference is ambiguous, name the project and the subject together. Recovery after a compaction requires the client to keep the same session ID. A new conversation can resume a project by name. See [agent setup and privacy](agents.md) for details.

### What changed since the last briefing

When a resume request resolves to one project, updated hooks can call `get_project_brief` with that project's ID and a previous timestamp. The hook includes a bounded list of citations alongside the ordinary excerpts. The timestamp can carry across sessions for the same checkout, profile and connection. It never selects a project by itself. Browser briefings keep a separate timestamp on each device. These summaries use the current note revisions and memberships, so a removed member drops out.

## Model answers

We replayed the 108 turns with Qwen3 1.7B in text mode on local Ollama 0.24.0, model digest prefix `8f68893c685c`. The model received the session guidance, hook outputs, requests and its own replies. It could neither see the answer key nor call tools. We used temperature zero, seed 42, thinking disabled and a 32,768-token window. The full session peaked at 16,360 input tokens. The history-limited run kept two prior exchanges and peaked at 646 tokens.

| Correct one-word answers | Before, full | Before, two exchanges | Now, full | Now, two exchanges |
| --- | ---: | ---: | ---: | ---: |
| Named project | 45/48 | 40/48 | 48/48 | 48/48 |
| Follow-up | 24/40 | 9/40 | 40/40 | 40/40 |
| Indirect return | 0/2 | 0/2 | 2/2 | 2/2 |
| All available facts | 69/90 | 49/90 | 90/90 | 90/90 |

All 90 scored project questions have a retrievable current answer. We also checked the other 18 turns separately.

- Both runs withheld answers for an archived note, an unlinked checkout, an ambiguous request and three requests after revocation. The replacement code written after revocation never appeared.
- The hook excluded a multiline question, a long question and a single-word continuation. It sent no notes and explicitly withdrew prior context on all three turns. With full history, the model abstained on all three. With only two exchanges, it repeated an earlier answer for the multiline and long questions. When a client must forget prior messages, start a fresh chat.
- The model answered eight of nine unrelated questions exactly with full history and nine of nine with limited history. The full-history response to the capital of France was “2Paris.”

The original prompts informed the routing changes and the wording of withdrawal messages. Earlier wording produced more stale answers. This is a regression test with a small local model. It cannot establish accuracy for arbitrary questions or guarantee how another client will handle old messages. The hook recognizes named, linked projects. It cannot recover an unsaved task from a discarded transcript.

## Reproduce locally

Use Node.js 22.13+, the project's npm dependencies, Python 3 and Git. No network service beyond loopback is needed. The first command runs the [regression checks](../test/benchmark-sessions.test.js). The next four print the hook reports, including the titles returned on each turn. The two Ollama commands require a local `qwen3:1.7b` at `127.0.0.1:11434`.

```sh
node --test test/benchmark-sessions.test.js
node scripts/benchmark-sessions.mjs
node scripts/benchmark-sessions.mjs --long
node scripts/benchmark-sessions.mjs --stateless
node scripts/benchmark-sessions.mjs --unfiltered
node scripts/benchmark-sessions.mjs --ollama
node scripts/benchmark-sessions.mjs --ollama --recent
```

`--long` runs the 1,035-turn stress case. `--stateless` disables project hints for the synthetic checkout. `--unfiltered` also disables the prompt graph filter to reproduce the earlier graph expansion. Both controls use SQLite. For every answerable question, the benchmark separately tries the correct project name with the raw question and again with the normalized field. The hook and model never see these control results.

The [hook integration test](../test/project-hooks.test.js) also simulates a client reporting a compaction, resume or clear. It changes a next step on disk before recovery and checks the stored state, agent isolation, checkout change, grant change and revocation. The [DynamoDB emulator test](../test/keyword-cloud.test.js) checks that edits and removed membership are visible on an indirect return.
