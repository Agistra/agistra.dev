/**
 * task-tracker-ref.js — a task's tracker reference and the hub's selected
 * tracker, shared by the `task` commands.
 */

import fs from 'node:fs';
import path from 'node:path';
import { foreignRef, parseGithubIssueRef } from './ticket-drift.js';
import {
	readHubConfig,
	projectRepoPath,
	trackerProjectName,
} from './project-aliases.js';
import {
	HUB_ROOT,
	activeTracker,
	hasProjectTrackers,
	projectTrackers,
	selectTracker,
} from './tracker.js';
import {
	findLabel,
	missingLabels,
	missingLabelMessage,
} from './github-labels.js';

/**
 * Extract the tracker reference from a task file's markdown body when no
 * YAML frontmatter field carries it. Every real task file in this
 * backlog documents its GitHub issue as a `**GitHub:** <url>` line in the
 * body, not frontmatter — `parseFrontmatter()` returns `meta: {}` for these
 * files, so `parseGithubIssueRef(meta.github ?? meta['github-issue'])` was
 * always called with `undefined` and the tracker mirror silently no-op'd on
 * every single transition.
 *
 * Matches the first `**GitHub:** ...` line and returns the raw remainder
 * of that line untouched (including any wrapping backticks, e.g.
 * `` **GitHub:** `https://...` `` as seen in some real task files) —
 * `parseGithubIssueRef()` already extracts the URL out of extra surrounding
 * characters, so no separate stripping step is needed here. Returns null
 * when no such line exists in the body.
 */
export function extractGithubBodyLine(body) {
	if (typeof body !== 'string') return null;
	const match = body.match(/^\*\*GitHub:\*\*\s*(.+)$/m);
	return match ? match[1].trim() : null;
}

/**
 * Resolve a task's tracker (GitHub issue) reference: prefers the canonical
 * YAML frontmatter field(s) (`github:` / `github-issue:`) and falls back to
 * the markdown-body `**GitHub:**` line when frontmatter carries
 * no usable reference — e.g. a placeholder like `**GitHub:** _not created
 * yet_` correctly resolves to null via `parseGithubIssueRef()`, not a thrown
 * error. Every tracker-ref resolution point in the task commands goes through this
 * one function so the fix applies consistently rather than being duplicated
 * per call site.
 */
export function resolveGithubRef(meta, body) {
	const fromFrontmatter = parseGithubIssueRef(
		meta.github ?? meta['github-issue'],
	);
	if (fromFrontmatter) return fromFrontmatter;
	return parseGithubIssueRef(extractGithubBodyLine(body));
}

/**
 * Build the mirror-skip message for a task file whose tracker reference
 * resolved to null via `resolveGithubRef`. Distinguishes two shapes:
 *
 *  - the `github`/`github-issue` frontmatter field is present and non-empty
 *    but the value can't be parsed by `parseGithubIssueRef` (e.g. a bare
 *    issue number with no repo, like `github-issue: 784`) — a tracker IS
 *    configured, so the message says so explicitly rather than the
 *    misleading "no tracker configured" wording.
 *  - no such field, or an empty one — "no tracker configured" (unchanged).
 *
 * Deliberately scoped to the frontmatter field only, not the markdown-body
 * `**GitHub:**` fallback: a placeholder body line (e.g. `_not created yet_`)
 * is present and non-empty too, but is an intentional "not linked yet" note,
 * not a broken reference — it keeps the existing "no tracker configured"
 * wording (see `resolveGithubRef`'s doc comment on that placeholder case).
 */
export function describeUnresolvedGithubRef(meta) {
	const frontmatterRaw = meta.github ?? meta['github-issue'];
	if (
		frontmatterRaw !== undefined &&
		frontmatterRaw !== null &&
		String(frontmatterRaw).trim() !== ''
	) {
		return `skipped (github-issue value could not be parsed: "${frontmatterRaw}")`;
	}
	return 'skipped (no tracker configured)';
}

/** The tracker of `project` (the hub's default without one). Throws when unusable. */
export function projectTracker(hubRoot, project) {
	return activeTracker({ ...(hubRoot ? { hubRoot } : {}), project });
}

/**
 * The tracker module a task's references belong to, or null when the
 * project's setting selects none that can be used (the commands that need it
 * report that when they reach the tracker).
 */
export function trackerFor(hubRoot, project) {
	try {
		return projectTracker(hubRoot, project);
	} catch {
		return null;
	}
}

/**
 * The reason the project's setting selects no usable tracker (unknown,
 * refused for the tier, contract missing), or null when one is selected. A
 * command that changes a task file checks this first, so a refused tracker
 * leaves the file untouched.
 */
export function trackerRefusal(hubRoot, project) {
	try {
		projectTracker(hubRoot, project);
		return null;
	} catch (err) {
		return `${err.message}. Nothing was changed.`;
	}
}

const TRACKER_WORDS = { github: 'GitHub', 'azure-devops': 'Azure DevOps' };

/**
 * `trackerRefusal`, only in a hub where a project has its own setting: for the
 * writes that did not check the setting before there were any.
 */
export function ownTrackerRefusal(hubRoot, project) {
	return hasProjectTrackers(readHubConfig(hubRoot ?? HUB_ROOT))
		? trackerRefusal(hubRoot, project)
		: null;
}

/**
 * In a hub with project settings, why a name that is neither a registered
 * project nor a ticket folder is refused: it would otherwise reach the hub's
 * default tracker. Null in any other case.
 */
export function unknownProjectRefusal(hubRoot, project, projectsRoot) {
	const config = readHubConfig(hubRoot ?? HUB_ROOT);
	if (!project || !hasProjectTrackers(config)) return null;
	const { name, matches } = trackerProjectName(config, project);
	if (matches || Object.hasOwn(config.projects, name)) return null;
	let folders = [];
	try {
		folders = fs.readdirSync(projectsRoot);
	} catch {
		// no tasks folder: only registered names are known
	}
	const wanted = project.toLowerCase();
	if (folders.some((f) => f.toLowerCase() === wanted)) return null;
	return `unknown project "${project}": the registered projects are ${Object.keys(config.projects).join(', ')}. Nothing was changed.`;
}

/**
 * Why a write to this task is refused: its reference belongs to the other
 * tracker than its project uses. Null otherwise, and always null in a hub
 * where no project has a tracker setting of its own (there a foreign
 * reference is skipped as before).
 */
export function foreignRefusal(hubRoot, project, meta, body) {
	const config = readHubConfig(hubRoot ?? HUB_ROOT);
	if (!hasProjectTrackers(config)) return null;
	const tracker = trackerFor(hubRoot, project);
	if (!tracker) return null;
	const found = foreignRef(meta, body, tracker);
	return found
		? `this ticket refers to ${/^[AEIO]/.test(found) ? 'an' : 'a'} ${found}, but project "${trackerProjectName(config, project).name}" uses ${TRACKER_WORDS[tracker.NAME]}. Fix the reference (task update-field) or the project's tracker setting. Nothing was changed.`
		: null;
}

/**
 * The project whose checkout the current directory belongs to (a worktree
 * counts as its main checkout), or null.
 */
function projectOfCheckout(config, hubRoot, execFn) {
	let main;
	try {
		const common = String(
			// Outside a checkout git's own message stays out of the refusal.
			execFn('git', ['rev-parse', '--git-common-dir'], {
				encoding: 'utf-8',
				stdio: ['ignore', 'pipe', 'ignore'],
			}),
		).trim();
		if (!common) return null;
		main = fs.realpathSync(path.dirname(path.resolve(common)));
	} catch {
		return null;
	}
	const same = (a) =>
		process.platform === 'win32'
			? a.toLowerCase() === main.toLowerCase()
			: a === main;
	for (const [project, info] of Object.entries(config?.projects ?? {})) {
		const root = projectRepoPath(hubRoot, info?.repoPath);
		try {
			if (root && same(fs.realpathSync(root))) return project;
		} catch {
			// a registered folder that is not there is not this one
		}
	}
	return null;
}

/**
 * Which project's tracker a command without a ticket or project argument asks:
 * the project of the current checkout; when there is none, any project if they
 * all use the same tracker.
 *
 * @returns {{ project?: string, fromCheckout?: boolean, error?: string }}
 *   no `project` and no `error`: the hub's default is the only one there is
 */
export function implicitProject(hubRoot, execFn) {
	const root = hubRoot ?? HUB_ROOT;
	const config = readHubConfig(root);
	if (!hasProjectTrackers(config)) return {};
	const here = projectOfCheckout(config, root, execFn);
	if (here) return { project: here, fromCheckout: true };
	const all = projectTrackers(config, { hubRoot: root });
	const keys = new Set(
		all.map((s) =>
			s.ok ? JSON.stringify([s.name, s.tracker.settings ?? null]) : s.error,
		),
	);
	if (keys.size === 1) return { project: all[0].project };
	return {
		error:
			'the projects of this hub use different trackers, so the project is needed: give --project <name>, or run this from the project checkout',
	};
}

/**
 * `{ tracker }` for a command that reports which tracker a project uses, so an
 * agent need not read the config file. Empty in a hub where no project has a
 * setting of its own: the output is then unchanged.
 */
export function trackerReport(hubRoot, project) {
	const config = hubRoot ? readHubConfig(hubRoot) : null;
	if (!hasProjectTrackers(config)) return {};
	const picked = selectTracker(config, { hubRoot, project });
	if (!picked.ok) return { tracker: { error: picked.error } };
	const { name } = trackerProjectName(config, project);
	const own = config.projects?.[name]?.tracker;
	const azure =
		picked.name === 'azure-devops'
			? (own ?? config.tracker)?.azureDevOps
			: null;
	return {
		tracker: {
			plugin: picked.name,
			...(azure ? { azureDevOps: azure } : {}),
			from: own ? `projects.${name}.tracker` : 'hub default',
		},
	};
}

/**
 * A task's work item reference as the hub's tracker reads it. A module that
 * knows its own task file field (Azure DevOps) resolves it; GitHub resolves
 * the `github` / `github-issue` field and the `**GitHub:**` body line.
 */
export function resolveTrackerRef(meta, body, tracker) {
	if (typeof tracker?.resolveRef === 'function') {
		return tracker.resolveRef(meta, body);
	}
	return resolveGithubRef(meta, body);
}

/** The mirror-skip message for a task whose reference did not resolve. */
export function describeUnresolvedRef(meta, tracker) {
	const field = tracker?.REF_FIELD;
	if (field) {
		const raw = meta[field];
		return raw !== undefined && raw !== null && String(raw).trim() !== ''
			? `skipped (${field} value could not be parsed: "${raw}")`
			: 'skipped (no tracker configured)';
	}
	return describeUnresolvedGithubRef(meta);
}

/** The options a tracker operation receives from a command. */
export function trackerOps({ execFn, hubRoot, trackerOpts, project }) {
	return {
		execFn,
		...(hubRoot ? { hubRoot } : {}),
		// Which project's tracker posts and reads (task-comment.js).
		...(project ? { trackerProject: project } : {}),
		...(trackerOpts ?? {}),
	};
}

/**
 * Message for the first of `labels` that the issue's repository lacks, or null
 * when none is missing or the repository's labels cannot be read (the move then
 * goes on as before). Only labels the hub itself defines are checked, through
 * `tracker` (the hub's selected one); a tracker without labels checks none.
 */
export function checkLabelsExist(githubRef, labels, execFn, tracker) {
	const repo = `${githubRef.owner}/${githubRef.repo}`;
	const known = labels.filter((l) => findLabel(l));
	if (known.length === 0) return null;
	const missing = missingLabels(repo, known, execFn, tracker);
	if (!missing || missing.length === 0) return null;
	return missingLabelMessage(missing[0], repo);
}
