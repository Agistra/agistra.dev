# Agistra Dev — Installation Guide

This is the free Agistra Dev hub: a set of Claude Code agent profiles (Architect, Builder,
Tester, Router), skills, and a local task queue that run from a directory on your machine.

## Prerequisites

- **Node.js 22 or later** — [nodejs.org](https://nodejs.org)
- **Claude Code** — the Anthropic CLI (`npm install -g @anthropic-ai/claude-code`)
- **Git for Windows** (Windows only) — [git-scm.com/download/win](https://git-scm.com/download/win). Claude Code uses its Git Bash for the Bash tool; without it Claude Code falls back to PowerShell.

## Two ways to install

**AI-assisted.** Get the install prompt from [agistra.dev](https://agistra.dev) and paste it into your AI agent (Claude Code). Your agent checks your prerequisites, downloads the hub from an Agistra address, verifies its checksum and unpacks it. Then start your agent inside the hub folder and say "Hi Architect".

**Manual.** Follow [Manual install](#manual-install) below: unzip the hub, run setup, say "Hi Architect", run the health check. If you are reading this file from an unpacked hub and your agent did not install it, you have two options: start your agent in this folder and say "Hi Architect" (Architect runs setup for you), or follow Manual install.

Take the install prompt only from agistra.dev or github.com/Agistra/agistra.dev. Do not use one from anywhere else.

## Manual install

### 1. Get the hub

Choose one route.

**Release zip.** Download `agistra.dev-X.Y.Z.zip` and `agistra.dev-X.Y.Z.zip.sha256` from the [latest release](https://github.com/Agistra/agistra.dev/releases/latest) into an empty folder. Do not use GitHub's "Source code" archives. Replace `X.Y.Z` with the release version in every command below.

Check the checksum before you unpack. The `.sha256` file holds the expected checksum, then the zip name.

PowerShell:

```
(Get-FileHash -Algorithm SHA256 .\agistra.dev-X.Y.Z.zip).Hash
Get-Content .\agistra.dev-X.Y.Z.zip.sha256
```

The two hashes must be equal. Ignore upper and lower case.

POSIX shell (Git Bash or Linux):

```
sha256sum -c agistra.dev-X.Y.Z.zip.sha256
```

On macOS use `shasum -a 256 -c agistra.dev-X.Y.Z.zip.sha256`. The result must say `OK`.

If the checksums differ, do not unpack. Download the file again once. If it still differs, stop and open an issue.

The zip has no top-level folder, so unpack it into an empty folder. That folder becomes your hub.

PowerShell:

```
Expand-Archive -LiteralPath .\agistra.dev-X.Y.Z.zip -DestinationPath .
```

POSIX shell:

```
unzip -q agistra.dev-X.Y.Z.zip
```

Check that `package.json` and `INSTALL.md` now exist. Then delete the zip and the `.sha256` file.

**Git clone.** Instead of the zip, clone the public repository:

```
git clone https://github.com/Agistra/agistra.dev.git my-hub
cd my-hub
```

A cloned hub updates with `git pull` (see [Updating](#updating)).

### 2. Run setup

Open a terminal in the hub folder and run:

```
npm run setup
```

Setup asks its questions one at a time in the terminal. Answer them there. It writes your `workspace.config.json`, personalises the agent profiles, and runs readiness checks. `npm run setup` installs the dependencies on its first run, so no separate `npm install` is needed.

What setup asks, in short:

- Your name and organisation (required), and your role. These personalise the agent profiles.
- An optional display name for each agent.
- Whether you work with a remote team, and whether you use GitHub workflows with `gh`.
- Whether to generate the Cursor and GitHub Copilot instruction files.
- Whether to allow the task CLI commands in `.claude/settings.json`.
- Whether to turn on nightly memory consolidation and error reports. Both are off by default.
- Whether to install the Claude Code status line (default yes). This writes a script and a `statusLine` entry into your user-level `~/.claude`, outside the hub folder. Once it is installed, a later setup run writes nothing while it is current. If the script or the `statusLine` entry differs from what setup would write, setup names the file and asks before it updates it; the default is no.
- Whether to keep the tip of the day and install optional skills.

On the default path only your name and organisation are required.

### 3. Launch Claude Code

From the hub directory:

```
claude
```

Say "Hi Architect" to begin. Later sessions can start with `Architect, morning briefing please.`

### 4. Run the health check

```
npm run doctor
```

All checks should be green. If any are amber or red, the doctor output explains the fix.

## Troubleshooting

### Git Bash not found (Windows)

Doctor warns "Git Bash not found" when Claude Code cannot find the Git Bash it needs for its Bash tool. Install Git for Windows, then run this in PowerShell. It walks up from `git.exe` to the Git folder and prints the path of `bash.exe`:

```
$d = Split-Path (Get-Command git.exe).Source
while ($d -and -not (Test-Path (Join-Path $d 'bin\bash.exe'))) { $d = Split-Path $d }
if ($d) { Join-Path $d 'bin\bash.exe' } else { 'not found' }
```

Set `CLAUDE_CODE_GIT_BASH_PATH` to that path in the `env` block of `~/.claude/settings.json` (on Windows, `%USERPROFILE%\.claude\settings.json`). Create the file if it does not exist, and add the `env` block next to any settings already there. Double each backslash in the path:

```json
{
  "env": {
    "CLAUDE_CODE_GIT_BASH_PATH": "C:\\Program Files\\Git\\bin\\bash.exe"
  }
}
```

Run `npm run doctor` again. It should report that Git Bash was found.

### PowerShell: use `npm.cmd`

In Windows PowerShell 5.1, write `npm.cmd` instead of `npm`. Plain `npm` can fail with "npm.ps1 cannot be loaded" when script running is disabled, and it drops the `--` separator, so the flag after it fails. Examples: `npm.cmd run doctor`, `npm.cmd run setup -- --questions`. Also write `curl.exe`, not `curl`; in PowerShell 5 `curl` is a different command. In Git Bash the plain commands work.

## Integrations

Outside services and tools this hub connects to. The same list ships in `pipelines/deploy/assets/integrations.json`.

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

## What's inside

| Path | Description |
|---|---|
| `.claude/` | Claude Code agent profiles and settings |
| `.cursor/` | Cursor agent profiles (if you use Cursor) |
| `pipelines/deploy/` | Hub CLI: `setup`, `doctor`, `dispatch`, `scan` |
| `skills/` | Agent skill files |
| `projects/` | Local task queue and registered projects |
| `INSTALL.md` | This file |

## Updating

To update your hub:

1. Run `npm run version:check` to see whether a newer hub release is available.
2. Update: run `git pull` if you cloned the hub, or download the new release from [GitHub releases](https://github.com/Agistra/agistra.dev/releases) and copy it over your hub folder, keeping your own files (`workspace.config.json`, `.env`, `memory/`, `projects/`, `custom/`).
3. Run `npm run doctor`. If it reports anything missing (hub hooks, settings or the `custom/` folder), run `npm run setup` to restore them.

## Support

- GitHub: [Agistra/agistra.dev](https://github.com/Agistra/agistra.dev) — open an issue
- Run `npm run doctor` for a health overview of your hub configuration
