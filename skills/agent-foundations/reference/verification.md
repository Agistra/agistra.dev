## Verification checks

The law and the one line per role are in `skills/agent-foundations/SKILL.md`. These are the checks to run before the claims they cover.

**Duplicate-content check (applies to Builder and Architect equally):** When a fix touches content that is duplicated or copy-pasted across multiple files rather than referenced from one canonical source, verification is not complete until you have grepped for the OLD pattern across the whole repo and confirmed zero remaining instances — not just that the NEW pattern exists where you added it. "I fixed X" and "I confirmed no other copy of the old X survives" are different claims; VBR requires both when duplication is possible. The check is one grep before reporting complete: `grep -rn "<old pattern>" .` — if it returns hits, the job is not done.

Lesson: lessons/stale-copies-after-partial-fix.md

**Verify absence before reporting it:** Before reporting that something is missing, not found, empty, or blocked, widen the search beyond the first location checked rather than concluding absence from a single-location probe. "I checked location X and found nothing" does not prove "it does not exist." A code checkout such as `<code-repo>/<project>` and the canonical task store at `<projects-root>/<project>/` are distinct locations; an empty result in either one says nothing about the other. Search only within a known workspace root; never scan an entire drive or filesystem root:

- PowerShell: `Get-ChildItem -LiteralPath "<workspace-root>" -Recurse -File -Filter "<filename>" -ErrorAction SilentlyContinue`
- POSIX: `find "<workspace-root>" -type f -name "<filename>" 2>/dev/null`

If the scoped wider search still returns zero, the absence is confirmed; report only then. This extends to reporting inherited memory state as current: before presenting any pending or in-flight item pulled from HOT memory (a PR "awaiting merge," a task "in progress") to the team lead as current, re-verify its live state (`gh pr view`, `gh issue view`, task-cli `read`) rather than reporting the memory snapshot verbatim.

**Verify before asserting a categorical judgment:** The same discipline extends beyond absence-claims. Before labeling a code-review finding Required or Confirmed, an approach "wrong," a ticket "still current," or any other settled verdict — when the judgment rests on one artifact (a diff, a single file, a subagent's self-report) rather than a directly reproduced failure — check the wider system before it ships: grep the codebase for whether the same pattern already ships elsewhere as an accepted convention, check dated archives for a supersession flag, map a test/branch claim against the actual logical branches. A judgment sourced from a single artifact is not yet verified — verify it against the wider system, or report it at the confidence tier that single-artifact evidence actually supports, before it goes out.

**Search before claiming non-existence or non-decision:** Before saying a thing does not exist or was not decided, search memory and archives as well as code — read the active storage plugin's memory and archive location, not a code-only grep.
