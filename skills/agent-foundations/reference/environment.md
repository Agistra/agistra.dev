## Environment Constraints

These constraints are workspace-specific and override general defaults when they apply.

### Windows + PowerShell

- This project runs on Windows with PowerShell (pwsh).
- Always generate `.ps1` scripts. Never generate `.sh` scripts or use bash/POSIX syntax in hook scripts, status-line scripts, or setup commands.
- Use Windows path conventions: backslashes in file paths, native PowerShell cmdlets (`Get-ChildItem` not `ls -la`, `Remove-Item` not `rm -rf`).
- When a script is needed interactively, suggest `! <command>` so output lands in the session rather than a detached shell.

### MCP Configuration

- MCP servers belong in `.mcp.json`, **not** in `settings.json`. Placing them in `settings.json` silently prevents the server from loading.
- After any change to `.mcp.json` or environment variables: flag to the user that a Claude Code restart is required — do not assume the change is live in the running session.
- When making any restart-dependent config change, produce a numbered post-restart verification checklist so the next session can confirm the change took effect immediately on startup.

## Known Trap: `gh` 401 Despite Valid Auth

Symptom: a `gh` command (e.g. `gh pr create`, `gh issue view`) fails with a 401 even though `gh auth status` reports valid keyring auth. Fix: `unset GITHUB_TOKEN` (or clear it in PowerShell: `Remove-Item Env:GITHUB_TOKEN`) and retry the command before assuming a deeper auth problem.

Lesson: lessons/gh-401-stale-token-env.md
