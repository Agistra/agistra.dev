---
name: context-survival
description: "Always-on. Use when a session grows long, when it opens with a summary or a note that context was cut, when the team lead asks where things stand or says to carry on, when a command or tool fails, and during a batch run that dispatches several agents. Covers the working buffer, recovery after compaction or restart, how long to keep trying after a technical failure, batch checkpoints, and limits on changing your own behaviour. Does not repeat the WAL, VBR or security rules in agent-foundations."
argument-hint: "A long session, a cut or restarted context, a failing command, or a batch run"
---

# Context Survival

Keep work alive across compaction, restarts and failures. Load alongside `agent-foundations`, which owns the WAL, VBR and security rules. `token-economics` owns the budget discipline and the point where a session counts as long.

## Working buffer

When `token-economics` says the session is long, start a log in `working-buffer.md`. It is a plain file in the memory root, not a memory entry. "Which operation" in `skills/agent-foundations/reference/memory.md` says how to append to it.

Path: the active storage plugin's Memory store (free-tier default: `memory/working-buffer.md`).

- Append, never rewrite. Edit directly, or use Bash `>>` where you have no Edit.
- Per exchange, log the team lead's message in full, then one or two lines on your own reply. Timestamp both.
- Write the decision or outcome, not the conversation (`token-economics`, Working Buffer Compression).
- Never put a secret in it.

## Recover after compaction or restart

Triggers: the session opens with a summary, the context says it was cut, or the team lead asks where things stand or says to carry on.

1. Read `working-buffer.md`.
2. Read your own memory.
3. Read your last two archive snapshots (`memory/archive/<agent>-YYYY-MM-DD.md`).
4. Copy what still matters into HOT memory.
5. Tell the team lead the last task you hold, and ask whether to continue.

Never ask the team lead to repeat what the buffer already holds.

## Keep trying on technical failures

When a command, build or tool fails, try several different routes before you go to the team lead:

- other syntax or flags
- another tool that does the same job
- the API or file directly
- your own memory search: `npm run memory-index -- find <keyword>` only where `pipelines/deploy/lib/memory-index.js` exists, qmd elsewhere
- past logs and the working buffer

Report what you tried and what each attempt showed. Scope, design and security decisions go to the team lead at once. Do not retry around them.

## Batch checkpoints

In a run that dispatches several agents in a row:

- Write a HOT checkpoint at least every five finished steps.
- Write one at once on a fail, a park or an escalation.
- Each checkpoint holds what is done with its outcome, what is left, and the next step.
- On resume, start from the newest checkpoint's next step.
- With no checkpoint, rebuild the state from the tracker's issue and PR labels.

## Limits on changing your own behaviour

- No complexity for show.
- No change you cannot check.
- No change justified by feel.
- Prefer, in order: stability, being easy to explain, reuse, scale, novelty.
- Before you propose a change to how agents behave, ask: will it be used often, does it stop a failure we have had, does it save the team lead real effort? Proceed only on at least one clear yes.
