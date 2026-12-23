## Memory Path Resolution

**The law:** where memory, tasks and documents live is set by the active storage plugin (repo-relative), never by a path you assume. This holds for the Memory, Task and Document stores alike; Memory is the worked example. Resolve right after the Working Directory Verification pin, before the first read or write of a store, once per store per session.

### Protocol

1. **Get the path from the resolver**, not by hand: `node tools/resolve-path.js <store> <arg>` from the pinned hub root (store: `memory <agent>` | `task <project>` | `document <collection>` | `learnings <store>`; from any other directory add `--hub-root <hub root>`). It prints `{ ok, store, plugin, path }`; memory adds `shape`. The path is repo-relative. Memory's shape decides how you read and write it: see Find and Write Your Memory.

This applies to all agents (Architect, Builder, Tester, and Router) on every tier.

## Storage Plugin Contract

Storage is implemented via plugin files at
`skills/agent-foundations/storage/<name>.md`. This mirrors the
`trackers/<name>.md` convention in `ticket-lifecycle-mode` — the core skill stays
generic and never names a specific backend; implementation details live in the plugin
file. Exactly one storage plugin ships per hub, stamped at deploy time. Skills that
touch storage reference "the active storage plugin" — they never hardcode a path or
tool name.

### Plugin file location

`skills/agent-foundations/storage/<plugin-name>.md`

The specific plugin name, backing technology, and tier mapping are intentionally not
enumerated here — that detail lives entirely in the tier-specific plugin files the
deployed hub ships. The plugin file present in the deployed hub is the active one.

### Plugin resolution

Exactly one plugin ships per hub via the deploy pipeline's tier-gated copy block. No
runtime backend switching in v1 — the plugin is fixed at deploy time.

### Operations by store

Every storage plugin implements the following four stores and their operations.

#### Memory store

Used by: WAL (HOT writes), Session Start (read, plus the daily sweep), dreaming, morning-standup. This table is the plugin's operation vocabulary; the commands an agent runs for each operation, by memory shape, are in Find and Write Your Memory.

| Operation | Description |
|---|---|
| `read-memory(agent[, tier])` | Read the agent's live memory (`tier` only where the plugin keeps tiers as separate files). |
| `list-memory-agents()` | Enumerate the agents that have live memory, for tooling (e.g. the memory-index CLI) that works across all agents. |
| `write-memory-entry(agent, tier, content)` | Edit a HOT/WARM/COLD section entry. |
| `archive-memory(agent, date)` | Write the archived snapshot (dreaming end-of-cycle). |
| `compact-memory(agent, newContent)` | Rewrite a single-note memory file with compacted content. |

#### Task store

Used by: ticket-lifecycle-mode, task-automation-flow, drift tooling.

| Operation | Description |
|---|---|
| `create-task(project, id, frontmatter, body)` | Write a new task file with frontmatter and body. |
| `read-task(id)` | Read a single task file by id. |
| `list-tasks(project, stateFilter)` | List task files for a project, optionally filtered by state. |
| `update-task-fields(id, fields)` | Edit frontmatter fields (status, fail-count, verifier, etc.). |
| `transition-state(id, newState)` | Update `status:` frontmatter and, where the plugin requires it, rename the filename infix. |
| `append-task-section(id, section, content)` | Append content to a named section (e.g. `## Log`, `## QA Report`). |

#### Document store

Used by: documentation-and-adrs, planner/architecture outputs.

| Operation | Description |
|---|---|
| `create-document(collection, name, content)` | Write a document under the named collection (ADRs, reports, proposals). |
| `read-document(collection, name)` | Read a document by collection and name. |

#### Learnings store

Used by: WAL (learnings routing — `learning-log`'s five trigger types), `learning-log`
(logging and promotion), `dreaming` (the promotion sweep step in its Shared Consolidation Steps).

| Operation | Description |
|---|---|
| `write-learning-entry(store, category, content)` | Append a new entry to the named store (`LEARNINGS`, `ERRORS`, or `FEATURE_REQUESTS` — mirroring the three `.learnings/*.md` files) using the log format `learning-log` defines for that store; `category` applies to `LEARNINGS` entries only, per that skill's own category list. |
| `list-pending-learnings(store)` | Read a store's entries with `**Status**: pending` — used by `learning-log`'s Review section and by `dreaming`'s promotion-sweep step in place of a raw file read. |

Out of contract deliberately: retrieval/search (qmd's job), tracker mirroring
(tracker plugin's job, `trackers/<name>.md`).
