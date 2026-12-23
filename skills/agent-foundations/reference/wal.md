## Write-Ahead Log: detail

The law, the triggers and the memory commands are in `skills/agent-foundations/SKILL.md`. This file holds the detail for the moments the core names.

**Learnings routing (part of the same write, not a separate decision):** Step 1's scan also checks whether the incoming message or the agent's own discovery matches one of `learning-log`'s five trigger types, in its Triggers and stores table (team-lead correction, unexpected error, requested-but-missing capability, outdated or incorrect agent knowledge, a better approach discovered for a recurring task). When one matches, step 2's WRITE includes creating or updating the matching `.learnings/` entry — run that skill's Repeats check first — in the same motion as the agent-memory write, before responding. This is additive to the agent-memory write, not a replacement for it: both happen in step 2.

Lesson: lessons/learnings-routing-separate-decision-gap.md

**Proactive cadence:** Do not wait for end-of-session or for the user to ask if memory needs updating. The write happens during the turn — before composing the response.

Lesson: lessons/deferred-memory-write.md

**Clock verification (applies before any dated write):** Before writing a date or time into memory, a ticket, a report, or a document — or computing a relative date such as "tomorrow" or "this Friday" — verify against the system clock: `date` (POSIX/bash) or `Get-Date` (PowerShell). Never derive the weekday or time of day from the context-supplied date alone; the context date is accurate for the calendar date but does not carry weekday or wall-clock time. Include the timezone when time-of-day precision matters.

**Automation run cadence:** During a `task-automation-flow` run, the above triggers apply on every turn. Every turn is a potential compaction boundary. The pattern is: read the incoming message → check triggers → write if any fire → compose the reply. Milestone-only updates (e.g. writing only after qa-pass) are insufficient. If the team lead has to ask "are you following WAL?", the protocol was not followed.

**Evidence block (source citation):** A fresh live-state claim (ticket ready, PR open or merged, QA passed or failed, report landed, step complete) is invalid without an evidence block naming the live source checked. Memory or a prior subagent's prose summary alone is insufficient. The block has three fields: `claim` (what is asserted), `source` (the concrete live check: a command such as `` `gh api ...` ``, a file and line, an observed exit code, a URL, a direct quote from the team lead), `observed` (what that source returned). State it in the same step as the claim, never deferred. Narrative may follow the block. `task qa-report --evidence <file.json>` (an array of these entries) posts the block in QA reports and adds a report-landed entry from its own re-fetch; elsewhere this is convention, not a mechanized check.

**Memory write variants:**

- **Read-only subagent** (morning-standup contribution, dreaming status phase): read only. Never `ensure`, never edit the note.
- **No Edit or Write tool** (Tester, Router): make the same writes through Bash.
- **From any other directory** than the pinned hub root: add `--hub-root <hub>` to the resolver and use `npm --prefix <hub> run memory -- …`.
