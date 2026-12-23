## Why this is mandatory, not optional

`assumptions-audit` already exists for pre-flight scope review, and it is explicitly optional —
Architect judges when a plan's ambiguity warrants it. This skill is different in kind: it fires
*after* a defect or finding is already confirmed (via RBR or an audit, investigation, scan, or review), not before a plan is finalized, and it is not
optional. The reasoning: an optional step only fires when the agent remembers to reach for it —
which is precisely when it is *not* needed, because the moment a root cause is confirmed is also
the moment attention is narrowest (fixed on the one reported case) and momentum is highest (toward
closing the finding, not widening it). Making the sweep mandatory removes the dependency on
remembering.

**A concrete incident that produced this skill:** an agent confirmed one real gap in a file and
fixed it. The same investigation separately found that a second location in that same file had the
identical gap, and fixed that too. But a third instance of the exact same shape existed in a
different file entirely, and it was never checked, because the investigation stopped once two
instances were found in the original file rather than asking "where else does this shape of gap
live?" It only surfaced because someone else asked a pointed question after the fact. A mandatory
sweep at the time of the original finding would have caught it without needing that prompt.

## Non-goals

- This is not a license to redesign or refactor the family you searched — fixing the found
  instances of the *same* defect shape, not unrelated issues noticed along the way.
- This is not `assumptions-audit` — that interrogates a single finished plan for what it silently
  assumes, before handoff. This sweeps a *confirmed* defect's blast radius across a family of
  similar cases, after root-causing, and is mandatory rather than judged case-by-case.
- Do not let the sweep become the reason a fix ships late. If the family is large and the sweep
  itself would take meaningfully longer than the original fix, timebox it, state what was and
  wasn't covered, and say so explicitly rather than silently truncating the search.
