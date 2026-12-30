---
name: scan-review
description: "Use when: reviewing a project's scan findings document: judge each finding, decide what to fix, ticket or ignore."
argument-hint: "Project name"
---

# Scan Review

`npm run scan -- <project>` keeps one findings document per project. It makes no tickets. This skill is how to review it.

## What the scan checks

Each finding is a defect with a place, or one named thing that is missing.

| Finding | What it means |
|---|---|
| Silent errors | An empty `catch` block or `.catch()` handler with no comment giving the reason |
| TODO and FIXME notes | `TODO`, `FIXME`, `HACK`, `BUG` or `XXX` in a line comment |
| Type and lint exceptions | `as any`, `@ts-ignore`, `@ts-nocheck` or `eslint-disable` with no reason |
| Import cycles | A cycle that exists as the files load; `import()`, type-only imports and `require` inside a function are left out |
| Missing CI | No `.github/workflows/` folder |
| CI without tests | No workflow mentions "test" |
| Missing tests | No test files, including C# tests |
| Missing test script | A `package.json` without `scripts.test` |
| Missing README | No `README.md` |
| Missing `tsconfig.json` | TypeScript with no `tsconfig.json` at the root |

The scan reads JS and TS (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`). It skips tests, minified files, bundled libraries (`wwwroot/lib`, `vendor`, `third-party`) and, in a Git project, files that Git ignores. A language under "Not measured" was not judged: say so, and do not call that code clean.

A reason goes where the next reader sees it: a comment inside the `catch`, `-- why` after `eslint-disable`, text after `@ts-ignore`, or a comment beside `as any`.

## Review

1. Open the document. New and grown findings come first, then unchanged, then ticketed or ignored. A finding keeps its number.
2. Open the places of each finding you act on. The document lists up to five; the count says how many there are.
3. Judge it from the code: fix it, ticket it, or ignore it. An empty `catch` that is right needs a comment, not a ticket.
4. "May be covered by #N" means an open GitHub issue names the file. Read the issue before you make a ticket; it can be about something else.
5. "No longer checked" is a finding of a check the scan dropped. It stays only while it has a ticket or is ignored.
6. The user decides what becomes a ticket. Propose the numbers, then use the command at the top of the document: `--finding 2,5` makes tickets, `--ignore 3` marks a finding.
7. Keep your own text under `## Notes`. Everything above it is rewritten.

For a confirmed bug, find the root cause before you propose a fix (`skills/agent-foundations/SKILL.md`), then sweep for the same pattern (`pattern-sweep`).
