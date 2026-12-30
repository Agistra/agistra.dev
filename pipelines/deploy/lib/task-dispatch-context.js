/**
 * task-dispatch-context.js — `task dispatch-context`, and where the skill files
 * it reads are.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseFrontmatter, loadSkillContent } from './tasks.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
} from './task-ids.js';
import { trackerReport } from './task-tracker-ref.js';

// Skills live in this repo, regardless of which
// project repo `--projects-root` points at — so the default is resolved
// relative to this module's own location, not the CLI process cwd.
const __taskCliDir = path.dirname(fileURLToPath(import.meta.url));
/**
 * Find the skills folder for a hub root. A deployed hub keeps skills in
 * `<hub>/skills`; the source repo keeps them in `<hub>/agents/skills`. The
 * deployed layout is tried first. When neither exists, the source-repo path
 * is returned so the "skill not found" error names a real location.
 */
export function resolveSkillsRoot(hubRoot, fsMod = fs) {
	const deployed = path.join(hubRoot, 'skills');
	if (fsMod.existsSync(deployed)) return deployed;
	return path.join(hubRoot, 'agents', 'skills');
}

export const DEFAULT_SKILLS_ROOT = resolveSkillsRoot(
	path.resolve(__taskCliDir, '..', '..', '..'),
);

/**
 * Verifier field → the terminal state Builder/Tester's dispatch prompt must
 * drive the ticket to, per `task-automation-flow`'s transition table
 * (`verifier: Tester`/`Automated` → `state:ready-for-qa`;
 * `verifier: Architect` → `state:ready-for-review`, no separate QA phase).
 */
const VERIFIER_TERMINAL_STATE = {
	Tester: 'state:ready-for-qa',
	Automated: 'state:ready-for-qa',
	Architect: 'state:ready-for-review',
};

/**
 * Extract the mandatory ticket-state-ownership paragraph verbatim from
 * `task-automation-flow`'s SKILL.md content (the blockquote directly under
 * the "## Mandatory dispatch inclusion: ticket-state ownership" heading).
 * Read live from the skill file at call time — never duplicated as a string
 * literal in this CLI — so an edit to the skill text is picked up
 * automatically and never silently drifts out of sync with the CLI (AC 1, 5).
 * Returns null if the heading or its blockquote can't be found (the skill's
 * shape changed) rather than falling back to a stale copy.
 */
export function extractStateOwnershipParagraph(skillText) {
	if (typeof skillText !== 'string') return null;
	const lines = skillText.split(/\r?\n/);
	const headingIdx = lines.findIndex(
		(l) =>
			l.trim() === '## Mandatory dispatch inclusion: ticket-state ownership',
	);
	if (headingIdx === -1) return null;

	const quoteLines = [];
	for (let i = headingIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith('>')) {
			quoteLines.push(line.replace(/^>\s?/, ''));
		} else if (quoteLines.length > 0) {
			break;
		}
	}
	if (quoteLines.length === 0) return null;
	return quoteLines.join('\n').trim();
}

/**
 * Extract the worktree-isolation reminder verbatim from `agent-foundations`'s
 * SKILL.md content (the "Never mutate the team lead's default local
 * checkout..." bullet under "## Security Baseline"). Same live-read-at-
 * call-time sourcing as `extractStateOwnershipParagraph` — never duplicated
 * as a string literal here (AC 3, 5).
 */
export function extractWorktreeIsolationReminder(skillText) {
	if (typeof skillText !== 'string') return null;
	const lines = skillText.split(/\r?\n/);
	const headingIdx = lines.findIndex(
		(l) => l.trim() === '## Security Baseline',
	);
	if (headingIdx === -1) return null;

	let bulletStart = -1;
	for (let i = headingIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith('## ')) break; // left the Security Baseline section
		if (/^-\s+Never mutate the team lead's default local checkout/.test(line)) {
			bulletStart = i;
			break;
		}
	}
	if (bulletStart === -1) return null;

	const bulletLines = [lines[bulletStart].replace(/^-\s+/, '')];
	for (let i = bulletStart + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === '' || line.startsWith('- ') || line.startsWith('## '))
			break;
		bulletLines.push(line.trim());
	}
	return bulletLines.join(' ').trim();
}

/**
 * `task dispatch-context <id>` — assemble the
 * mechanically-derivable parts of a Builder/Tester dispatch prompt: the
 * ticket file content, its issue link, the verifier-appropriate terminal
 * state, and two mandatory paragraphs (ticket-state ownership,
 * worktree-isolation) read live from their source skill files so a skill-text
 * edit never requires a CLI code change (AC 1, 3, 5).
 *
 * Read-only — no dispatch side effects, no Agent tool invocation (AC 4).
 * Output is meant to be pasted/concatenated into the actual dispatch prompt;
 * Architect still adds task-specific instructions, anchors, and scope notes
 * (AC 2) — this command does not attempt to template the whole prompt.
 */
export function dispatchContext(
	id,
	{
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		skillsRoot = DEFAULT_SKILLS_ROOT,
		fsMod = fs,
		hubRoot,
	} = {},
) {
	const resolved = resolveTask(id, { projectsRoot, fsMod });
	const taskPath = resolved.path;
	if (!taskPath || !fsMod.existsSync(taskPath)) {
		return unresolvedResult(id, resolved);
	}
	const { project } = resolved;

	const raw = fsMod.readFileSync(taskPath, 'utf-8');
	const { meta } = parseFrontmatter(raw);

	const verifier = meta.verifier;
	const terminalState = VERIFIER_TERMINAL_STATE[verifier];
	if (!terminalState) {
		return {
			ok: false,
			error: `unsupported or missing verifier "${verifier ?? '(none)'}" on ${id} — expected "Tester", "Automated", or "Architect"`,
			path: taskPath,
		};
	}

	const automationFlowText = loadSkillContent(
		skillsRoot,
		'task-automation-flow',
	);
	const stateOwnershipParagraph =
		extractStateOwnershipParagraph(automationFlowText);
	if (!stateOwnershipParagraph) {
		return {
			ok: false,
			error:
				"could not extract the ticket-state-ownership paragraph from task-automation-flow's SKILL.md — its heading/blockquote shape may have changed",
			path: taskPath,
		};
	}

	const agentFoundationsText = loadSkillContent(
		skillsRoot,
		'agent-foundations',
	);
	const worktreeIsolationReminder =
		extractWorktreeIsolationReminder(agentFoundationsText);
	if (!worktreeIsolationReminder) {
		return {
			ok: false,
			error:
				"could not extract the worktree-isolation reminder from agent-foundations's SKILL.md Security Baseline — its shape may have changed",
			path: taskPath,
		};
	}

	return {
		ok: true,
		project,
		path: taskPath,
		id,
		verifier,
		terminalState,
		issueLink:
			meta.github ?? meta['github-issue'] ?? meta['azure-devops'] ?? null,
		ticketContent: raw,
		stateOwnershipParagraph,
		worktreeIsolationReminder,
		...trackerReport(hubRoot, project),
	};
}
