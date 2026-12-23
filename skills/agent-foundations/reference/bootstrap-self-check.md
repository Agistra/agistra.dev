## Bootstrap Self-Check

**The law:** A workspace that has never run its self-check must not start real work before confirming every agent can actually identify itself, name its protocols, and report what is missing. This protocol is system-agnostic — it applies identically whether the agent is invoked via Claude Code, GitHub Copilot, Codex, or Cursor. Adapter-specific entry files (`CLAUDE.md`, `.github/copilot-instructions.md`, the Codex `AGENTS.md`/agent profiles, Cursor's `.cursor/rules`/agent profiles) only point back here; none of them re-implement this logic. Router is an agent role, not a separate adapter — it runs inside whichever of these four systems is active.

### Trigger

On first contact in a session, read two stamps in the `bootstrap` block of `workspace.config.json`: `bootstrap.setupCompletedAt` (written by `npm run setup` when a run finishes) and `bootstrap.completedAt` (written by this self-check). A missing file means neither is set. These are durable, file-backed flags — never inferred from memory-file emptiness. Memory content is archived and compacted later by the `dreaming` skill; that decay must never re-trigger this flow. Check them before doing anything else, then take the first case that fits:

1. **No setup stamp.** Setup has not run, so the self-check does not start. Architect reads `skills/hub-setup/SKILL.md` and runs setup in this session, not in a subagent, whatever the first message was. If the hub has no `skills/hub-setup/SKILL.md`, Architect tells the user setup has not run and to run `npm run setup` in a terminal. Every other agent says "setup has not run: tell the user to ask Architect to set up the hub" and stops there.
2. **Setup stamp, no `bootstrap.completedAt`.** The self-check below runs.
3. **Both stamps.** Architect runs `npm run doctor -- --json`, fixes each failure it reports as the hub-setup skill describes, and otherwise starts normally. The other agents start normally.

### The 7-Point Self-Check Report

Every agent, on first invocation while the trigger condition holds, runs `npm run self-check -- <agent>` (also `node tools/self-check.js <agent> [--json]`; cwd = the pinned hub root) and pastes its output before any other work. The command computes all seven points in one deterministic pass — no agent hand-assembles any of this from `doctor.js`, `tools/skills-audit.js`, a memory read, and `workspace.config.json`:

1. **Identity** — name, role, profile file path, content hash
2. **Skills catalogue** — the `tools/skills-audit.js` output, embedded
3. **Protocols acknowledged** — VBR, WAL, RBR, and the ticket lifecycle states this agent operates under
4. **Memory state at boot** — `missing` / `stub-scaffolded` / `has-content`, with the vault-tier setup-ordering caveat (stub-scaffolded memory plus a near-zero vault note count) emitted when it applies
5. **Workspace signals checked** — `workspace.config.json` presence, `doctor.lastRanAt` presence, tasks-root scaffolding, and (dev:sub hubs only) the active storage plugin
6. **Gaps found** — any of the above that is missing
7. **Readiness verdict** — `ready`, `ready-with-warnings`, or `blocked`, with a one-line reason naming the point-4 setup-ordering caveat when it applies; exit code 0 for `ready`/`ready-with-warnings`, 1 for `blocked`.

### Architect-Only Fan-Out

Only Architect fans out. The fan-out is one-level deep: Architect (addressed directly) dispatches a BOOTSTRAP ROOT Architect subagent, which is the sole agent that fans out further; Builder, Tester, and Router run their own self-check as leaves and return; they never cascade further.

**Who runs the flow.** Architect, addressed directly by the team lead, never runs this flow itself in its own session. It dispatches an Architect subagent to run it, using the alias matching the Architect profile's own frontmatter model (for example `sonnet`) where the adapter supports choosing a subagent model (otherwise it runs the flow directly, as before). The dispatch prompt opens with this fixed marker line, defined here and nowhere else: `BOOTSTRAP ROOT - run the full Bootstrap Self-Check flow yourself; do not dispatch another Architect for it.` An Architect whose prompt opens with that marker skips this rule and runs the flow (steps 1-3 below, then Persistence), and it never dispatches another Architect. When the subagent returns, the dispatching Architect verifies that the shared report exists (path in Persistence) before telling the team lead the flow is done. The `BOOTSTRAP SELF-CHECK SUBAGENT` marker below is a different marker, used only for Builder, Tester, and Router.

1. Architect runs its own 7-point self-check first.
2. Architect dispatches Builder, Tester, and Router as subagents, each producing its own 7-point self-check report. The dispatch prompt for each self-check subagent must open with this fixed marker line, defined here and nowhere else: `BOOTSTRAP SELF-CHECK SUBAGENT - run your own 7-point report only; do not dispatch any agent; do not write the shared report; do not run bootstrap.js.` The First-Contact Redirect rule below keys on this marker.
3. Architect compiles the result for the user:
   - **Full per-agent detail** — every agent's complete 7-point report, shown in full, not summarised into a rollup.
   - **One combined next-steps line** — e.g. "run `npm run doctor`" if setup or doctor has never run, or "all clear" if no gaps were found.
   - **Reconciliation** — if any two sub-reports' workspace-signal claims still conflict despite the point-5 clarification (e.g. one agent reports a signal as passing while another reports it as unchecked), Architect states the conflict explicitly in the combined Next Steps rather than presenting both silently.

### First-Contact Redirect (Non-Architect Agents)

The redirect applies only when the team lead addresses the agent directly. A dispatch whose prompt opens with the `BOOTSTRAP SELF-CHECK SUBAGENT` marker line never redirects: that agent runs only its own 7-point report and returns. It never dispatches Architect or any other agent, never writes the shared report, and never runs `bootstrap.js`.

If the setup stamp is unset (Trigger, case 1), there is no redirect: the agent says the one line from that case and does no other work until Architect has run setup.

If Builder, Tester, or Router is addressed directly by the team lead (no marker) while the bootstrap flag is unset, that agent does not bounce the user to Architect. Instead:

1. Silently dispatch Architect as a subagent to run the full bootstrap-and-report flow described above; the dispatch prompt opens with the `BOOTSTRAP ROOT` marker line from Architect-Only Fan-Out, so that Architect runs the flow itself instead of delegating again.
2. Resume as the originally addressed agent once that completes.

The user never sees a "go talk to Architect first" message. The redirect is invisible — only the resulting report and the agent's normal response are visible.

### Persistence

Both of the following happen every time the bootstrap flow runs:

1. Each agent appends its own 7-point report (with verdict) to its own memory (Find and Write Your Memory), under HOT or COLD per the agent's existing memory conventions.
2. **Architect** — and only Architect — writes all agents' reports together into a shared bootstrap report, overwriting any previous one; this is the at-a-glance combined view. Builder, Tester, and Router complete step 1 and stop — they never perform this compiled write themselves. Location is tier-aware: free-tier default `projects/_bootstrap-report.md`.

After both writes complete, **Architect — and only Architect — runs** `node pipelines/deploy/lib/bootstrap.js --output .` from the hub root; Builder, Tester, and Router must never invoke this command themselves, even after finishing their own report in step 1 above. This is the persistence step's real call site — it backfills `hubType` from the packaged tier sentinel (`pipelines/deploy/.hub-config.json`) when `workspace.config.json` doesn't already have one set (never overriding an already-set value), then stamps `workspace.config.json` → `bootstrap.completedAt` to the current timestamp (and `bootstrap.version` to the running tool version), and prints the hub type and the bootstrap stamps to stdout, never the rest of the config, which can hold secrets. Do not hand-edit `workspace.config.json` directly for this step. `bootstrap.js` refuses to stamp (non-zero exit, one-line message) unless the shared report above exists and contains a verdict line (ready, ready-with-warnings or blocked); `--force` skips that check and is for tests and scratch deploys only, never for agents. This is what makes the flow run exactly once per workspace. Re-running only happens when the user explicitly asks to re-run bootstrap (e.g. "re-run bootstrap"), and the command for that is `node pipelines/deploy/lib/bootstrap.js --reset --output .`, which clears `bootstrap.completedAt` and never stamps — never automatically, and never as a side effect of memory being archived or compacted. Sending the hub back through setup is a separate, equally explicit request (e.g. "set the hub up from scratch"): `node pipelines/deploy/lib/bootstrap.js --reset-setup --output .` clears `bootstrap.setupCompletedAt` only and leaves `bootstrap.completedAt` as it is.

### Adapter Notes

This protocol lives entirely in this shared skill and in each agent's profile template (`SOUL.md`'s Session Start section, or the deployed-hub equivalent). No adapter-specific code implements bootstrap logic independently:

- **Claude Code** — `CLAUDE.md`'s Startup Rule loads the agent profile, memory, and this skill before any other action; the bootstrap check runs as part of that same first-action sequence.
- **GitHub Copilot** — `.github/copilot-instructions.md` (generated by `generateGithubCopilotInstructions()` in `setup.js`) contains personalization only — workspace identity and per-agent display names — with no routing or protocol content. Copilot's own agent-file discovery for `.github/agents/*.agent.md` does not depend on this file; the profile itself (via the same Startup Rule pattern as the other adapters) is what triggers the bootstrap check.
- **Codex** — `AGENTS.md` and `.codex/agents/<name>.toml` follow the same Startup Rule pattern, reading this skill before other work.
- **Cursor** — `.cursor/rules`/agent profiles (composed from each agent's `SOUL.md`) follow the same Startup Rule pattern, reading this skill before other work.
- **Router** — not a separate adapter. Relay-triggered Router sessions (e.g. the `claude-code` auto-dispatch adapter) run inside the hub directory under whichever of the four adapters above is active, so the same startup sequence and bootstrap check apply without a separate code path.
