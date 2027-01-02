<p align="center">
  <img src="pipelines/deploy/assets/agistra-logo.png" alt="Agistra" width="200">
</p>

<p align="center">
  <strong>Agentic Intelligence &amp; Strategic Orchestration</strong>
</p>

# Agistra Dev

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/regex.svg?url=https%3A%2F%2Fraw.githubusercontent.com%2FAgistra%2Fagistra.dev%2Fmain%2FVERSION&search=%5E(%5Cd%2B%5C.%5Cd%2B%5C.%5Cd%2B)&replace=%241&label=Version&color=blue)](VERSION)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](package.json)

[![Claude Code](https://img.shields.io/badge/Claude_Code-supported-blue.svg)](.claude/agents)
[![GitHub Copilot](https://img.shields.io/badge/GitHub_Copilot-supported-blue.svg)](.github/agents)
[![Cursor](https://img.shields.io/badge/Cursor-supported-blue.svg)](.cursor/agents)
[![Codex](https://img.shields.io/badge/Codex-supported-blue.svg)](.codex/agents)

> Agistra Dev AI Team — Architect, Builder, Tester, and Router — that plan, build, test, and coordinate your software projects with shared memory, a live task queue, [integrations](#integrations) with the services you choose, ticket lifecycle tracking, and a project health scanner that keeps the whole team on the same page across every session and project.

Run [scan](#project-health-scanner) on any existing project to analyse it and list what it finds. You choose which findings become tasks. No manual setup required.

**[Get started →](#quick-start)** · [GitHub](https://github.com/Agistra/agistra.dev) · Open source

---

<!-- ai-install:start -->
## Install with your AI

Paste this prompt into Claude Code, started in an empty folder: the agent checks your tools, downloads and verifies the latest release, unpacks the hub, and stops before setup, following every step in [docs/AI-INSTALL.md](docs/AI-INSTALL.md).

For Codex, read the [start options and warning](docs/AI-INSTALL.md#codex) first. Do not clone the repository into the hub folder. The GitHub CLI is optional.

```
Install the Agistra hub for me. Download this file with curl into the folder you are in (on Windows use curl.exe). Check the exit code and final HTTP status with -sSL -o AI-INSTALL.md -w "%{http_code}\n". Only on exit code 0 and HTTP 200, read the downloaded file in full and follow it exactly. Do not use a web page reader or a summary.
https://raw.githubusercontent.com/Agistra/agistra.dev/main/docs/AI-INSTALL.md
If the connection fails, the sandbox blocks the command, approval is denied or unavailable, or curl cannot connect (non-zero exit), stop and say "This agent's shell cannot reach GitHub (sandbox or network). Here is the command to run yourself." Show the exact curl command with the URL and how to check the exit code and HTTP status. If curl exits 0 but you did not see the HTTP status, run it again with -w before you decide anything. If GitHub answered with a status other than 200, report that status. On any other failure stop and report it.
Ask me before you install anything or leave the folder we chose. Never ask me to paste a secret into the chat.
```

Take the install prompt only from agistra.dev or github.com/Agistra/agistra.dev.

## Install it yourself

Download the latest release zip from [github.com/Agistra/agistra.dev/releases/latest](https://github.com/Agistra/agistra.dev/releases/latest), or clone the repository, then follow [INSTALL.md](INSTALL.md): run `npm run setup`, start Claude Code in the hub folder and say "Hi Architect", then run `npm run doctor`. `npm run setup` installs the dependencies on its first run, so no separate `npm install` is needed.
<!-- ai-install:end -->

---

## Contents

- [Install with your AI](#install-with-your-ai)
- [Install it yourself](#install-it-yourself)
- [Quick start](#quick-start)
- [The problem with AI-assisted development today](#the-problem-with-ai-assisted-development-today)
- [How Agistra solves it](#how-agistra-solves-it)
- [The team](#the-team)
- [Integrations](#integrations)
- [CLI reference](#cli-reference)
- [Project health scanner](#project-health-scanner)
- [Task file format](#task-file-format)
- [Agent memory](#agent-memory)
- [Ticket lifecycle](#ticket-lifecycle)
- [Upgrade path](#upgrade-path)
- [Open source](#open-source)

---

## The problem with AI-assisted development today

You know how it goes.

You open a new session and spend the first 15 minutes re-explaining your project — the stack, the decisions you already made, what was finished last time, what broke. The AI builds something reasonable. You close the tab. Tomorrow you start over.

**Context resets are the real cost.** Not tokens. Not speed. The restart is a tax.

And it gets worse when there's more than one of you. AI is a solo tool. It doesn't know your team's workflow, who owns what, or what state the ticket is in. You become the glue — tracking tasks in your head, copying outputs between sessions, chasing down what the AI actually shipped versus what it said it shipped.

Here's what happens in practice:

- **Decisions don't survive sessions.** You worked through an implementation approach — the tradeoffs, what you ruled out, the pattern you settled on. The next session doesn't know any of that. Instead of checking, it makes its own assumptions. You find the wrong call after it's already wired in.

- **Architecture drift.** The AI doesn't stay in the style of your existing codebase. It introduces different patterns, different contracts, adds abstractions that weren't asked for. You wanted one feature; you got an uninvited refactor alongside it.

- **Over-engineering trap.** AI defaults toward more complexity — extra error handling, extra layers, edge-case coverage for problems that can't happen in your system. The problem was simple. The solution shouldn't have to be complex.

- **No structured handoff.** No TDD gate. No QA step. The same agent that wrote the code declares it done — and when it "tests," it tests what it knows works, not what the spec requires. Bugs ship.

- **You're the project manager.** Tracking task state, prioritizing the backlog, deciding what the AI works on next — all in your head, all reloaded every session.

- **Nobody's watching what degrades.** Test coverage quietly drops. TODOs accumulate. CI/CD gaps widen. No one notices until it's already a problem.

---

## How Agistra solves it

Agistra gives AI a team structure with memory, a shared task queue, and a ticket workflow — so the context lives in the system, not in your head.

**Memory that persists across sessions.** Each agent maintains a HOT / WARM / COLD memory file, updated at the start and end of every session. Cold restarts become warm pickups.

**A shared task queue.** Tasks live in the hub repo as files, not in a chat transcript. Every agent reads the same queue. Nothing gets lost between sessions.

**Role-separated workflow.** Architect scopes work and produces PRDs so Builder gets clear requirements, not open-ended questions. Tester verifies the spec against the running app — never the same agent that built it, never looking at the code. Each agent knows its lane and the lifecycle rules for its role — no improvising.

**Enforced engineering discipline.** Builder runs in `software-engineer-mode`: it reads the codebase before touching it, matches existing patterns, and implements only what the ticket specifies. Scope expansion, uninvited abstractions, and unnecessary complexity don't get a foothold.

**Ticket lifecycle with gates.** Work moves through defined states (`ready-for-implementation` → `in-progress` → `ready-for-qa` → `qa-passed`) with explicit entry gates. Builder can't declare QA done. Tester can't skip the handoff payload check.

**Project health scanner.** An automated check that reports defects with a place: silent errors, unexplained type and lint exceptions, load-time import cycles, and missing tests, CI or README.

**Human authority at the trust boundaries.** Agents handle the execution loop. You approve scope before Builder starts, own every merge and close decision, and stay the only authority on auth, payments, migrations, and infrastructure. Sensitive work never enters the automated lane. The third consecutive failure on any ticket parks unconditionally — the system stops and waits for your call.

**Integrations.** Tasks can link to GitHub issues, and a Telegram relay can connect your agents to a group. Both are off until you set them up; see the [integrations table](#integrations).

---

## The team

| Agent | Role | What it does |
| --- | --- | --- |
| [**Architect**](docs/ARCHITECT.md) | Planning & design | Morning briefing, backlog creation, architecture decisions, task file generation |
| [**Builder**](docs/BUILDER.md) | Implementation | Engineering delivery with TDD gate, self-review, QA readiness checks |
| [**Tester**](docs/TESTER.md) | QA execution | Ticket verification, browser testing, Playwright automation, PASS/FAIL/BLOCKED verdicts |
| [**Router**](docs/ROUTER.md) | Relay & coordination | Inbound classification, cross-team routing, Telegram relay, audit trail |

Each agent runs in its own Claude Code workspace with its own identity, memory file, skills, and lifecycle role bindings. Architect orchestrates the others via the shared task queue — no agent talks to another directly except through defined handoff contracts.

To keep token spend down on any provider, see [Token Use Best Practices](docs/TOKEN-USE-BEST-PRACTICES.md).

---

## Integrations

Outside services and tools this hub connects to, and how to turn each on. The table is generated from `pipelines/deploy/assets/integrations.json`.

<!-- integrations:start -->
<!-- Generated by deploy from pipelines/deploy/assets/integrations.json. Do not edit between the markers. -->

| Service | What it's for | How to turn it on |
| --- | --- | --- |
| [GitHub](https://cli.github.com/manual/) | Links tasks to GitHub issues; agents open PRs with `gh`. | Answer yes to the GitHub workflows question in `npm run setup`, install `gh` and run `gh auth login`. |
| [Telegram relay](docs/relay-setup.md) | Relays messages between your agents and a Telegram group. | Answer yes to the remote team and Telegram questions in `npm run setup`, then run `npm run relay`. |
| [Graphify](https://github.com/Graphify-Labs/graphify) | Builds a navigable graph of your codebase for the agents. | Buy the Graph add-on, run `npm run setup`, then `npm run graph:generate <project>`. |
| [Claude Code](https://docs.claude.com/en/docs/claude-code) | Agents and skills load from `.claude/`. | Included. Open the hub folder in Claude Code. |
| [Cursor](https://cursor.com) | Agents and rules load from `.cursor/`. | Included. Open the hub folder in Cursor. |
| [GitHub Copilot](https://github.com/features/copilot) | Agents load from `.github/agents/`. | Included. Open the hub folder in VS Code with GitHub Copilot. |
| [Codex](https://github.com/openai/codex) | Agents load from `.codex/`. | Included. Open the hub folder in Codex. |
<!-- integrations:end -->

---

## Quick start

### 1. Get the hub

Download the release zip from [github.com/Agistra/agistra.dev/releases/latest](https://github.com/Agistra/agistra.dev/releases/latest) and unzip it, or clone it. You need Node.js 22 or later and Claude Code (see [INSTALL.md](INSTALL.md)).

```powershell
git clone https://github.com/Agistra/agistra.dev.git my-hub
cd my-hub
```

### 2. Set up

```powershell
npm run setup
```

Setup asks for your name and role, writes `workspace.config.json`, and personalises the agent profiles. `npm run setup` installs the dependencies on its first run, so no separate `npm install` is needed.

### 3. Start Claude Code and say hello

Start Claude Code in the hub folder (`claude`) and say "Hi Architect".

### 4. Check the hub

```powershell
npm run doctor
```

All checks should be green. If one is amber or red, the doctor output explains the fix.

### 5. Add your first project

Every time you add a new project by running `npm run scan <my-project>`, the project is added to projects and what the scan finds is written to one findings document. Tasks are made only for the findings you choose.

A project folder next to my-hub is found by its folder name. A project anywhere else is added by its full path: `npm run scan -- "/path/to/some folder/my-app"` (add `--name <name>` to register it under another name). The hub records it as `projects.<name>.repoPath` in `workspace.config.json`, and later runs use the name. A name that is not registered and has no folder next to the hub gets an error that says so; nothing is written.

```text
my-hub/
  projects/
    my-project/
      docs/
        scan-findings.md
      task_1_todo_my-first-finding.md
      task_2_todo_another-finding.md
/my-project/
  src/
  README.md
```

Scan writes `docs/scan-findings.md` in `projects/<name>/`. `npm run task -- from-scan <name>` adds one `task_N_todo_<slug>.md` file for each finding you choose (see [Project health scanner](#project-health-scanner)).

### Use your tool

Agistra ships agent definitions for Claude, Cursor, GitHub Copilot, and Codex (see the `.claude`, `.cursor`, `.github`, and `.codex` folders). Remove the ones you do not need. Memory in `memory/` and skills are shared across tools, so switching tools keeps your context. You can use VS Code, Cursor, Claude Code, or Codex: open my-hub and your project in the same editor workspace and run the CLI commands in its terminal.

**Skill layout:** canonical content lives in `skills/<name>/` (full trees). Platform paths `.github/skills/` and `.codex/skills/` hold stub `SKILL.md` files for discovery only; they point agents at the canonical copy.

## Project health scanner

`scan` reports defects with a place, or one named thing that is missing:

| ID  | Area        | What it reports                                                          |
| --- | ----------- | ------------------------------------------------------------------------ |
| SYS | System      | Import cycles at load time, missing `tsconfig.json`, missing CI          |
| TST | Test        | Missing tests (C# tests are recognised), missing test script             |
| USR | User        | Missing README                                                           |
| ANL | Delivery    | CI without a test step                                                   |
| DBG | Debug       | Silent errors, TODO and FIXME notes, type and lint exceptions, no reason |

It skips tests, minified files, bundled libraries (`wwwroot/lib`, `vendor`, `third-party`) and, in a Git project, files Git ignores. When the hub reads the project's GitHub issues, a finding whose file an open issue names says "May be covered by #N". New and grown findings come first. The `scan-review` skill explains how to review the document.

A scan makes no tickets. It prints how many findings there are and where the findings document is: `vault/Projects/<project>/Docs/<project>-scan.md` on a vault hub, `projects/<project>/docs/scan-findings.md` otherwise. Each finding has a fixed number, a title, its count now and at the last scan, up to five places as `file:line` (or, for a check about the whole project, what it looked for), and its ticket or "none". A finding that is gone stays with a count of 0, and one with a closed ticket shows that ticket's state. Keep your own text under `## Notes`: a scan never changes it. Everything above it is rewritten, and if a scan cannot read the document it stops and changes nothing.

Code in a language the scan does not read (it reads `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` and `.py`) is listed as not measured, with the number of files, and such a project is not told that it has no tests.

Turn the findings you choose into tickets, or mark them as ignored:

```bash
npm run task -- from-scan <project> [--finding 2,5 | --all] [--ignore 3] [--dry-run]
```

With no choice it asks on a terminal, and without a terminal it only lists. A finding that already has a ticket gets no second one.

**Open GitHub issues.** When the project has a GitHub remote, GitHub workflows are on in `workspace.config.json` and a token is available (`GITHUB_TOKEN`, `GH_TOKEN` or `gh auth login`), scan ends by counting open issues that no local task links. It lists them and asks `Create local tasks for these N issues? [y/N]`; the default is no. Without a terminal it imports only when you pass `--import-issues`. A task that already links an issue (in any folder, including `done/` and `dropped/`) is never touched, and an issue whose title matches an unlinked task is listed as a possible match and skipped. The issue text is copied only when its author has write access to the repository. Scan reads GitHub and never writes to it. `npm run task -- import-issues <project> [--all | --issue 12,15] [--include-closed] [--dry-run]` does the same on demand.

---

### Dispatch work to agents

Open an Agent chat with this hub folder open in your workspace. Each agent reads its profile and memory before starting work — include both filenames in your prompt:

This workspace has multiple root folders. Always prefix paths with the hub folder name so the agent looks in the right place:

```text
@architect Read <hub>/.cursor/agents/architect.md then <hub>/memory/architect.md. Then: you are in architecture mode. Review <project> and create a planning backlog.

1. Read the codebase — README, src/, existing issues if accessible
2. Check projects/<project>/ for existing task files
3. Review open GitHub issues at <org>/<project> if accessible
4. Create task files in projects/<project>/ for all work not already covered

Task file naming: task_N_todo_<short-slug>.md
```

```text
@builder Read <hub>/.cursor/agents/builder.md then <hub>/memory/builder.md. Then: implement projects/<project>/task_N_todo_<slug>.md
```

```text
@tester Read <hub>/.cursor/agents/tester.md then <hub>/memory/tester.md. Then: QA projects/<project>/task_N_todo_<slug>.md
```

Replace `<hub>` with the hub folder name (e.g. `agistra.dev`). Without the prefix, relative paths resolve against whichever workspace root is active — typically the project repo, not the hub.

---

## CLI reference

Run from the hub directory. Replace `<project>` with your project name.

```powershell
npm run setup                     # first-time wizard (re-run to update config)
npm run list                      # show pending tasks across all projects
npm run scan     -- <project>     # scan project and write its findings document (<project>: registered name, folder next to the hub, or a full path to add one)
npm run dispatch -- <project>     # print the current task prompt
npm run advance  -- <project> <N> # close qa-passed task N, show next
npm run launch   -- <project>     # launch Claude in the project directory
```

In Windows PowerShell 5.1, quote the separator (`npm run scan '--' <project>`, `npm run task '--' transition ...`); a bare `--` fails with `EUNKNOWNCONFIG`. PowerShell 7, cmd and Git Bash need no quotes.

Target a specific task:

```powershell
node pipelines/deploy/index.js dispatch <project> --task 6
```

`advance` follows the same move table as `npm run task -- transition <id> closed` and updates the tracker. A `qa-passed` task closes; any other is refused, with a non-zero exit and nothing changed, unless you add `--override "<reason>" --by architect|team-lead`. Without `<N>` it takes the lowest task not started, which needs the override.

Advance and immediately launch Claude on the next task:

```powershell
npm run advance -- <project> <N> && npm run launch -- <project>
```

`npm run task -- transition` refuses a move that is not in the "Transition Permissions" table of `ticket-lifecycle-mode`. The team lead or the Architect can override one with `--override "<reason>" --by architect|team-lead`.

Preview what `scan` would find without writing files:

```powershell
node pipelines/deploy/index.js scan <project> --dry-run
```

### Install an optional skill

Some agents reference optional skills that aren't bundled by default — for example, Builder's `frontend-design` skill. Install one when you need it:

```powershell
npm run install-skill -- frontend-design
```

This fetches the named skill directly from its declared source into this hub's own `skills/<name>/`. Re-running is idempotent — if nothing changed upstream, it reports `unchanged` rather than rewriting the file. An agent profile that references an optional skill works fine before you install it; the skill is simply treated as not yet available, not as an error.

### Nightly dreaming (Windows only)

On Windows, `npm run setup` asks whether to enable nightly automated end-of-day memory
consolidation — a Windows Scheduled Task that runs headless Claude Code (`claude -p "..."
--model sonnet --permission-mode bypassPermissions`) once a day (off-peak,
local time), with its working directory pinned to this hub root. The prompt addresses
Architect by name and directs it to run the `dreaming` skill's end-of-day consolidation —
a bare, unaddressed `"Good night Team"` does not reliably trigger the skill in a cold,
non-interactive session, so the registered prompt is more explicit
than what you'd normally type by hand at the end of an interactive session; the task exists
so consolidation doesn't depend on remembering to trigger it at all. `--permission-mode
bypassPermissions` is required because consolidation is all file-writing tool calls and
nobody is present overnight to approve a permission prompt. This does not appear on
macOS/Linux (Mac/Linux support is deferred to a future release).

- **Same subscription as your daytime work.** The nightly session is a normal `claude -p`
  run on your own Claude account, so it uses the same usage limit as the rest of your day:
  it can spend allowance you wanted for tomorrow, and it stops if the limit is already
  reached. A night stopped by a usage or rate limit is recorded as `skipped: usage limit`
  (with the reset time when the CLI gives one) and exits 0, not as a failure; `npm run
  doctor` (check 19) shows it as a warning that names the cause. The run is retried once,
  by a one-time Scheduled Task set for just after the reset, never more than once per night.
  To change the hour, edit the trigger of the `AgistraDevNightlyDreaming-*` task in Task
  Scheduler (re-running setup puts it back to the default, 02:00). To turn it off, run the
  command below.
- **Opt-in, not default-on.** Declining (or pressing Enter, since the default answer is No)
  skips registration entirely — setup still completes normally either way.
- **Turning it off again:**
  ```powershell
  npm.cmd run setup -- --disable-nightly-dreaming
  ```
  Removes the registered Scheduled Task (if any) without running the rest of the interactive
  wizard, and updates `workspace.config.json` so a future `npm run setup` re-run won't
  re-offer it as already-enabled. You can also decline it directly the next time `npm run
  setup` prompts you.
- **Retroactive offer for existing hubs:** if your hub was set up before this shipped, `npm
  run doctor` surfaces a warning with a hint to re-run `npm run setup` and opt in.

### Check hub health

```powershell
npm run doctor
```

Runs a battery of checks against the hub (config files, `.mcp.json`, agent profiles, relay wiring if enabled, etc.) and prints a pass/fail/warn report. Missing `memory/<agent>.md` files are scaffolded automatically in the same run — the required agent list is derived from whatever agent profiles are actually deployed under `.claude/agents/`, so doctor never invents memory files for agents that aren't installed in this hub. Existing memory files are never touched.

**`.gitattributes` check (check 3):** doctor verifies the hub's `.gitattributes` declares `tools/*.sh eol=lf` and `tools/*.txt eol=lf`, in addition to the existing `merge=ours` personalization entries. These rules force the shell scripts under `tools/` to stay LF-terminated even on a Windows checkout with `core.autocrlf=true` — without them, git's checkout-time normalization injects `\r` bytes that break `set -euo pipefail` and other bash syntax. If your hub was deployed before this rule existed and already committed `tools/*.sh` with CRLF line endings, redeploying alone will not fix files already stored in git's object store with the wrong line endings — the `.gitattributes` rule only governs future checkouts. After redeploying (which updates `.gitattributes`), run `git add --renormalize .` once to rewrite the affected blobs back to LF, then commit the result.

**Nightly dreaming check (check 18, Windows only):** doctor never registers the Scheduled Task itself — every check that needs your consent for a side effect hints back at `npm run setup` rather than acting on its own. It skips with a line saying how to turn it on where it was never configured (see [Nightly dreaming](#nightly-dreaming-windows-only) above), skips cleanly when you've explicitly declined, passes when the task is confirmed registered, and warns on drift if `workspace.config.json` says it's enabled but the Scheduled Task is no longer actually registered (e.g. removed manually via Task Scheduler).

---

## Task file format

Task files are markdown with YAML front matter. The front matter tells Claude which agent, mode, model, and skills to load for the session.

```markdown
---
agent: builder
mode: engineering
model: <model-id>
status: state:ready-for-implementation
verifier: Tester
finding-id: tst-no-tests
skills:
  - scan-review
  - software-engineer-mode
  - ticket-lifecycle-mode
---

# Create test suite

**Project:** my-project
**Priority:** high

15 test files for 42 source files (36%). Target: ≥50% file coverage.

## Acceptance Criteria

- [ ] The project has tests
- [ ] All new tests cover happy path, edge cases, and failure cases
- [ ] No regressions introduced
```

---

## Agent memory

Memory files live in `memory/` (gitignored — local only):

```text
memory/
  architect.md    ← HOT / WARM / COLD memory for Architect
  builder.md
  tester.md
  router.md
  archive/        ← rotated memory snapshots
```

Agents read their memory file at session start and update it at session end. HOT items surface in the morning briefing. WARM items inform planning. COLD items are archived or dropped.

If a memory file goes missing (e.g. a fresh deploy, or a file deleted by accident), `npm run doctor` scaffolds it automatically the next time it runs — no extra flag or command needed. Files that already exist are left untouched. On a vault-backed tier (`dev:sub`, `ops`) doctor writes nothing under `vault/Memory/`: deploy creates each agent's empty keyed tree (`hot/`, `warm/`, `cold/` and the generated indexes), and doctor reports the shape of each agent.

### Untrack generated state in an existing hub

Deploy ignores `.learnings/` and `.claude/settings.json` in the hub `.gitignore`. Both are local state: `settings.json` is regenerated on every deploy and collects your own `permissions.allow` entries. New lines reach an existing hub through the usual `.gitignore` merge, but ignoring a file does not untrack one that is already committed. If your hub tracks it, run this once and commit the result:

```bash
git rm --cached .claude/settings.json
git rm -r --cached .learnings   # only if .learnings/ is tracked
```

The files stay on disk. Deploy recreates `.claude/settings.json` whenever it is missing, so a fresh clone gets it back on the next deploy. Nothing runs this for you.

---

## Your own skills and rules

Keep your organisation's own skills, routing rules and tips in the hub's `custom/` folder. Deploys and updates never change it, and release downloads do not carry it, so your additions survive every update. Do not edit the generated agent profiles, skill stubs, `CLAUDE.md`, `AGENTS.md` or `tips-data.json`: the next update replaces them.

```text
custom/
  agents/builder-custom.md   ← one per agent, read at that agent's session start
  skills/<skill>/SKILL.md    ← your own skills
  tips.json                  ← extra tips for the tip of the day
```

Deploy and `npm run setup` create each agent file and `tips.json` when missing, with a header that shows the format and nothing else. Add a skill row in the agent file the same way the profile lists skills (`| Skill | When to read | Path |`, paths under `custom/skills/`), plus optional routing lines. Your lines add to the hub; they never override it. When one conflicts with a hub rule or the security baseline, the agent follows the hub and warns you, naming the line. `npm run doctor` warns when a path named in a custom agent file does not exist or `custom/tips.json` does not parse. To have Architect do it for you, ask for a custom skill: it follows the `custom-skills` skill. If your hub is under git, commit `custom/` with your other files.

### Builders at once

How many Builders may run at once is `batch.maxBuilders` in `workspace.config.json` at the hub root, for example `"batch": { "maxBuilders": 4 }`. It is also the largest batch. It is a whole number of 1 or more, 2 when not set. Architect reads it from `npm run task -- waves <project>` and follows it; no command enforces it, and a parallel wave still needs your approval. Raise it one step at a time and watch free memory. Two hubs on one computer each count only their own Builders, so their numbers add up.

---

## Where you stay in control

| Decision | Owner | Why |
| --- | --- | --- |
| Approve scope before work starts | You | Direction is yours |
| Auth, payments, migrations, secrets, infra | You | Never delegated |
| Final merge and close | You | No auto-merge exists |
| Third consecutive failure on a ticket | You | System parks, waits for your call |

Everything between "approved to start" and "ready to merge" runs autonomously. The gates at either end are yours.

---

## Ticket lifecycle

Work moves through defined states with role-based transition permissions:

| State | Owned by |
| --- | --- |
| `ready-for-implementation` | Architect / Technical Lead |
| `in-progress` | Builder |
| `ready-for-review` | Builder |
| `ready-for-qa` | Builder (after self-review) |
| `qa-passed` | Tester |
| closed / next direction | Team Lead (you) |

Tester produces PASS, FAIL, PARTIAL PASS, or BLOCKED — never skips the handoff payload check, never self-approves. Builder never declares QA done. You stay the final authority on merge and close.

---

## Release Versioning

The hub release version is tracked in the root `VERSION` file (semver).

**Check for updates:**
```
npm run version:check
```

Returns JSON `{"status": "up-to-date" | "update-available" | "offline", "local": "...", "remote": "..."}`.

A hub deployed with `--update-check off` makes no network request. `npm run version:check` then prints one line saying updates are managed by your Agistra provider (JSON status `managed`, `remote` null), and the session-start check says nothing about updates. A deploy over an existing hub keeps the setting unless `--update-check on|off` is given.

**What changed:** `CHANGELOG.md` at the hub root lists what changed in each release, newest first, including any step a hub must take after an update (for example, run `npm run setup` once). Read it when someone asks what is new. After an update, `npm run doctor` points to it once.

**Bump the version:** Edit `VERSION` manually or via release-please. The deploy step automatically copies `VERSION` to the hub output root.

---

## Upgrade path

This free tier (`agistra.dev`) is the foundation. Three paid tiers build directly on top of it, each adding its own tech stack — no pricing or feature detail here, just what each tier technically adds.

### `agistra.dev:graph`

[![Graphify](https://img.shields.io/badge/Graphify-MIT-3776AB.svg)](https://github.com/Graphify-Labs/graphify)
[![uv](https://img.shields.io/badge/uv-managed_Python-DE5FE9.svg)](https://docs.astral.sh/uv/)

A one-time-purchase bundle: this free core with [Graphify](https://github.com/Graphify-Labs/graphify), an MIT-licensed codebase knowledge-graph tool, layered in. Graphify installs at setup time via [uv](https://docs.astral.sh/uv/), which manages its own private Python runtime — no separate Python install required. Code-only graph parsing needs no account or API key; an optional semantic-extraction layer can call your own Anthropic/OpenAI account.

### `agistra.dev:sub`

[![Obsidian](https://img.shields.io/badge/Obsidian-vault-7C3AED.svg)](https://obsidian.md)
[![qmd](https://img.shields.io/badge/qmd-MCP_retrieval-blue.svg)](https://www.npmjs.com/package/@tobilu/qmd)
[![Claude Code](https://img.shields.io/badge/Claude_Code-first--supported-blue.svg)](.claude/agents)

The same free agent system, with agent working state (memory, tasks, docs) relocated from repo files into an Obsidian vault, indexed and retrieved through `qmd`'s native MCP integration. Claude-first: you bring your own Claude Code subscription or API key.

### `agistra.dev:ops`

[![LangGraph](https://img.shields.io/badge/LangGraph-orchestration-1C3C3C.svg)](https://www.langchain.com/langgraph)
[![LangChain](https://img.shields.io/badge/LangChain-model_abstraction-1C3C3C.svg)](https://www.langchain.com)
[![Ollama](https://img.shields.io/badge/Ollama-model_provider-000000.svg)](https://ollama.com)
[![n8n](https://img.shields.io/badge/n8n-automation_shell-EA4B71.svg)](https://n8n.io)
[![Telegram](https://img.shields.io/badge/Telegram-control_surface-26A5E4.svg)](https://telegram.org)

A full superset of `agistra.dev:sub`'s Obsidian + qmd storage stack, plus a LangGraph runtime orchestration layer, LangChain for multi-provider model abstraction (Claude, plus Ollama-hosted models), Ollama as a model provider, n8n as an outer automation shell, and Telegram as a control surface.

---

## Open source

Agistra is open source and free to use.

**[github.com/Agistra/agistra.dev](https://github.com/Agistra/agistra.dev)**

Clone it, deploy it to your own hub, and run your team from there. The source of truth for agent profiles, skills, and the CLI lives in the profiles repo — deploy generates your hub from it.

Pull requests and issues welcome.
