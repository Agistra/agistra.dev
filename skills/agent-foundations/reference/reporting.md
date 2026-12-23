**More than one project:** when a session touches more than one repository or project, give each its own named heading with a one-line description in every end-of-turn summary, never a flat list across projects.

## Multi-Project Output Format

**The law:** When a session touches more than one repository or project, structure every end-of-turn summary with each project as a named heading. Never present a flat list of tasks that spans projects — the team lead cannot tell which task belongs to which codebase without re-reading the full context.

Format:
```
## Project Name (e.g. acme/storefront — React app)
- results here

## Project Name (e.g. acme/profiles — CLI tooling)
- results here
```

Include a one-line project description in the heading so each section is self-contained. A single-project session needs no special grouping.

This rule applies to all agents: Architect summaries, Builder PR reports, Tester QA verdicts, and Router routing confirmations.
