---
name: learning-log
description: "Always-on. Use in the same write as the WAL entry when the team lead corrects you, a command or tool fails unexpectedly, someone asks for a capability that does not exist, something you knew proves wrong or out of date, or you find a better way to do a repeated task. Logs it to the errors, feature-requests or learnings store, counts repeats, resolves entries, and promotes a pattern that keeps coming back. Also use to review pending entries."
argument-hint: "The correction, failure, missing capability, wrong knowledge or better method, or an entry id"
---

# Learning Log

Turn corrections and failures into entries that survive the session. `agent-foundations` sends a matching trigger here from the WAL step, so you never decide separately to load this.

## Triggers and stores

| Trigger | Store | Id prefix |
|---|---|---|
| A command, build or tool failed unexpectedly | `errors` | `ERR` |
| Someone asked for something that does not exist | `feature-requests` | `FEAT` |
| The team lead corrected you | `learnings`, category `correction` | `LRN` |
| Knowledge you held was wrong or out of date | `learnings`, category `knowledge_gap` | `LRN` |
| You found a better way to do a repeated task | `learnings`, category `best_practice` | `LRN` |

Log in the same write as the WAL entry, before you reply. Not later.

## Where entries go

Keep the same three stores as markdown files in `.learnings/` at the project root: `LEARNINGS.md`, `ERRORS.md`, `FEATURE_REQUESTS.md`. Create the folder and a file on first use. Never overwrite a file: append. When the active storage plugin has learnings operations, use those instead (Memory Path Resolution, `skills/agent-foundations/reference/stores.md`).

## Entry contents

Every entry starts `## [PREFIX-YYYYMMDD-NNN] <heading>` (for example `LRN-20261101-001`, numbered per day), then:

- Header lines: `**Logged**:` (UTC timestamp), `**Priority**:`, `**Status**:` (new entries start `pending`) and `**Area**:`.
- Priority runs low, medium, high, critical. Area is one of frontend, backend, infra, tests, docs, config.
- Learnings: sections `Summary`, `Details`, `Suggested Action`. Metadata: `Agent`, `Source` (conversation, error or user_feedback), `Related Files`, `Tags`, `See Also`.
- Errors: sections `Summary`, `Error`, `Context` (the command and its inputs), `Suggested Fix`. Metadata: `Reproducible` (yes, no or unknown), `Related Files`.
- Feature requests: sections `Requested Capability`, `User Context` (why it was wanted), `Complexity Estimate` (simple, medium or complex), `Suggested Implementation`.
- All stores: optional `Pattern-Key`, `Recurrence-Count`, and `Seen` (`<date> <task>` records separated by `;`).
- Close each entry with a `---` line.


## No secrets

Never log a token, key, environment value, or raw output that may hold one. Summarise or redact.

Plain files have no secret check, so be strict.

## Repeats

Before you add, look for the same pattern key or the same keywords.

- A duplicate raises `Recurrence-Count`, records the date and task in `Seen`, and links the entries under `See Also`.
- A pattern that keeps coming back is a sign a ticket is needed. Say so to the team lead.


## Resolve

An entry is `pending` until someone works it, then `in_progress`, then `resolved`. `wont_fix` closes one that will not be done. `promoted` marks one that moved to a durable home. A resolution records the time, the commit or PR, and a short note. A promotion records its destination.

## Promote

A learning that keeps coming back moves somewhere durable. The threshold: three occurrences across at least two tasks within 30 days, counted from each entry's `Seen` records.


| Entry | Target |
|---|---|
| A fact or convention | Your COLD memory |
| A better way of working you found yourself | Propose it to the team lead as a candidate; Architect turns an approved one into a ticket. Never written by an agent directly |
| A rule from the team lead, or one they approved | The Rules store, only as a proposed candidate. Never write it without the team lead's OK |

Never promote to an adapter's own memory folder. Mark the entry `promoted` with where it went, only when it went into your own memory. A proposed candidate stays as it is until the team lead answers.

## Review

Review pending entries before a big task, after a feature lands, and about weekly in busy periods. Resolve what is fixed, promote what recurs, close what will not be done as `wont_fix`.
