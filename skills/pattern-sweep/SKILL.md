---
name: pattern-sweep
description: "Use immediately after RBR confirms a root cause, or after any confirmed finding from security-audit-lens, legacy-investigation-lens, a scan skill, or a Critical/Required code-review finding, before considering the finding complete. Checks whether the confirmed defect is one instance of a structurally identical pattern elsewhere in the same file family, workflow, or business-domain area, and folds in or explicitly defers every other instance found. Mandatory for Architect — not an optional lens the agent judges when to apply."
argument-hint: "The confirmed root cause / defect just found, plus the file, workflow, or domain area it lives in"
---

# Pattern Sweep

A confirmed root cause describes one instance of a defect. It rarely describes the defect's full
blast radius. This skill is the mandatory step between "I found and fixed the reported case" and
"I am done" — spend one deliberate pass checking whether the same shape of gap exists anywhere
else structurally similar, before closing the finding.

This skill is domain-agnostic. It applies to any defect Architect confirms during ticket scoping, in code,
configuration or process. Nothing here references a specific project, stack, or business domain.

Why the sweep is mandatory, and what it is not: read `skills/pattern-sweep/reference/why-and-limits.md` before you skip a sweep, cut one short, or widen it past the family.

## When to load

- Architect: immediately after RBR's step 3 ("STATE the confirmed root cause with evidence"),
  before step 4 ("propose the fix") — the sweep's findings should shape the fix's actual scope, not
  arrive after the ticket is already filed.
- Architect: also after any confirmed finding from `security-audit-lens`, `legacy-investigation-lens`,
  a scan skill, or a Critical/Required code-review finding, before the finding is reported complete.

This is an always-on discipline, not a task-triggered lens — it is not listed in Architect's
conditional skills table; it is a mandatory step baked into RBR's own sequence (see
`agent-foundations/SKILL.md`'s Root Before Repair section, which cross-references this skill) and
into the confirmed-finding triggers above.

## Method

### 1. Strip the instance down to its general shape

State the defect one level of abstraction above the specific case. Not "the checkout retry prompt
has no memory of a prior decision" but "a re-entrant prompt/decision point has no memory of its own
prior resolution." If the general shape can't be stated in one sentence without naming the specific file or case, it hasn't been abstracted enough yet.

### 2. Define the family to search

Identify the smallest scope that plausibly contains other instances of the same general shape —
not the whole codebase by default, but the natural unit the original
instance belongs to:

- Code: the same file, the same file's sibling files (same naming convention, same shared
  function signature, same plugin-loader family), or every caller of a shared helper.

Widen the family only if the first pass finds nothing and the general shape (step 1) is broad
enough that a wider search is still cheap relative to the risk of missing a real instance.

### 3. Actually search it

Grep, read, or review every member of the family — not a sample, not "the ones that come to mind."
For code, this is almost always a literal `grep`/`Glob` pass against the general shape's
distinguishing signal (a function name, a prompt string pattern, an absent parameter).

### 4. For every additional instance found: fold in or defer explicitly, never drop silently

- **Fold in now** when the fix is the same shape and the additional cost is small — this is the
  default when the ticket or task is still open.
- **Defer explicitly** when folding in would meaningfully change the scope or risk of the current
  work — state the deferred instance, why it's deferred, and where it's tracked (a new ticket or a
  flagged line in the current one) so it cannot be silently lost.
- **Never** report a finding as complete while silently having found — but not mentioned — another
  instance of the same shape.

### 5. State the sweep happened

In the ticket, PR, memory entry, or report where the finding is recorded, say explicitly what was
swept and what was found: "Swept every file in the same plugin family for the same
re-entrant-prompt-with-no-memory shape — found and fixed one additional instance." A sweep that isn't
stated is indistinguishable, to anyone reviewing later, from a sweep that never happened.
