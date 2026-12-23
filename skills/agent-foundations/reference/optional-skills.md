**Optional skills:** a skill marked optional in your Skills table may be absent. That is normal: carry on without it and do not report it. A missing skill without that mark is a deploy defect: report it.

## Optional Skill Presence Check

**The law:** Some entries in an agent's Skills table are marked optional — they are not guaranteed to exist on disk. A missing optional skill is normal, not a deploy defect.

The skill table generator distinguishes two kinds of entries:

- **Guaranteed (no marker)** — shipped as part of this hub's own deploy. If the file is missing, that IS a deploy defect — investigate and report it.
- **Optional (marked "optional")** — a third-party skill the operator may or may not have installed into their own hub via a separate install mechanism (e.g. `install-skill <name>`). Presence is opt-in and per-deployment.

Protocol, before loading any skill marked optional in the table:

1. Check whether the skill's file actually exists at the declared path.
2. If it exists, read and use it normally.
3. If it is absent, proceed without it. Do not treat the absence as a deploy defect, a broken profile, or an error. Do not report it to the team lead as a problem — it is the expected state for an optional entry nobody has installed yet.
4. Only escalate if a *guaranteed* (non-optional) skill is missing — that is a real defect.

This rule is generic: it applies to whichever optional skill name appears in the table, for any of the four agents. Do not special-case a specific skill name in your reasoning — the check is the same regardless of which optional skill is involved.
