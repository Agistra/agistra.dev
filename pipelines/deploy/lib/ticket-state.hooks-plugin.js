/**
 * ticket-state.hooks-plugin.js — hook wiring for ticket-state-gate.js. Ships to
 * every hub tier, like secret-scan.hooks-plugin.js. Claude Code only: the other
 * editors have no hook before a tool call and rely on the drift check.
 */

import { upsertOwnedHook, hookHaystack } from './claude-hooks.js';

const SCRIPT =
	'${CLAUDE_PROJECT_DIR}/pipelines/deploy/lib/ticket-state-gate.js';

export const TICKET_STATE_PRE_TOOL_USE_MATCHER = 'Edit|Write|Bash|PowerShell';

function merge(settings, event, mode, entry) {
	return upsertOwnedHook(
		settings,
		event,
		(h) => hookHaystack(h).some((s) => s.includes('ticket-state-gate.js')),
		{
			...entry,
			hooks: [
				{
					type: 'command',
					command: 'node',
					args: [SCRIPT, mode],
					timeout: 10,
				},
			],
		},
	);
}

/**
 * PreToolUse gate on status edits and state commands, and the drift check at
 * session start. Idempotent.
 *
 * @param {object} settings
 * @returns {object}
 */
export function mergeTicketStateHooks(settings = {}) {
	const gated = merge(settings, 'PreToolUse', 'pretooluse', {
		matcher: TICKET_STATE_PRE_TOOL_USE_MATCHER,
	});
	return merge(gated, 'SessionStart', 'session-start', { matcher: 'startup' });
}
