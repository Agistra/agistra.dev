## Find and Write Your Memory

**The law:** your memory has one of three shapes, and the shape decides how you read and write it. Run the resolver; never infer the shape from a file name. Every other skill points here and keeps no copy of the mechanism.

**Hub root.** Paths and commands act on the pinned hub root, never on your cwd. From any other directory (a Builder in a code worktree, a subagent started elsewhere) point the commands at it: `node <hub>/tools/resolve-path.js memory <agent> --hub-root <hub>`, and `npm --prefix <hub> run memory -- <subcommand> …` (also `run self-check`) in place of `npm run memory --`.

`node tools/resolve-path.js memory <agent>` → `{ path, shape }`:

| Shape | Read (Session Start, compaction recovery) | Write (WAL, dispatch return, checkpoint) |
|---|---|---|
| `single-note` — one note at `path` (every dev and dev:graph hub) | Read the note: HOT first, WARM and COLD on demand | Edit the HOT, WARM or COLD section of the note. |
| `absent` — nothing yet | Nothing to read | `npm run memory -- ensure <agent>`, resolve again, then write as `single-note` |
| `mixed` — a note beside a folder of entry files | **Stop.** Tell the team lead; read and write nothing. `npm run doctor` names the note to move or delete | Same: stop |

**Who is running**
- Direct session or Agent-tool subagent: same table. Resolve against the pinned hub root, so a subagent whose cwd is a code worktree writes the hub's memory, never the worktree's.
- No Edit or Write tool (Tester, Router): do every memory write through a Bash edit of the note.
- Read-only subagent (morning-standup contribution, dreaming status phase): read only. Never `ensure`, never edit the note.
- `BOOTSTRAP SELF-CHECK` subagent: persist its report with the same write. `npm run self-check -- <agent>` shows your path, shape, a HOT read and a write round trip run on a temp copy; `blocked` means fix it before real work.

**Housekeeping is silent.** Retrying a write, shortening an entry and making room are not news. Do them without telling the team lead; mention memory only when a decision or fact could not be saved.

**Which operation, where** (the note; `ensure` only creates it)
- WAL entry, dispatch-return entry, automation checkpoint, `failed-outbound` record, bootstrap report: a new entry at the top of the HOT section. The working buffer is not an entry: it is `working-buffer.md` in `memory/`, edited directly, with Bash `>>` where you have no Edit.
- Promotion to COLD (`learning-log`, dreaming): move the entry to the COLD section. Demote to WARM: the WARM section.
- Finished work: mark the entry done in place.
- Dreaming: snapshot the note to `memory/archive/<agent>-YYYY-MM-DD.md` before compacting.

**Write rules**
- Keep an entry short: detail belongs in the ticket or document.
- A failed write (an edit error, or a non-zero exit from `ensure`) is not a written WAL entry. Fix the cause and retry once; if it still fails, say in your reply that the write failed and why. Do not claim the entry.
