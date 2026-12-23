import path from 'node:path';
import { readOptionalFile, readProfileIdentity } from './profiles.js';

/**
 * What the LangGraph Ops runtime can execute: the six tools bound in
 * runtime/langgraph/src/agistra_ops/agent.py (TOOLS). The prompt is built from
 * this list, never from the IDE session-start text, so it asks for nothing the
 * runtime cannot do. A runtime test keeps the names equal to agent.TOOLS.
 */
export const RUNTIME_CAPABILITIES = [
	{
		name: 'duckduckgo_search',
		does: 'search the web; results are text from outside the team',
	},
	{
		name: 'read_hub_file',
		does: 'read one file in the hub by relative path (never .env files, workspace.config.json or .git)',
	},
	{
		name: 'github_list_issues',
		does: 'list issues in a GitHub repository',
	},
	{
		name: 'github_get_issue',
		does: 'read one GitHub issue in full',
	},
	{
		name: 'github_create_issue',
		does: 'create a GitHub issue, only when the operator has switched GitHub writes on; otherwise the tool says it is off',
	},
	{
		name: 'github_close_issue',
		does: 'close a GitHub issue, only when the operator has switched GitHub writes on; otherwise the tool says it is off',
	},
];

// SOUL.md sections written for an IDE session (read files, run npm and node
// commands, load skills, write memory). None of that exists in the runtime.
const IDE_ONLY_SECTIONS = new Set([
	'Mode Invocation',
	'Session Start',
	'Skills',
	'Memory',
]);

// If the kept text still names IDE-only mechanics, fail the compile rather
// than ship a prompt that asks for what the runtime cannot do.
const IDE_ONLY_PATTERN = /\bnpm\b|\bnode\b|\bmemory\b|\bskills?\b|vault:/i;

// Sentence-level rewrites for lines inside kept sections.
const REWRITES = [
	[/ delivered via the `commercial-decision-triage` skill,/g, ','],
	[
		/Write to memory\./g,
		'Give the operator the text to save; you cannot save it yourself.',
	],
];

function stripIdeOnlyText(soulBody) {
	const parts = soulBody.split(/^(?=## )/m);
	const kept = parts.filter((part) => {
		const heading = /^## ([^\r\n]+)/.exec(part);
		return !(heading && IDE_ONLY_SECTIONS.has(heading[1].trim()));
	});
	let text = kept.join('');
	for (const [pattern, replacement] of REWRITES) {
		text = text.replace(pattern, replacement);
	}
	text = text
		.replace(/^[ \t]*<!--\s*vault:(?:start|end)\s*-->[ \t]*\r?\n/gm, '')
		.replace(/\n{3,}/g, '\n\n')
		.trimEnd();
	const leftover = IDE_ONLY_PATTERN.exec(text);
	if (leftover) {
		throw new Error(
			`Portable prompt still contains IDE-only text ("${leftover[0]}"); extend the section filter in compose-portable-prompt.js`,
		);
	}
	return text;
}

function runtimeSection(capabilities) {
	return [
		'## What this runtime can do',
		'You are running in the Ops chat runtime. You have exactly these tools and nothing else:',
		...capabilities.map(({ name, does }) => `- ${name}: ${does}`),
		"You cannot run commands, edit or create hub files, or update memory, tickets or run records. The runtime keeps this conversation's chat history so you can continue it; that is not a hub record.",
		'When the work would normally end in a saved record, such as a post-call debrief, a decision or next actions, do the thinking, then close the reply with a short block headed "Not saved" that holds the text for the operator to save by hand. Say plainly that nothing was written to the hub. Never say or imply that something was saved.',
	].join('\n');
}

/**
 * Build a plain-text, surface-agnostic system prompt for a profile — the
 * "portable prompt" gated by a manifest's `exports.generatePortablePrompt`
 * flag (schemas/agent.manifest.schema.json). Unlike the four IDE wrappers
 * (compose.js/compose-claude.js/compose-cursor.js/compose-codex.js), this is
 * not a markdown document meant for a human or an IDE agent-file loader — it
 * is fed directly to an LLM as a system message (LangGraph's `SystemMessage`,
 * see runtime/langgraph/src/agistra_ops/agent.py), so it renders as plain
 * prose, not headings/tables.
 *
 * Composed from the same source files the 4 IDE targets already use
 * (IDENTITY.md + SOUL.md + declared skills), so identity text is authored
 * exactly once and compiled per surface. No markdown-table skills
 * catalogue here — LangGraph tool availability is a plain list of names, not
 * a "read this file when this scenario applies" pointer (there is no
 * skills/ directory read-on-demand mechanism in the LangGraph runtime).
 *
 * @param {string} profileDir
 * @param {string} skillsRoot
 * @param {Array} _declaredSkills unused: the runtime cannot read skill files
 * @param {Array<{name: string, does: string}>} [capabilities]
 * @returns {string}
 */
export function buildPortablePrompt(
	profileDir,
	_skillsRoot,
	_declaredSkills,
	capabilities = RUNTIME_CAPABILITIES,
) {
	const identity = readProfileIdentity(profileDir);

	const soulPath = path.join(profileDir, 'SOUL.md');
	const soulContent = readOptionalFile(soulPath);
	if (!soulContent) {
		throw new Error(`Required profile file not found: ${soulPath}`);
	}
	const soulBody = stripIdeOnlyText(
		soulContent
			.replace(/^# [^\r\n]+\r?\n/, '')
			.replace(/^\r?\n/, '')
			.trimEnd(),
	);

	const openingLines = [`You are ${identity.name}, the ${identity.role}.`];
	if (identity.tagline) openingLines.push(identity.tagline);

	const sections = [
		openingLines.join('\n\n'),
		soulBody,
		runtimeSection(capabilities),
	];

	// Normalize to LF for cross-platform consistency
	return sections.join('\n\n').replace(/\r\n/g, '\n').trimEnd() + '\n';
}
