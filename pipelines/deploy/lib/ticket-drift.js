/**
 * ticket-drift.js — ticket-lifecycle state drift detection.
 *
 * Scans local task files for a `github:` frontmatter field, fetches the
 * corresponding GitHub issue's `state:*` label(s) via `gh issue view`, and
 * flags five concrete drift shapes observed in real backlog incidents
 * (see agents/skills/task-automation-flow/SKILL.md "Mandatory dispatch inclusion"
 * section):
 *
 *   1. mismatch            — local `status:` and the GitHub `state:*` label disagree.
 *   2. zero-label          — local `status:` is past the initial pre-dispatch state
 *                            but the GitHub issue carries zero `state:*` labels at all.
 *   3. stale-open          — task filename infix is `qa-passed` or `done` but the
 *                            GitHub issue is still OPEN.
 *   4. stale-todo          — task filename infix is a pre-dispatch state (`todo`,
 *                            `ready-for-implementation`) but the GitHub issue is
 *                            CLOSED with stateReason COMPLETED.
 *   5. missing-tracker-ref — local `status:` is a canonical, currently-dispatched
 *                            state (TRACKED_DISPATCH_STATES below — a positive
 *                            allowlist, not the negative pre-dispatch exclusion the
 *                            other four shapes use), the tracker resolves as
 *                            configured for the project (see detectMissingTrackerRefs
 *                            below), but the task file has no `github:` field at all.
 *                            Shapes 1-4 only ever run on files that already HAVE a
 *                            `github:` field; shape 5 is the inverse — it catches a
 *                            reference that should exist but was never created).
 *
 *   6. tracker-closed-local-open — the GitHub issue is CLOSED/COMPLETED but the
 *                            local `status:` is not a closed state (a merge closed
 *                            the issue; nobody ran `task transition <id> closed`).
 *   7. local-closed-issue-open — a task filed under `done/` whose issue is still OPEN.
 *
 * The tracker reference is read from `github:` or `github-issue:` (the field
 * the vault-hub tracker plugin writes; see task-cli.js). Both are accepted.
 *
 * Task files with no tracker field are ignored by shapes 1-4 — no tracker
 * reference to drift-check against for those four (consistent with
 * the Mirror Update Obligation in ticket-lifecycle-mode/reference/tracker.md). Shape 5, below, is
 * the dedicated check for exactly those files.
 *
 * The tasks directory is NOT hardcoded to a repo-relative path. In real usage
 * this tool (built and shipped from the source repository) is
 * pointed at task files that live in a separate workspace repo — see the
 * `--tasks-dir` CLI flag / `tasksDir` option below. The default
 * (`projects/agistra-agent-profiles` relative to cwd) only applies when the
 * directory happens to be co-located; the real cross-repo case always
 * requires the explicit override.
 */
import { installCrashReporter } from './error-sources.js';
import { npmCommand } from './npm-command.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeTracker, hasProjectTrackers, selectTracker } from './tracker.js';
import {
	parseFrontmatter,
	filenameInfix,
	statusToInfix,
	doneTasksDir,
	droppedTasksDir,
} from './tasks.js';
import { resolveTasksRoot } from './memory-root.js';
import { readJsonSafe } from '../wizard.js';
import { canonicalProjectName } from './project-aliases.js';
import { effectiveHubType, isHubRoot } from './hub-type.js';
import {
	listProjectFolders,
	projectTaskDir,
	taskDirContext,
} from './vault-layout.js';

/**
 * Local `status:` values that represent the pre-dispatch state — i.e. no
 * lifecycle transition has happened yet, so zero GitHub labels is expected
 * and NOT drift. `state:ready-for-implementation` is the canonical name per
 * ticket-lifecycle-mode; `state:todo` is the token actually used by task
 * files in this backlog today — both are
 * treated as pre-dispatch to avoid false positives against real files.
 */
const PRE_DISPATCH_STATES = [
	'state:ready-for-implementation',
	'state:todo',
	// Bare legacy `todo`: statusToInfix already maps it to the pre-dispatch
	// infix, so treating it as dispatched here made every bare-`todo` ticket
	// whose issue has no state:* label a false zero-label-but-dispatched.
	'todo',
];

/**
 * Local `status:` values that mean the task is finished. A CLOSED/COMPLETED
 * tracker issue next to any other status is tracker-closed-local-open drift.
 */
const CLOSED_LOCAL_STATES = ['closed', 'done', 'state:done', 'dropped'];

/**
 * The tracker reference of a task: `github:` (repo-files hubs) or
 * `github-issue:` (vault hubs, written by the tracker plugin). Same read as
 * task-cli.js.
 */
export function trackerField(meta) {
	return meta.github ?? meta['github-issue'];
}

/**
 * Filename infixes that correspond to pre-dispatch states. Used by the
 * stale-todo check: if the infix says the ticket hasn't been dispatched yet
 * but the GitHub issue is already CLOSED/COMPLETED, that's drift.
 */
const PRE_DISPATCH_INFIXES = ['todo', 'ready-for-implementation'];

/**
 * Canonical, currently-dispatched (not pre-dispatch, not closed) `status:` values
 * per ticket-lifecycle-mode's State Vocabulary table. Used as a **positive
 * allowlist** by detectMissingTrackerRefs (shape 5) rather than the negative
 * PRE_DISPATCH_STATES exclusion the other four shapes use — deliberately, because
 * shape 5 is the first shape in this file to ever look at task files with no
 * `github:` field, and this repo's real backlog has ~50 legacy task files
 * predating the tracker-creation rule (ba990dc, 2026-07-11) whose `status:` values
 * are non-canonical or malformed (`undefined` from parse failure, `todo` bare,
 * `superseded`, `discussion-needed`, `active`, `state:done`,
 * `state:closed-superseded`, etc.) — confirmed via a real `--tasks-dir` run against
 * this repo's own backlog during development.
 * A negative exclusion (flag anything not in PRE_DISPATCH_STATES) swept all of
 * those legacy/malformed values in as false positives. This allowlist instead
 * only fires for a status this schema actually recognises as "dispatched, not yet
 * closed" — new tickets past pre-dispatch are covered; ambiguous/legacy/malformed
 * status values are not, consistent with the Tracker Creation Obligation's own
 * going-forward-only caveat.
 */
const TRACKED_DISPATCH_STATES = [
	'state:in-progress',
	'state:ready-for-review',
	'state:ready-for-qa',
	'state:changes-requested',
	'state:qa-passed',
];

const STALE_OPEN_INFIXES = ['qa-passed', 'done'];

/**
 * Extract an owner/repo + issue number from a `github:` frontmatter value.
 * Accepts a full issue URL (e.g. https://github.com/owner/repo/issues/<n>)
 * or the short form `owner/repo#<n>`. A bare number is deliberately not
 * resolvable: it carries no repository.
 * Returns null if the value matches neither form.
 */
export function parseGithubIssueRef(value) {
	if (!value) return null;
	const text = String(value);
	const urlMatch = text.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
	if (urlMatch) {
		return {
			owner: urlMatch[1],
			repo: urlMatch[2],
			number: parseInt(urlMatch[3], 10),
		};
	}
	// The leading boundary keeps the tail of a longer URL (`.../repo#5` after a
	// slash) from being read as `owner/repo#5`.
	const shortMatch = text.match(
		/(?:^|[\s`'"(<])([\w.-]+)\/([\w.-]+)#(\d+)(?![\w])/,
	);
	if (shortMatch) {
		return {
			owner: shortMatch[1],
			repo: shortMatch[2],
			number: parseInt(shortMatch[3], 10),
		};
	}
	return null;
}

/**
 * Default GitHub issue fetcher — shells out to `gh issue view`.
 * Returns { state: 'OPEN'|'CLOSED', stateReason: string|null, labels: string[] } or throws.
 *
 * @param {{owner:string, repo:string, number:number}} ref
 * @param {function} [execFn] Injectable exec (defaults to execFileSync).
 */
export function fetchIssueState(
	ref,
	execFn = execFileSync,
	tracker = activeTracker(),
) {
	return tracker.readItemState(ref, { execFn });
}

/**
 * Scan a tasks directory for `*.md` task files with a `github:` frontmatter
 * field. Returns an array of { file, filePath, meta, githubRef }.
 * Files with no `github:` field, or whose `github:` value isn't a
 * recognisable GitHub issue URL, are skipped (not returned).
 */
export function scanTaskFiles(tasksDir, fsMod = fs) {
	if (!fsMod.existsSync(tasksDir)) return [];
	const files = fsMod.readdirSync(tasksDir).filter((f) => f.endsWith('.md'));
	const results = [];
	for (const file of files) {
		const filePath = path.join(tasksDir, file);
		const raw = fsMod.readFileSync(filePath, 'utf-8');
		const { meta } = parseFrontmatter(raw);
		const githubRef = parseGithubIssueRef(trackerField(meta));
		if (!githubRef) continue;
		results.push({ file, filePath, meta, githubRef });
	}
	return results;
}

/**
 * Like scanTaskFiles, for the `done/` subfolder of a project's task folder.
 * Entries carry `inDone: true`. Only the closed-vs-open checks run on them
 * (see detectDoneEntryDrift): a finished task has no state:* label to compare.
 */
export function scanDoneTaskFiles(tasksDir, fsMod = fs) {
	return scanTaskFiles(doneTasksDir(tasksDir), fsMod).map((e) => ({
		...e,
		inDone: true,
	}));
}

/**
 * Read `workspace.config.json` from the hub root. Returns null when the file is
 * absent or unreadable/invalid JSON — never throws. Mirrors the equivalent local
 * helper in graph-cli.js/bootstrap.js (no shared util module exists for this yet;
 * each lib file that needs it keeps its own small copy, consistent with existing
 * precedent in this repo).
 */
export function readWorkspaceConfig(hubRoot, fsMod = fs) {
	const configPath = path.join(hubRoot, 'workspace.config.json');
	if (!fsMod.existsSync(configPath)) return null;
	try {
		return JSON.parse(fsMod.readFileSync(configPath, 'utf-8'));
	} catch {
		return null;
	}
}

/**
 * Resolve a known `owner/repo` for a project using detect-configured **path (a)
 * only** — the common, non-interactive case defined in
 * the Tracker Plugin Contract (ticket-lifecycle-mode/reference/tracker.md) and
 * trackers/github.md:
 *
 *   1. `workspace.config.json` → `projects.<name>.githubRepo`, or
 *   2. an existing `github:` reference already present on any other task file
 *      scanned for this project.
 *
 * Path (b) (the bootstrap fallback — a project's first-ever ticket, resolved via
 * `git remote -v` against the real repo checkout and/or asking a human for the
 * repo path) is intentionally NOT attempted here: this is a batch/CI-style check
 * with no repo checkout path and no human to ask. A project's first-ever ticket is
 * therefore not resolvable by this function and is not flagged as drift — see
 * `detectMissingTrackerRefs` below.
 */
export function resolveKnownGithubRepo({
	workspaceConfig,
	projectName,
	existingRefs,
}) {
	// A renamed project's old name (projects.<name>.aliases) reads the new entry.
	const declared =
		workspaceConfig?.projects?.[
			canonicalProjectName(workspaceConfig, projectName)
		]?.githubRepo;
	if (declared) return declared;
	if (existingRefs.length > 0) {
		const ref = existingRefs[0];
		return `${ref.owner}/${ref.repo}`;
	}
	return null;
}

/**
 * Detect task files whose `status:` is one of TRACKED_DISPATCH_STATES (a canonical,
 * currently-dispatched, not-yet-closed state) but carry no tracker reference at all,
 * for a project where the tracker resolves as configured. This is the inverse of
 * scanTaskFiles/detectEntryDrift above, which only ever operate on files that
 * already HAVE a `github:` reference — those four drift shapes are structurally
 * incapable of catching "a reference should exist here but doesn't" (see
 * the Tracker Creation Obligation in ticket-lifecycle-mode/reference/tracker.md
 * for the rule this enforces mechanically).
 *
 * Deliberately a **positive allowlist** (TRACKED_DISPATCH_STATES), not the negative
 * PRE_DISPATCH_STATES exclusion the other four shapes use — see the comment on
 * TRACKED_DISPATCH_STATES above for why: a negative exclusion swept in ~50 legacy
 * task files with non-canonical/malformed `status:` values as false positives when
 * this was tested against this repo's real backlog during development.
 *
 * "Tracker configured" here means both of these hold (agents decide it from the
 * Tracker section of ticket-lifecycle-mode/SKILL.md):
 *   1. `workspace.config.json`'s `githubWorkflows.enabled` must be `true` — a
 *      `false`/absent value skips this check entirely, regardless of anything else.
 *   2. An owner/repo must already be knowable via `resolveKnownGithubRepo` (detect-
 *      configured path (a) only — see above). When neither source resolves a repo
 *      (the project's first-ever ticket, not yet bootstrapped), this check returns
 *      no drift rather than guessing.
 *
 * @param {object} options
 * @param {string} options.tasksDir
 * @param {string} options.projectName
 * @param {object|null} options.workspaceConfig  Already-parsed workspace.config.json (or null).
 * @param {object} [options.fsMod]
 * @returns {Array<{file:string, description:string}>}
 */
export function detectMissingTrackerRefs({
	tasksDir,
	projectName,
	workspaceConfig,
	fsMod = fs,
}) {
	if (workspaceConfig?.githubWorkflows?.enabled !== true) return [];
	if (!fsMod.existsSync(tasksDir)) return [];

	const files = fsMod.readdirSync(tasksDir).filter((f) => f.endsWith('.md'));
	const parsed = files.map((file) => {
		const raw = fsMod.readFileSync(path.join(tasksDir, file), 'utf-8');
		const { meta } = parseFrontmatter(raw);
		return { file, meta };
	});

	const existingRefs = parsed
		.map(({ meta }) => parseGithubIssueRef(trackerField(meta)))
		.filter(Boolean);

	const knownRepo = resolveKnownGithubRepo({
		workspaceConfig,
		projectName,
		existingRefs,
	});
	if (!knownRepo) return [];

	const drifts = [];
	for (const { file, meta } of parsed) {
		if (trackerField(meta)) continue;
		if (!TRACKED_DISPATCH_STATES.includes(meta.status)) continue;
		drifts.push({
			file,
			description: `${file}: local status "${meta.status}" but no tracker reference field is set, even though the tracker resolves as configured for this project (missing-tracker-ref)`,
		});
	}
	return drifts;
}

/**
 * Detect drift for a single task entry (as returned by scanTaskFiles) given
 * the already-fetched GitHub issue state. Returns a drift description
 * string, or null if no drift found.
 *
 * Shapes 3 (stale-open) and 4 (stale-todo) rely on a state key derived from
 * the filename infix on repo-files-style directories. On vault-shaped
 * directories (where filenames carry no infix — `task_<id>_<slug>.md`), the
 * infix is absent (`filenameInfix` returns null) and the effective state key
 * is derived from the `status:` frontmatter field instead via `statusToInfix`.
 */
export function detectEntryDrift(entry, issueState) {
	const { file, meta } = entry;
	const localStatus = meta.status;
	const stateLabels = issueState.labels.filter((l) => l.startsWith('state:'));

	// Shape 1: status/label mismatch (only meaningful when at least one state:* label present)
	if (stateLabels.length > 0 && !stateLabels.includes(localStatus)) {
		return `${file}: local status "${localStatus}" does not match GitHub label(s) "${stateLabels.join(', ')}" (status/label mismatch)`;
	}

	// Derive the effective state key for infix-based checks (shapes 3 and 4).
	// On repo-files directories the infix is embedded in the filename.
	// On vault-shaped directories (or any filename without an infix), fall back
	// to deriving the effective key from the `status:` frontmatter field.
	const infix = filenameInfix(file) ?? statusToInfix(localStatus);

	// Shape 3: stale-open — checked before the zero-label case so a done/qa-passed
	// ticket left OPEN is reported with the more specific "stale-open" reason,
	// even when it also happens to carry zero state:* labels.
	if (STALE_OPEN_INFIXES.includes(infix) && issueState.state === 'OPEN') {
		return `${file}: filename infix "${infix}" but GitHub issue is still OPEN (stale-open)`;
	}

	// Shape 4: stale-todo — filename infix says pre-dispatch but the GitHub issue
	// is already CLOSED/COMPLETED. Inverse of stale-open.
	if (
		PRE_DISPATCH_INFIXES.includes(infix) &&
		issueState.state === 'CLOSED' &&
		issueState.stateReason === 'COMPLETED'
	) {
		return `${file}: filename infix "${infix}" but GitHub issue is CLOSED/COMPLETED (stale-todo)`;
	}

	// Shape 6: tracker-closed-local-open — the issue was closed as completed but
	// the local task never moved to a closed state.
	if (
		issueState.state === 'CLOSED' &&
		issueState.stateReason === 'COMPLETED' &&
		!CLOSED_LOCAL_STATES.includes(localStatus)
	) {
		return `${file}: GitHub issue is CLOSED/COMPLETED but local status is "${localStatus}" (tracker-closed-local-open)`;
	}

	// Shape 2: zero-label-but-dispatched
	if (
		stateLabels.length === 0 &&
		!PRE_DISPATCH_STATES.includes(localStatus) &&
		!CLOSED_LOCAL_STATES.includes(localStatus)
	) {
		return `${file}: local status "${localStatus}" but GitHub issue has zero state:* labels (zero-label-but-dispatched)`;
	}

	return null;
}

/**
 * Drift for a task filed under `done/`: the only check is that its issue is
 * not still OPEN (shape 7). Returns a description or null.
 */
export function detectDoneEntryDrift(entry, issueState) {
	if (issueState.state === 'OPEN') {
		return `${entry.file}: task is closed locally (done/) but GitHub issue is still OPEN (local-closed-issue-open)`;
	}
	return null;
}

/**
 * Run drift detection across every `github:`-tracked task file in tasksDir, plus
 * (when `projectName` is supplied) the missing-tracker-ref check from
 * detectMissingTrackerRefs above.
 *
 * `projectName` is optional and backward compatible: omitting it (as every
 * pre-existing caller/test does) skips the missing-tracker-ref check entirely —
 * only the four existing `github:`-tracked drift shapes run, unchanged.
 *
 * @param {object} options
 * @param {string} options.tasksDir
 * @param {string} [options.projectName]  Enables the missing-tracker-ref check when set.
 * @param {object|null} [options.workspaceConfig]  Already-parsed workspace.config.json (or null).
 * @param {object} [options.fsMod]
 * @param {function} [options.fetchIssue] Injectable (ref) => {state, labels}. Defaults to fetchIssueState.
 * @returns {Array<{file:string, description:string}>}
 */
export function runDriftCheck({
	tasksDir,
	projectName,
	workspaceConfig = null,
	fsMod = fs,
	fetchIssue = (ref) => fetchIssueState(ref),
}) {
	const entries = [
		...scanTaskFiles(tasksDir, fsMod),
		...scanDoneTaskFiles(tasksDir, fsMod),
	];
	const drifts = [];
	for (const entry of entries) {
		let issueState;
		try {
			issueState = fetchIssue(entry.githubRef);
		} catch (err) {
			drifts.push({
				file: entry.file,
				description: `${entry.file}: could not fetch GitHub issue state (${err.message})`,
			});
			continue;
		}
		const description = entry.inDone
			? detectDoneEntryDrift(entry, issueState)
			: detectEntryDrift(entry, issueState);
		if (description) {
			drifts.push({ file: entry.file, description });
		}
	}

	if (projectName) {
		drifts.push(
			...detectMissingTrackerRefs({
				tasksDir,
				projectName,
				workspaceConfig,
				fsMod,
			}),
		);
	}

	return drifts;
}

// ── Azure DevOps ─────────────────────────────────────────────────────────────

/**
 * Compare each open ticket's status with its work item's state category. Only
 * a change across categories shows: the board has one for every state between
 * in-progress and qa-passed. Read requests only. Stops at `deadline`.
 *
 * @param {object} options.tracker  a tracker module with `categoryFor`
 * @returns {{ drifts: Array<{file:string, description:string}>, unread: number }}
 */
export function checkCategoryDrift({
	targets,
	tracker,
	opts = {},
	deadline = Infinity,
	fsMod = fs,
}) {
	const drifts = [];
	let unread = 0;
	// Set when the read failed for sign-in: who, where and the command.
	let signIn;
	// The tracker's lookups that hold for the whole run.
	const cache = new Map();
	for (const { project, tasksDir } of targets) {
		for (const file of fsMod
			.readdirSync(tasksDir)
			.filter((f) => f.endsWith('.md'))) {
			const { meta, body } = parseFrontmatter(
				fsMod.readFileSync(path.join(tasksDir, file), 'utf-8'),
			);
			const ref = tracker.resolveRef(meta, body);
			const expected = tracker.categoryFor(meta.status);
			if (!ref || !expected) continue;
			// After one failed read (offline, not signed in) the rest are not tried.
			if (unread > 0 || Date.now() >= deadline) {
				unread++;
				continue;
			}
			let item;
			try {
				item = tracker.readItemState(ref, { ...opts, cache });
			} catch (err) {
				signIn = err?.signInHint;
				unread++;
				continue;
			}
			if (item.category && item.category !== expected) {
				drifts.push({
					file,
					description: `[${project}] ${file}: local status "${meta.status}" (${expected}) but the work item is ${item.name} (${item.category}) (status/state mismatch)`,
				});
			}
		}
	}
	return { drifts, unread, ...(signIn ? { signIn } : {}) };
}

// ── Projects with trackers of their own ──────────────────────────────────────

const AZURE_ITEM = /\/_workitems\/edit\/[1-9][0-9]*/;

/** The first `**<label>:**` body line's value, or undefined. */
function bodyLine(body, label) {
	return new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, 'm').exec(
		String(body ?? ''),
	)?.[1];
}

/**
 * The reference a task carries for the other tracker than `tracker`, as text,
 * or null when it has one of its own or none at all.
 */
export function foreignRef(meta, body, tracker) {
	const github =
		parseGithubIssueRef(meta.github ?? meta['github-issue']) ??
		parseGithubIssueRef(bodyLine(body, 'GitHub'));
	if (tracker.REF_FIELD) {
		if (!github || tracker.resolveRef(meta, body)) return null;
		return `GitHub issue ${github.owner}/${github.repo}#${github.number}`;
	}
	if (github) return null;
	const value = [meta['azure-devops'], bodyLine(body, 'Azure DevOps')].find(
		(v) => AZURE_ITEM.test(String(v ?? '')),
	);
	return value ? `Azure DevOps work item ${String(value).trim()}` : null;
}

/** Each target with the selection of its own project's tracker. */
export function targetsWithTrackers(targets, config, hubRoot) {
	return targets.map((t) => ({
		...t,
		selection: selectTracker(config, {
			...(hubRoot ? { hubRoot } : {}),
			project: t.project,
		}),
	}));
}

/** One drift for each open ticket whose reference is for the other tracker. */
export function foreignRefDrifts({ project, tasksDir }, tracker, fsMod = fs) {
	const drifts = [];
	for (const file of fsMod
		.readdirSync(tasksDir)
		.filter((f) => f.endsWith('.md'))) {
		const { meta, body } = parseFrontmatter(
			fsMod.readFileSync(path.join(tasksDir, file), 'utf-8'),
		);
		if (CLOSED_LOCAL_STATES.includes(meta.status)) continue;
		const found = foreignRef(meta, body, tracker);
		if (!found) continue;
		drifts.push({
			file,
			description: `[${project}] ${file}: refers to ${found}, but the project uses ${tracker.REF_FIELD ? 'Azure DevOps' : 'GitHub'} (wrong tracker; writes are refused)`,
		});
	}
	return drifts;
}

/**
 * The full check of a hub whose projects have trackers of their own: each
 * project is read from its tracker, and one that cannot be read is named
 * without stopping the others.
 */
export function checkAcrossTrackers({
	targets,
	workspaceConfig,
	hubRoot,
	execFn = execFileSync,
	opts = {},
	fsMod = fs,
}) {
	const drifts = [];
	const github = [];
	for (const t of targetsWithTrackers(targets, workspaceConfig, hubRoot)) {
		const { ok, tracker, error } = t.selection;
		if (!ok) {
			drifts.push({ file: '', description: `[${t.project}] ${error}` });
			continue;
		}
		drifts.push(...foreignRefDrifts(t, tracker, fsMod));
		if (typeof tracker.categoryFor !== 'function') {
			github.push(t);
			continue;
		}
		const boards = checkCategoryDrift({
			targets: [t],
			tracker,
			opts: { hubRoot, ...opts },
			fsMod,
		});
		drifts.push(...boards.drifts);
		if (boards.unread > 0) {
			drifts.push({
				file: '',
				description: `[${t.project}] ${boards.unread} work item(s) could not be read from Azure DevOps${boards.signIn ? `: ${boards.signIn}` : ''}`,
			});
		}
	}
	if (github.length > 0) {
		drifts.push(
			...runAllChecks({
				targets: github,
				workspaceConfig,
				fsMod,
				fetchIssue: makeCachedFetcher({
					execFn,
					tracker: github[0].selection.tracker,
				}),
				nameProject: targets.length > 1,
			}),
		);
	}
	return drifts;
}

// ── Quick check ──────────────────────────────────────────────────────────────

const QUICK_BUDGET_MS = 3000;

/** The quick check's findings for the targets of one tracker. */
function quickDrifts(targets, tracker, { execFn, opts, deadline, fsMod }) {
	const found = targets
		.filter((t) => t.tracker)
		.flatMap((t) => foreignRefDrifts(t, tracker, fsMod))
		.map((d) => d.description);
	if (typeof tracker.categoryFor === 'function') {
		return found.concat(
			checkCategoryDrift({
				targets,
				tracker,
				opts: { ...opts, deadline },
				deadline,
				fsMod,
			}).drifts.map((d) => d.description),
		);
	}
	const open = new Map();
	const readIssue = (ref) => {
		const repo = `${ref.owner}/${ref.repo}`;
		if (!open.has(repo)) {
			open.set(
				repo,
				new Map(
					tracker
						.listItems(repo, { execFn, state: 'open' })
						.map((i) => [i.number, i]),
				),
			);
		}
		return (
			open.get(repo).get(ref.number) ?? tracker.readItemState(ref, { execFn })
		);
	};
	for (const t of targets) {
		for (const entry of scanTaskFiles(t.tasksDir, fsMod)) {
			if (CLOSED_LOCAL_STATES.includes(entry.meta.status)) continue;
			let issue;
			try {
				issue = readIssue(entry.githubRef);
			} catch {
				continue;
			}
			const drift = detectEntryDrift(entry, issue);
			// A passed ticket with an open issue is waiting for its merge.
			if (drift && !drift.includes('(stale-open)'))
				found.push(`[${t.project}] ${drift}`);
		}
	}
	return found;
}

/**
 * The session-start check: open tickets only, within a short time limit. A
 * ticket that cannot be read is left out, so offline and signed out are silent.
 *
 * @returns {string} one line, or '' when nothing was found
 */
export function quickCheckLine({
	targets,
	tracker,
	execFn = execFileSync,
	opts = {},
	budgetMs = QUICK_BUDGET_MS,
	fsMod = fs,
}) {
	const deadline = Date.now() + budgetMs;
	const bounded = (until) => (cmd, args, options) => {
		const timeout = Math.ceil(until - Date.now());
		if (timeout <= 0) throw new Error('out of time');
		return execFn(cmd, args, {
			...options,
			timeout,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
	};
	// A target may name its own tracker (projects with trackers of their own).
	// Projects that ask the same organisation, project and sign-in are one group,
	// read through the first one's tracker with one set of lookups.
	const groups = new Map();
	for (const t of targets) {
		const own = t.tracker ?? tracker;
		const key = own.askKey ?? own;
		if (!groups.has(key)) groups.set(key, { own, group: [] });
		groups.get(key).group.push(t);
	}
	// Each tracker is asked in turn and gets an equal share of the time left, so
	// a slow one does not stop the others being read within the same limit.
	const found = [...groups.values()].flatMap(({ own, group }, at) => {
		const now = Date.now();
		const until = now + Math.floor((deadline - now) / (groups.size - at));
		return quickDrifts(group, own, {
			execFn: bounded(until),
			opts,
			deadline: until,
			fsMod,
		});
	});
	if (found.length === 0) return '';
	return `Ticket drift: ${found.length} ticket(s) do not match the tracker, first ${found[0].split(': ')[0]}. Run: ${npmCommand()} run check:tickets\n`;
}

export function computeExitCode(drifts) {
	return drifts.length > 0 ? 1 : 0;
}

export function formatReport(drifts) {
	if (drifts.length === 0) {
		return 'No ticket-lifecycle drift found.\n';
	}
	const lines = [`Found ${drifts.length} drifted/stale ticket(s):`, ''];
	for (const d of drifts) {
		lines.push(`  - ${d.description}`);
	}
	return lines.join('\n') + '\n';
}

// DEFAULT_TASKS_DIR only applies outside a hub root (e.g. the source repo).
export const DEFAULT_TASKS_DIR = 'projects/agistra-agent-profiles';

/**
 * Extract a global `--projects-root <path>` flag from argv and strip it out.
 * Mirrors task-cli.js's extractProjectsRootFlag.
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
 * Extract a global `--hub-root <path>` flag from argv and strip it out.
 * Mirrors task-cli.js's extractHubRootFlag.
 */
export function extractHubRootFlag(argv) {
	const idx = argv.indexOf('--hub-root');
	if (idx === -1) return { present: false, hubRoot: undefined, rest: argv };
	const value = argv[idx + 1];
	const rest = [...argv.slice(0, idx), ...argv.slice(idx + 2)];
	return { present: true, hubRoot: value, rest };
}

/**
 * Resolve the tasks root directory following the same pattern as task-cli.js.
 * 1. --projects-root flag wins if given
 * 2. --hub-root with workspace.config.json is used to derive tasks root from hubType
 * 3. Falls back to DEFAULT_TASKS_DIR relative to cwd
 *
 * Returns { tasksDir, hubRoot, hubType } where tasksDir is the resolved path,
 * hubRoot is the hub root (for workspace.config.json reads), and hubType is
 * derived from workspace.config.json when --hub-root is used (may be undefined).
 */
export function resolveTasksRootPath({
	projectsRootFlag,
	hubRootFlag,
	cwd = process.cwd(),
	fsMod = fs,
} = {}) {
	if (projectsRootFlag) {
		if (!fsMod.existsSync(projectsRootFlag)) {
			throw new Error(`--projects-root not found: ${projectsRootFlag}`);
		}
		return { tasksDir: projectsRootFlag, hubRoot: cwd, hubType: undefined };
	}

	// No flags: a cwd that is a hub root resolves like `--hub-root <cwd>` (the
	// same default task-cli.js applies). Only a cwd that is not a hub root, such
	// as the source repo, falls through to the cwd-relative DEFAULT_TASKS_DIR.
	const effectiveHubRoot =
		hubRootFlag ?? (isHubRoot(cwd, fsMod) ? cwd : undefined);
	if (effectiveHubRoot) {
		if (!fsMod.existsSync(effectiveHubRoot)) {
			throw new Error(`--hub-root not found: ${effectiveHubRoot}`);
		}
		const hubConfigPath = path.join(effectiveHubRoot, 'workspace.config.json');
		if (!isHubRoot(effectiveHubRoot, fsMod)) {
			throw new Error(
				`--hub-root given but no workspace.config.json found under it: ${hubConfigPath}`,
			);
		}
		const hubConfig = readJsonSafe(hubConfigPath, fsMod);
		const hubType = effectiveHubType(effectiveHubRoot, hubConfig, fsMod);
		const tasksDir = resolveTasksRoot(effectiveHubRoot, hubType);
		return { tasksDir, hubRoot: effectiveHubRoot, hubType, fromHub: true };
	}

	// Default: cwd-relative DEFAULT_TASKS_DIR
	const tasksDir = path.resolve(cwd, DEFAULT_TASKS_DIR);
	return { tasksDir, hubRoot: cwd, hubType: undefined };
}

/**
 * Count all task files in a tasks directory, including those in done/ and dropped/ subdirectories.
 * A repo-files-shaped root has files directly in tasksDir.
 * A vault-shaped root may have files in tasksDir, done/, and/or dropped/ subdirectories.
 * Returns the total count of *.md files that match the task_<N>_* pattern.
 */
export function countTaskFilesInRoot(tasksDir, fsMod = fs) {
	if (!fsMod.existsSync(tasksDir)) return 0;

	let count = 0;

	// Count files in root directory
	try {
		const rootFiles = fsMod
			.readdirSync(tasksDir)
			.filter((f) => f.endsWith('.md'));
		count += rootFiles.length;
	} catch {
		// Directory not readable or doesn't exist
	}

	// Count files in done/ subdirectory
	const doneDir = doneTasksDir(tasksDir);
	try {
		if (fsMod.existsSync(doneDir)) {
			const doneFiles = fsMod
				.readdirSync(doneDir)
				.filter((f) => f.endsWith('.md'));
			count += doneFiles.length;
		}
	} catch {
		// Directory not readable
	}

	// Count files in dropped/ subdirectory
	const droppedDir = droppedTasksDir(tasksDir);
	try {
		if (fsMod.existsSync(droppedDir)) {
			const droppedFiles = fsMod
				.readdirSync(droppedDir)
				.filter((f) => f.endsWith('.md'));
			count += droppedFiles.length;
		}
	} catch {
		// Directory not readable
	}

	return count;
}

/**
 * Turn a resolved tasks root into the list of per-project task folders to
 * check. `tasksDir` is what resolveTasksRootPath returned.
 *
 *  - Hub-derived root (`fromHub`): every project folder under it, using the
 *    folder name as the project name; the project's task folder comes from
 *    projectTaskDir (`vault/Projects/<p>/Tasks` on vault hubs,
 *    `projects/<p>` on the others). Projects with no task files are reported
 *    in `skipped`, not checked.
 *  - `--projects-root` / the source-repo default: the folder itself when it
 *    holds task files directly; otherwise treated as a root of projects.
 *
 * @returns {{targets: Array<{project:string, tasksDir:string, fileCount:number}>, skipped: string[]}}
 */
export function listCheckTargets({ tasksDir, fromHub }, fsMod = fs) {
	if (!fromHub && countTaskFilesInRoot(tasksDir, fsMod) > 0) {
		return {
			targets: [
				{
					project: taskDirContext(tasksDir).project,
					tasksDir,
					fileCount: countTaskFilesInRoot(tasksDir, fsMod),
				},
			],
			skipped: [],
		};
	}
	const targets = [];
	const skipped = [];
	for (const project of listProjectFolders(tasksDir, fsMod)) {
		const dir = projectTaskDir(tasksDir, project);
		const fileCount = countTaskFilesInRoot(dir, fsMod);
		if (fileCount === 0) skipped.push(project);
		else targets.push({ project, tasksDir: dir, fileCount });
	}
	return { targets, skipped };
}

/**
 * Cache-backed issue fetcher for a whole run. A vault hub holds hundreds of
 * finished tasks, so one `gh issue list --state all` per repo replaces one
 * `gh issue view` per task. A number missing from the list (beyond the limit,
 * or the list call failed) falls back to the per-issue fetch.
 */
export function makeCachedFetcher({
	execFn = execFileSync,
	tracker,
	fetchOne = (ref) => fetchIssueState(ref, execFn, tracker),
} = {}) {
	const byRepo = new Map();
	const load = (owner, repo) => {
		const key = `${owner}/${repo}`;
		if (byRepo.has(key)) return byRepo.get(key);
		let map = new Map();
		try {
			for (const i of (tracker ?? activeTracker()).listItems(key, { execFn })) {
				map.set(i.number, {
					state: i.state,
					stateReason: i.stateReason,
					labels: i.labels,
				});
			}
		} catch {
			map = new Map();
		}
		byRepo.set(key, map);
		return map;
	};
	return (ref) => load(ref.owner, ref.repo).get(ref.number) ?? fetchOne(ref);
}

/**
 * Check every target. Returns { drifts, checked } where `checked` is the
 * per-project file counts, for the summary line.
 */
export function runAllChecks({
	targets,
	workspaceConfig = null,
	fsMod = fs,
	fetchIssue,
	nameProject = targets.length > 1,
}) {
	const drifts = [];
	for (const t of targets) {
		const found = runDriftCheck({
			tasksDir: t.tasksDir,
			projectName: t.project,
			workspaceConfig,
			fsMod,
			...(fetchIssue ? { fetchIssue } : {}),
		});
		for (const d of found) {
			drifts.push(
				nameProject
					? { ...d, description: `[${t.project}] ${d.description}` }
					: d,
			);
		}
	}
	return drifts;
}

// ── CLI entry point ────────────────────────────────────────────────────────────

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	installCrashReporter({ source: 'npm-run' });
	// Legacy --tasks-dir flag support (deprecated in favor of --projects-root/--hub-root)
	const legacyTasksDirIdx = process.argv.indexOf('--tasks-dir');
	const quick = process.argv.includes('--quick');
	let argv = process.argv.slice(2).filter((a) => a !== '--quick');
	if (legacyTasksDirIdx !== -1) {
		// Convert --tasks-dir to --projects-root for backward compatibility
		const tasksDirValue = process.argv[legacyTasksDirIdx + 1];
		argv = argv.filter((v, i) => {
			const globalIdx = i + 2; // argv starts at index 2
			return (
				globalIdx !== legacyTasksDirIdx && globalIdx !== legacyTasksDirIdx + 1
			);
		});
		argv = ['--projects-root', tasksDirValue, ...argv];
	}

	const {
		present: hubRootPresent,
		hubRoot: hubRootFlag,
		rest: afterHubRoot,
	} = extractHubRootFlag(argv);
	const { present: projectsRootPresent, projectsRoot: projectsRootFlag } =
		extractProjectsRootFlag(afterHubRoot);

	let resolved;
	try {
		resolved = resolveTasksRootPath({
			projectsRootFlag: projectsRootPresent ? projectsRootFlag : undefined,
			hubRootFlag: hubRootPresent ? hubRootFlag : undefined,
		});
	} catch (err) {
		process.stderr.write(`Error: ${err.message}\n`);
		process.exit(1);
	}

	const { targets, skipped } = listCheckTargets(resolved);

	// The hub's own tracker decides how states are read.
	const trackerNow = () =>
		activeTracker(resolved.hubRoot ? { hubRoot: resolved.hubRoot } : {});

	const workspaceConfig = readWorkspaceConfig(resolved.hubRoot);
	const perProject = hasProjectTrackers(workspaceConfig);

	if (quick) {
		try {
			const tracker = perProject ? undefined : trackerNow();
			process.stdout.write(
				quickCheckLine({
					targets: perProject
						? targetsWithTrackers(targets, workspaceConfig, resolved.hubRoot)
								.filter((t) => t.selection.ok)
								.map((t) => ({ ...t, tracker: t.selection.tracker }))
						: targets,
					tracker,
					opts: { hubRoot: resolved.hubRoot },
				}),
			);
		} catch {
			// a start is never blocked or bothered
		}
		process.exit(0);
	}

	// Never report "clean" over a folder that held nothing to check.
	if (targets.length === 0) {
		process.stderr.write(
			`Error: no task files found under ${resolved.tasksDir}` +
				(skipped.length > 0
					? ` (project folders without tasks: ${skipped.join(', ')})`
					: '') +
				'. Nothing was checked. Pass --hub-root <hub> or --projects-root <tasks folder>.\n',
		);
		process.exit(1);
	}

	const total = targets.reduce((n, t) => n + t.fileCount, 0);
	process.stdout.write(
		`Checked ${total} task file(s) in ${targets.length} project(s) under ${resolved.tasksDir}: ` +
			targets.map((t) => `${t.project} (${t.fileCount})`).join(', ') +
			'\n',
	);
	if (skipped.length > 0) {
		process.stdout.write(`Skipped (no task files): ${skipped.join(', ')}\n`);
	}

	if (perProject) {
		const drifts = checkAcrossTrackers({
			targets,
			workspaceConfig,
			hubRoot: resolved.hubRoot,
		});
		process.stdout.write(formatReport(drifts));
		process.exit(computeExitCode(drifts));
	}

	const drifts = runAllChecks({
		targets,
		workspaceConfig,
		fetchIssue: makeCachedFetcher(),
	});
	const tracker = trackerNow();
	if (typeof tracker.categoryFor === 'function') {
		const boards = checkCategoryDrift({
			targets,
			tracker,
			opts: { hubRoot: resolved.hubRoot },
		});
		drifts.push(...boards.drifts);
		if (boards.unread > 0) {
			drifts.push({
				file: '',
				description: `${boards.unread} work item(s) could not be read from Azure DevOps${boards.signIn ? `: ${boards.signIn}` : ''}`,
			});
		}
	}
	process.stdout.write(formatReport(drifts));
	process.exit(computeExitCode(drifts));
}
