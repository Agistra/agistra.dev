# Closing a started agent

How each editor closes an agent you started. The agents you started are the ones you dispatched in this session; the editor's agent list shows them.

- **Claude Code:** end the background task with `TaskStop` and the agent's task id (from the start reply or the list of background tasks). A subagent that already returned its result is closed. A started agent may not have `TaskStop`, so it ends its own commands before it reports.
- **Codex:** ask Codex in plain words to close the agent, or close its thread from `/agent`; with multi-agent on, the `close_agent` tool does the same. `/agent` lists the open threads. An agent that is still working gets a message to push its work and report first.
- **Cursor:** open the "Working" pill above the chat input and choose the all-agents button, or press Esc and end each subagent from its own chat. The chat's own button ends the parent's turn and leaves its subagents running. A card stuck on "Starting up" is left to the editor: restart the window, check the list again and say so in your report.
- **GitHub Copilot:** end the chat request with the chat's cancel button; a subagent ends when it returns its result. A cloud coding-agent session ends from the agents panel on GitHub. The chat has no per-agent close, so check from the worktree that nothing it started still runs and tell the team lead.

Where the editor offers no close, tell the team lead which agent is still open and where it runs, and end whatever it left running from its worktree by process id.
