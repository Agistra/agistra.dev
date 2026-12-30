## Working Directory Verification

**The law:** Relative-path reads silently resolve to the wrong location when a subagent's working directory is not the hub root. A file missing because the cwd is wrong is indistinguishable from a genuine deploy defect — the agent must distinguish them explicitly, not assume absence means defect.

**When this applies:** Before the first relative-path read in every Session Start sequence — whether the session was started by the user directly or dispatched via the Agent tool. Both entry points set cwd independently; neither guarantees the hub root.

**Hub-root check (first, at session start).** Before any read or command, check with the file tool (not a shell command) that your adapter's agents folder (`.claude/agents/`, `.cursor/agents/`, `.github/agents/` or `.codex/agents/`) sits directly in the working directory. Codex is the exception, having only a shell: run just `Test-Path -LiteralPath .codex/agents -PathType Container` (PowerShell) or `test -d .codex/agents` (POSIX), nothing before it. If it is missing, say exactly this once, make no other tool call, and stop:

```text
Wrong folder: this session started in <current folder>, not the hub root. Start the agent again from the hub folder (<hub path>, the one that holds .claude/agents/).
```

Name your adapter's own folder in the parenthesis. `<hub path>` is the folder of the `CLAUDE.md` or `AGENTS.md` you loaded, when you can see it. For Cursor, the marker may sit in any workspace root folder, and that folder is the hub path. This check runs at session start only: an agent that later moves into a worktree or code repo outside the hub is not in the wrong folder and must not stop then.

### Protocol

Before reading the agent's memory file or any other relative-path file at Session Start:

1. **Identify your adapter, then probe the matching path.** The adapter is already established by the entry file that loaded this session — no discovery loop is needed. Each adapter deploys profiles to a distinct path and file format:

   | Adapter | How you know you are running here | Probe path |
   |---------|-----------------------------------|------------|
   | Claude Code | `CLAUDE.md` Startup Rule is active; profile loaded from `.claude/agents/` | `.claude/agents/<name>.md` |
   | Cursor | Profile loaded from `.cursor/agents/` | `.cursor/agents/<name>.md` |
   | GitHub Copilot | Profile loaded from `.github/agents/` | `.github/agents/<name>.agent.md` (note `.agent.md` suffix) |
   | Codex | Profile loaded from `.codex/agents/` | `.codex/agents/<name>.toml` (TOML, not Markdown) |
   | Source repo (any adapter) | Working directly with profile source files | `agents/profiles/<name>-workspace/SOUL.md` |

   Probe the single path that matches your adapter. Do not try all four paths; the adapter is unambiguous from the system prompt you have already received.

2. If the file resolves, cwd is confirmed as the hub root. **Immediately capture that cwd as an absolute path — the pinned hub root — before proceeding.** Do not re-derive it later from a fresh `pwd`; store it once, here, and carry it forward for the rest of the session. Proceed with the normal Session Start read sequence.
3. If the file does not resolve, **stop**. Do not proceed with relative-path reads. Report:
   - The working directory that was active (use `pwd` / `$PWD` or the shell equivalent).
   - Which file was attempted and did not resolve.
   - A one-line instruction to the team lead: "Relaunch this agent from the hub root directory (`<expected root path>`) and retry."
   - Do not guess at the root, do not silently skip startup reads, do not attempt to resolve the path by trial and error.

### Pin and Reuse (post-probe)

**The law:** The probe verifies cwd once. It does not, by itself, protect any read or write that happens later in the same session after cwd changes. Once step 2 above succeeds, the pinned hub root is the single source of truth for every subsequent relative-path memory or skill operation — not whatever the shell's working directory happens to be at that later moment.

1. **Pin immediately.** The instant the probe resolves, record the absolute path as the pinned hub root and refer to it as `<hub-root>` thereafter. This is a one-time capture, done once per session, at Session Start — never re-derived mid-session.
2. **Resolve every later relative path against the pin, not live cwd.** Every subsequent read or write to the agent's memory file (via the active storage plugin), any `skills/**` file, or any other hub-relative path must be resolved by joining the pinned hub root with the relative path — regardless of what directory a later Bash command, `cd`, or dispatch instruction has made current. If the active shell cwd and the pinned hub root ever disagree, the pinned hub root wins for hub-relative paths.
3. **Cross-repo dispatch case — the two paths are never conflated.** It is a normal, legitimate pattern for a dispatch to hand an agent a working directory in a different repo for code changes (e.g. Architect tells Builder "working directory: `<source-of-truth code repo>`" because that is where the ticket's code lives). That code working directory and the pinned hub root are two distinct, independently-tracked values:
   - The **code working directory** is wherever the dispatch says the ticket's code lives, and is used for `git`, build, lint, and test commands during implementation.
   - The **pinned hub root** is wherever Session Start's probe succeeded, and is used for every agent memory and `skills/**` read or write, for the entire session, with no exceptions.
   - A dispatch instruction that sets cwd to a code repo for implementation work never overrides, refreshes, or replaces the pinned hub root. An agent should never need to be told where its own memory file lives — that is resolved entirely from the Session Start pin, independent of any later cwd the dispatch prompt establishes for code work.
4. **No new probe.** This pin-and-reuse step adds no new adapter probe and does not repeat the Session Start check above — it only governs what happens with the root that check already confirmed.

### Scope

This check runs once per Session Start, before step 1 of the read sequence. It does not repeat during the session. It applies to all four agents (Architect, Builder, Tester, Router) regardless of invocation path. The pin captured in "Pin and Reuse" above persists for the full session and governs every relative-path agent memory and skill file operation after the initial check, including any operation that happens after the agent's cwd changes for code work in a different repo.

### Adapter Notes

The probe path differs per adapter (table above); the pass/fail logic and the pin are identical. A later `cd` or dispatch into a code repo never moves the pin.

- **Claude Code:** cwd is where the user launched `claude`, usually but not always the hub root.
- **Cursor:** cwd is the editor's workspace root; subagent spawns may inherit a different one.
- **GitHub Copilot:** cwd is the editor's workspace root. Agent files use the `.agent.md` suffix.
- **Codex:** cwd is set by the Codex environment. Agent files are TOML, not Markdown.
- **Agent-tool subagent (any adapter):** the harness sets cwd, not the parent, and it may resolve to a nested path such as `<hub-root>/projects/<project>/`: the main failure this protocol guards against. The adapter-specific probe applies; the subagent knows its adapter from its system prompt. A code working directory in the dispatch prompt is for `git`, build, lint and test only and never overwrites the pinned hub root.
