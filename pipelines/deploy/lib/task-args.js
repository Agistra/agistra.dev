/**
 * task-args.js — reading the arguments of the `task` commands.
 */

export function parsePostMergeFlags(args) {
	const out = { sweep: false, apply: false };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--sweep') out.sweep = true;
		else if (a === '--apply') out.apply = true;
		else if (a === '--project' || a === '--ticket') {
			const v = args[++i];
			if (!v || v.startsWith('--')) return { error: `${a} needs a value` };
			out[a.slice(2)] = v;
		} else if (a.startsWith('--'))
			return { error: `post-merge-check: unknown flag ${a}` };
		else if (out.pr === undefined) out.pr = a;
		else return { error: `post-merge-check: unexpected argument ${a}` };
	}
	if (out.apply && !out.sweep) {
		return {
			error:
				'--apply only goes with --sweep (a single PR always closes its ticket)',
		};
	}
	if (out.sweep && out.pr !== undefined) {
		return { error: '--sweep takes no PR number' };
	}
	return out;
}

export function parseFlags(args) {
	const idx = args.indexOf('--state');
	const state = idx !== -1 ? args[idx + 1] : undefined;
	return { state };
}

export function parseQaReportFlags(args) {
	const gapsIdx = args.indexOf('--gaps');
	const findingsIdx = args.indexOf('--findings');
	const evidenceIdx = args.indexOf('--evidence');
	return {
		evidencePath: evidenceIdx !== -1 ? args[evidenceIdx + 1] : undefined,
		gapsPath: gapsIdx !== -1 ? args[gapsIdx + 1] : undefined,
		findingsPath: findingsIdx !== -1 ? args[findingsIdx + 1] : undefined,
	};
}

/**
 * Extract `create` command flags from args. Covers every optional
 * frontmatter field the active storage plugin's create-task contract names
 * (the files under `skills/agent-foundations/storage/`): `--status`,
 * `--verifier`, `--github-issue`, `--fail-count`, `--parked`, `--agent`,
 * `--model`, `--prs`, `--token-budget` map to scalar fields; `--skills` maps to a
 * comma-separated array field (matching `serializeFrontmatter`'s existing
 * array-value handling). Returns `{ fields, rest }` where `rest` is the
 * remaining positional args (`<project> <id> <slug>`) with every recognized
 * flag and its value stripped out.
 */
const CREATE_FLAG_FIELDS = {
	'--status': 'status',
	'--verifier': 'verifier',
	'--github-issue': 'github-issue',
	'--azure-devops': 'azure-devops',
	'--fail-count': 'fail-count',
	'--parked': 'parked',
	'--agent': 'agent',
	'--model': 'model',
	'--prs': 'prs',
	'--token-budget': 'token-budget',
};

export function parseCreateFlags(args) {
	const fields = {};
	let rest = [...args];

	for (const [flag, field] of Object.entries(CREATE_FLAG_FIELDS)) {
		const idx = rest.indexOf(flag);
		if (idx !== -1) {
			fields[field] = rest[idx + 1];
			rest = [...rest.slice(0, idx), ...rest.slice(idx + 2)];
		}
	}

	const skillsIdx = rest.indexOf('--skills');
	if (skillsIdx !== -1) {
		fields.skills = rest[skillsIdx + 1]
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);
		rest = [...rest.slice(0, skillsIdx), ...rest.slice(skillsIdx + 2)];
	}

	return { fields, rest };
}

/**
 * Extract `--github <url>` flag from transition command args.
 * Returns { github: url, rest } where rest is the args with the flag removed,
 * or { github: undefined, rest } if no flag is present.
 * `--override <reason>` and `--by <role>` come out too; a flag with no value
 * is passed on as '' so it is refused, not ignored.
 */
export function parseTransitionFlags(argv) {
	const extra = {};
	let args = argv;
	for (const name of ['override', 'by']) {
		const at = args.indexOf(`--${name}`);
		if (at === -1) continue;
		const value = args[at + 1];
		const taken = value === undefined || value.startsWith('--') ? 1 : 2;
		extra[name] = taken === 2 ? value : '';
		args = [...args.slice(0, at), ...args.slice(at + taken)];
	}
	// `--azure-devops <url>` sets the `azure-devops` field the same way.
	const flag = args.includes('--azure-devops') ? '--azure-devops' : '--github';
	const githubIdx = args.indexOf(flag);
	if (githubIdx === -1) {
		return { ...extra, github: undefined, rest: args };
	}
	const url = args[githubIdx + 1];
	const rest = [...args.slice(0, githubIdx), ...args.slice(githubIdx + 2)];
	return {
		...extra,
		github: url,
		field: flag === '--github' ? 'github' : 'azure-devops',
		githubMissingValue: url === undefined,
		rest,
	};
}

/**
 * Extract a global `--projects-root <path>` flag from anywhere in argv and
 * strip it out, returning the remaining positional/flag argv untouched
 * This flag can appear before or after the command name — e.g.
 * `task transition <id> <state> --projects-root <path>` — so it must be
 * pulled out once, up front, before per-command positional parsing runs.
 *
 * Without this step every command silently ignored `--projects-root`
 * (task-cli.js always fell back to the cwd-relative `DEFAULT_PROJECTS_ROOT`,
 * and the literal flag/value tokens leaked into positional args), which is
 * the root cause of the cross-repo resolution failures.
 */
export function extractProjectsRootFlag(argv) {
	const idx = argv.indexOf('--projects-root');
	if (idx === -1)
		return { present: false, projectsRoot: undefined, rest: argv };
	const value = argv[idx + 1];
	const rest = [...argv.slice(0, idx), ...argv.slice(idx + 2)];
	return { present: true, projectsRoot: value, rest };
}

/**
 * Extract a global `--hub-root <path>` flag from anywhere in argv and strip
 * it out, mirroring `extractProjectsRootFlag`'s extraction pattern exactly.
 * `--hub-root` is an opt-in convenience: when given (and
 * `--projects-root` is not), `runCli` derives the effective `projectsRoot`
 * from the target hub's own `workspace.config.json` `hubType` instead of
 * requiring the caller to know and spell out the hub's tier-specific tasks
 * subpath (e.g. `vault/Tasks` for vault-backed tiers) by hand every time.
 */
export function extractHubRootFlag(argv) {
	const idx = argv.indexOf('--hub-root');
	if (idx === -1) return { present: false, hubRoot: undefined, rest: argv };
	const value = argv[idx + 1];
	const rest = [...argv.slice(0, idx), ...argv.slice(idx + 2)];
	return { present: true, hubRoot: value, rest };
}

/**
 * Commands whose first argument names a project (`list`, `waves`, `create`)
 * or a ticket id (`read`, `update-field`, `append-section`, `qa-report`,
 * `dispatch-context`, `transition`). `create` and `transition` are passed
 * their arguments with flags already taken out.
 */
const PROJECT_FIRST_COMMANDS = new Set(['list', 'waves', 'create']);

const TICKET_FIRST_COMMANDS = new Set([
	'read',
	'transition',
	'update-field',
	'append-section',
	'qa-report',
	'dispatch-context',
	'create-pr',
]);

/**
 * The command's arguments with a project alias in the first argument replaced
 * by the project's current name: the whole argument for a project, the part
 * before `#` for a `<project>#<query>` ticket id. A file path is left alone.
 */
export function canonicalTaskArgs(cmd, args, canonicalProject) {
	if (args.length === 0 || typeof args[0] !== 'string') return args;
	const [first, ...others] = args;
	if (PROJECT_FIRST_COMMANDS.has(cmd) && !first.startsWith('--'))
		return [canonicalProject(first), ...others];
	if (TICKET_FIRST_COMMANDS.has(cmd) && !first.endsWith('.md')) {
		const hash = first.indexOf('#');
		if (hash > 0)
			return [
				`${canonicalProject(first.slice(0, hash))}${first.slice(hash)}`,
				...others,
			];
	}
	return args;
}
