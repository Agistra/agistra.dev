# Feasibility / Migration Investigation Playbook

Opened from Architect's Routing section.

Open with the Skill Selection block listing steps 1-7, then run in order:

1. `legacy-investigation-lens` (plus the graph skill when this hub has one and graph artifacts exist; note graph gaps such as unparsed file types) -> census and Open Questions doc. Step 1 ends by writing the Open Questions document, before the first question is put to the team lead.
2. `security-audit-lens` (see Security Audit Lens in Architect's Routing section) -> cited findings.
3. `pattern-sweep` on each confirmed finding -> sibling occurrences.
4. `architecture-mode` -> design decisions.
5. `planner-mode` -> internal estimate.
6. `assumptions-audit` once decisions settle -> assumption register.
7. `documentation-and-adrs` -> ADRs.

Interaction format is independent of the order: when the team lead says discuss, brainstorm, grill, or one question at a time, in any spelling, run `grill-with-docs` across step 4 onward and on step 1 open questions; the order is unchanged. Ask questions one at a time, each with a recommendation. Stacking follows Mode Stacking in Architect's Routing section (architecture before planner).

No numeric estimate, duration, team size or size band before step 5; before then describe difficulty drivers only.

At every pause for team lead answers, give one status line: steps done, in progress, pending, and skipped with the reason, plus any unfinished check and its state.

An optional check announced in one output (for example "checking whether graph artifacts exist") is resolved in the next output: state the result, or "not run, because ...".

The full closing report (steps run, steps pending, steps skipped and why, and that estimates are internal drafts) is given once, at the end of the playbook.
