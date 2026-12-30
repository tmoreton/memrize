# What Memrize can learn from Kiro Crew

December 30, 2026 · [Kiro Crew source at 3babd29](https://github.com/kirodotdev/KiroCrew/tree/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e) · Memrize baseline `af26c8a`

[Kiro Crew](https://kiro.dev/crew/) gives each bot its own memory. Its [memory design](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/docs/system-specs/modules/memory-skills-hooks.md) describes both legacy stores and a newer SQLite store per member. The newer design tracks source turns and revisions alongside learned facts, rules and episodes. Memrize users can deliberately share one profile across agents. We kept that boundary and adopted two ideas that work within it.

Kiro [prioritizes rules people teach directly](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_rule_authority.py) over quoted or inferred rules. Its [recall code](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_recall.py) limits how much evidence enters a model request. Memrize already checks quotes and returns a bounded set of current project records. We found gaps at both ends of that process.

## Check who supplied a statement

Kiro’s [origin checks](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_origin_gate.py) distinguish human input from agent relays and automation. Its [personal fact check](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_fact_origin_gate.py) can withhold preferences when nobody spoke in the source span. A model can quote a sentence perfectly and still attribute it to the wrong person.

Memrize checks the source **before extraction** in the [shared transcript reader](../public/history-read.js). [Codex session metadata](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs) can identify a whole background session, including earlier turns. [Claude origin labels](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/types.py) apply to individual messages. An excluded Claude turn also withholds its replies and file references until the next eligible prompt. This covers the native helper, manual sync, dashboard JSONL import and JSONL archive replay.

Older transcripts often omit origin information. They retain existing privacy and content checks. Plain text, already-saved messages and direct MCP submissions may lack the original metadata. The change leaves existing saves alone. Installed helpers keep their bundled reader until a new setup installs the update.

## Give each distinct decision a place

Kiro [groups repeated lessons](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_lesson_fold.py) before allocating limited prompt space. Memrize [project briefings](../src/projects.js) now compare the full title, kind and body within the current project. The newest exact copy represents the group. Decisions, next steps and recent notes each have three slots. Conflicts, change history, search and the complete member list keep their individual records.

We skipped similarity-based grouping. Two release rules can share their entire preview and differ by a single “never” at the end. An exact comparison is cheap, keeps both rules and requires no model call.

## What stays as it is

- Kiro can [reopen pinned memories after compaction](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/pinned_memory.py). The [Memrize project hook](session-recall.md) already rechecks current, authorized records by ID when resuming. A second list of pins would add setup work.
- Kiro’s optional [offline proposal pass](https://github.com/kirodotdev/KiroCrew/blob/3babd294ba4116d2fe6ceccfedf66ef12ca9ce2e/src/kiro_crew/memory_dream.py) can create a list for owner approval. Memrize already runs a bounded Organizer and keeps uncertain proposals optional. Adding a second queue would work against the [dashboard goal](dashboard-audit.md).

## Synthetic checks

| Case | Before | After |
| --- | --- | --- |
| Three Codex background sessions and two Claude relays containing explicit preference sentences | 5 preference candidates | 0 |
| One ordinary prompt in each client | 2 preference candidates | 2 |
| Five project records, with three identical newest decisions | 1 distinct decision in 3 slots | 3 distinct decisions, all 5 records browsable |

The capture comparison measures the parser and candidate extractor. It does not estimate how often these cases occur in real accounts. Run `node --test test/history-read.test.js test/agent-native-approval.test.js test/history-sync.test.js test/organizer-history.test.js test/projects.test.js` to exercise the relevant paths.
