/**
 * task-cli.js — the single mechanism agents use for task lifecycle state
 * reads and transitions.
 *
 * Replaces ad-hoc agent-performed file renames and `gh` label edits described
 * in `ticket-lifecycle-mode` / `task-automation-flow` skill text with one
 * compiled Node CLI. Backed by the repo-files task store implementation in
 * `tasks.js` (parseFrontmatter, changeTaskStatus, updateTaskFields,
 * listAllTasks, findTaskByQuery) — the same parser `check:tickets`
 * (`ticket-drift.js`) uses, so there is exactly one frontmatter parser in
 * the codebase, not two.
 *
 * The backend (repo-files) is intentionally kept behind this CLI's own
 * module boundary: every command here calls into `tasks.js` functions
 * rather than doing its own file I/O. This is the seam a future alternate
 * storage backend would sit behind without changing the CLI
 * surface — implementing that backend is explicitly out of scope for this
 * ticket (see Scope boundaries).
 *
 * Commands: read, list, transition, update-field, waves, run. All output is JSON
 * on stdout; exit code is 0 on success and non-zero on any partial failure
 * (per AC 6).
 *
 * `run start|touch|end|list` keeps the agent run records `npm run status`
 * reads (status-runs.js). `request add|start|hold|done|list` keeps the start
 * requests the dashboard writes and Architect reviews (status-runs.js).
 *
 * `waves` is read/compute-only: it never mutates task state or
 * dispatches anything. It tells Architect which `todo` tasks in a project
 * CAN safely run in parallel (no `depends_on` edge between them, no
 * overlapping `touches` globs) — Architect still proposes the grouping to
 * the team lead for confirmation per `task-automation-flow`; this command
 * informs that proposal, it does not replace the joint-call gate.
 *
 * `append-section` appends markdown content to a named section
 * (e.g. `## Gap Closure`, `## QA Report`) in a task file's body, without
 * touching frontmatter or filename. Content is read from stdin so callers
 * don't have to escape multi-line markdown as a shell argument.
 *
 * `qa-report` composes and posts a QA report comment to the
 * linked GitHub issue and (if discoverable) PR, re-fetches the comment list
 * to confirm the post actually landed, appends the local `## QA Report`
 * (and, on FAIL/PARTIAL, `## Gap Closure`) section, and performs the
 * matching state transition (`state:qa-passed` on PASS, or
 * `state:changes-requested` + the correct `qa-fail-N` label on FAIL/
 * PARTIAL) — collapsing Tester's multi-step close-out into one call with
 * the same loud-fail/verify-before-success pattern as `transition`.
 *
 * `dispatch-context` assembles the parts of a
 * Builder/Tester dispatch prompt that are mechanically derivable from the
 * ticket file and its `verifier` field — ticket content, issue link,
 * verifier-appropriate terminal state, and the mandatory ticket-state-
 * ownership and worktree-isolation paragraphs, both read live from their
 * source skill files (never duplicated as string literals here). Read-only:
 * it does not invoke the Agent tool or dispatch anything itself.
 *
 * `create` writes a brand-new task file. Tier-aware, using the
 * identical hubType resolution `runCli`'s `--hub-root` branch already uses
 * (`resolveTasksRoot`/`isVaultBackedHubType`, memory-root.js) rather than a
 * second detection mechanism: on a vault-shaped hub the created filename
 * carries no state-token infix and the project hub note + backlink are
 * wired per the active storage plugin's create-task contract; on a free-tier hub
 * (the default when `--hub-root` isn't given, or its `hubType` isn't
 * vault-backed) the existing repo-files filename-infix convention is
 * preserved unchanged, per `storage/repo-files.md`'s create-task contract.
 *
 * This file is the entry point: it reads the command line and hands each
 * command to its handler. The work is in the task-*.js files beside it, one per
 * job, and everything they offer is re-exported here.
 */
import { installCrashReporter } from './error-sources.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveTasksRoot, isVaultBackedHubType } from './memory-root.js';
import {
	refreshVaultIndex,
	projectIsIndexed,
	vaultRootFor,
} from './vault-layout.js';
import { checkTaskIndexes } from './task-index-check.js';
import { readJsonSafe } from '../wizard.js';
import { hasProjectTrackers, ticketProjectName } from './project-aliases.js';
import { foreignRefusal, ownTrackerRefusal } from './task-tracker-ref.js';
import { tryHubType, isHubRoot } from './hub-type.js';
import { loadCliPlugins } from './cli-plugins.js';
import { runSubcommand, requestSubcommand } from './status-runs.js';
import { npmCommand } from './npm-command.js';

import { DEFAULT_PROJECTS_ROOT } from './task-ids.js';
import {
	parsePostMergeFlags,
	parseFlags,
	parseQaReportFlags,
	parseCreateFlags,
	parseTransitionFlags,
	extractProjectsRootFlag,
	extractHubRootFlag,
	canonicalTaskArgs,
} from './task-args.js';
import {
	readTask,
	listTasks,
	wavesCommand,
	updateField,
	appendSection,
} from './task-files.js';
import { transitionTask } from './task-transition.js';
import { commentOnTask } from './task-comment.js';
import { readHandedText } from './handed-text.js';
import { qaReport } from './task-qa-report.js';
import { sweepMergedTickets } from './task-close.js';
import { postMergeCheck } from './task-post-merge.js';
import { resolveSkillsRoot, dispatchContext } from './task-dispatch-context.js';
import { createTask } from './task-create.js';
import { CREATE_STATES } from './task-moves.js';
import {
	takeBoardsFlags,
	createBoardsTask,
	createParentItem,
	createPullRequestForTask,
} from './task-boards.js';

// Everything the commands' modules offer to tests and other scripts.
export {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	resolveTaskPath,
	numberMismatchWarning,
} from './task-ids.js';
export {
	extractGithubBodyLine,
	resolveGithubRef,
	describeUnresolvedGithubRef,
	resolveTrackerRef,
} from './task-tracker-ref.js';
export { composeQaReport } from './task-qa-report.js';
export { ticketPrsField, closeTicketWithRetry } from './task-close.js';
export {
	DEFAULT_SKILLS_ROOT,
	extractStateOwnershipParagraph,
	extractWorktreeIsolationReminder,
} from './task-dispatch-context.js';
export {
	readTask,
	listTasks,
	wavesCommand,
	updateField,
	appendSection,
	transitionTask,
	commentOnTask,
	qaReport,
	sweepMergedTickets,
	postMergeCheck,
	resolveSkillsRoot,
	dispatchContext,
	createTask,
	createBoardsTask,
	createParentItem,
	createPullRequestForTask,
	extractProjectsRootFlag,
	extractHubRootFlag,
	canonicalTaskArgs,
};

/**
 * Where a command works: the tasks root, the hub and what hangs on it, read
 * from `--hub-root`, `--projects-root` or the current directory. Returns
 * `{ error }`, a finished command result, when a flag cannot be used.
 */
function resolveCliContext(argv, { fsMod, cwd, trackerOpts }) {
	const {
		present: hubRootPresent,
		hubRoot: hubRootFlagValue,
		rest: afterHubRoot,
	} = extractHubRootFlag(argv);
	const {
		present,
		projectsRoot,
		rest: strippedArgv,
	} = extractProjectsRootFlag(afterHubRoot);

	// A `--projects-root` flag with no value, or a value that doesn't resolve
	// to a real directory, is a clean error — not a silent fall-back to the
	// cwd-relative default and not a partial write (AC 6).
	if (present && (!projectsRoot || !fsMod.existsSync(projectsRoot))) {
		return {
			error: {
				ok: false,
				error: `--projects-root not found: ${projectsRoot ?? '(missing value)'}`,
			},
		};
	}

	// Default-root behavior: when neither flag is given AND a
	// `workspace.config.json` exists in the cwd, behave as `--hub-root .` —
	// this is what makes the documented no-flag invocation
	// (`npm run task -- read <id>`) resolve correctly on a vault-backed hub
	// instead of silently falling through to the cwd-relative "projects"
	// default. When no `workspace.config.json` exists in the cwd (the source
	// repo, or any cwd that isn't a hub root), this branch never fires and
	// behavior is unchanged from before. An explicit `--hub-root` or
	// `--projects-root` flag always wins over this default.
	let effectiveHubRootPresent = hubRootPresent;
	let hubRoot = hubRootFlagValue;
	if (!present && !hubRootPresent && isHubRoot(cwd, fsMod)) {
		effectiveHubRootPresent = true;
		hubRoot = cwd;
	}

	let rootOpts = present ? { projectsRoot } : {};
	// Resolved `hubType` from `--hub-root`'s (or the cwd default's own)
	// `workspace.config.json`, when derivable — undefined when
	// `--projects-root` was given instead (it wins over `--hub-root`), or
	// when neither flag nor the cwd default applies. `create` reuses this
	// exact same resolution to decide vault-vs-free-tier output shape via
	// `isVaultBackedHubType`, rather than a second detection path.
	let hubType;
	// A renamed project's old name (projects.<name>.aliases in the hub config)
	// resolves to the project it now is. Identity when no hub config is read.
	let canonicalProject = (name) => name;
	// True when a project has a tracker setting of its own.
	let perProject = false;

	// `--projects-root` always wins when both flags are given
	// — only fall back to hub-derived resolution when it was NOT supplied.
	if (!present && effectiveHubRootPresent) {
		if (!hubRoot || !fsMod.existsSync(hubRoot)) {
			return {
				error: {
					ok: false,
					error: `--hub-root not found: ${hubRoot ?? '(missing value)'}`,
				},
			};
		}
		const hubConfigPath = path.join(hubRoot, 'workspace.config.json');
		if (!isHubRoot(hubRoot, fsMod)) {
			return {
				error: {
					ok: false,
					error: `--hub-root given but no workspace.config.json found under it: ${hubConfigPath}`,
				},
			};
		}
		const hubConfig = readJsonSafe(hubConfigPath, fsMod);
		const tier = tryHubType(hubRoot, hubConfig, fsMod);
		// A damaged tier file stops the command before it reads or writes a task.
		if (tier.problem) return { error: { ok: false, error: tier.problem } };
		hubType = tier.hubType;
		rootOpts = { projectsRoot: resolveTasksRoot(hubRoot, hubType) };
		canonicalProject = (name) =>
			ticketProjectName(hubConfig, name, rootOpts.projectsRoot, fsMod);
		perProject = hasProjectTrackers(hubConfig);
	}

	// What the tracker commands need: the hub whose tracker.plugin applies, and
	// a test's runner for the tracker CLI.
	const tracking = {
		...(!present && effectiveHubRootPresent && hubRoot ? { hubRoot } : {}),
		...(trackerOpts ? { trackerOpts } : {}),
	};

	// The hub that run records, requests and tracker settings hang on: none when
	// --projects-root names the tasks folder itself.
	const boundHubRoot =
		!present && effectiveHubRootPresent ? hubRoot : undefined;

	return {
		strippedArgv,
		rootOpts,
		tracking,
		boundHubRoot,
		skillsHubRoot: effectiveHubRootPresent ? hubRoot : undefined,
		hubType,
		canonicalProject,
		perProject,
	};
}

// ── one handler per command ────────────────────────────────────────────────
// Each takes the command line as runCli read it: the context above, the
// command's arguments and the injected functions.

function runRead({ rest, rootOpts }) {
	return readTask(rest[0], rootOpts);
}

function runList({ rest, rootOpts, tracking }) {
	const { state } = parseFlags(rest);
	return listTasks(rest[0], {
		state,
		...rootOpts,
		...(tracking.hubRoot ? { hubRoot: tracking.hubRoot } : {}),
	});
}

function runTransition({
	cmd,
	rest,
	rootOpts,
	tracking,
	canonicalProject,
	execFn,
}) {
	const {
		override,
		by,
		github,
		field: linkField,
		githubMissingValue,
		rest: flaglessArgs,
	} = parseTransitionFlags(rest);
	if (githubMissingValue) {
		// A flag with no value must not be read as no flag.
		return {
			ok: false,
			steps: [],
			error: `--${linkField === 'azure-devops' ? 'azure-devops' : 'github'} needs a value: the ${linkField === 'azure-devops' ? 'work item' : 'issue'} URL. Nothing was changed.`,
		};
	}
	const transitionArgs = canonicalTaskArgs(cmd, flaglessArgs, canonicalProject);
	const frontmatterUpdates = github ? { [linkField]: github } : {};
	return transitionTask(transitionArgs[0], transitionArgs[1], {
		...rootOpts,
		execFn,
		frontmatterUpdates,
		override,
		by,
		...tracking,
	});
}

function runUpdateField({ rest, rootOpts, boundHubRoot }) {
	return updateField(rest[0], rest[1], rest[2], {
		...rootOpts,
		...(boundHubRoot ? { hubRoot: boundHubRoot } : {}),
	});
}

function runWaves({ rest, rootOpts, boundHubRoot }) {
	return wavesCommand(rest[0], { ...rootOpts, hubRoot: boundHubRoot });
}

function runAppendSection({ rest, rootOpts, tracking, fsMod }) {
	// `append-section <id> <section>` with no inline content arg reads
	// content from stdin (pipe or heredoc). Checked here (after
	// `--projects-root` stripping) so the arg-count check reflects the
	// real positional args, not raw process argv.
	let content = rest[2];
	if (rest.length === 2) {
		const piped = readStdin(fsMod);
		if (piped.error) return { ok: false, error: piped.error };
		content = piped.text;
	}
	return appendSection(rest[0], rest[1], content, {
		...rootOpts,
		...(tracking.hubRoot ? { hubRoot: tracking.hubRoot } : {}),
	});
}

function runQaReport({ rest, rootOpts, tracking, execFn }) {
	const { gapsPath, findingsPath, evidencePath } = parseQaReportFlags(rest);
	return qaReport(rest[0], rest[1], {
		gapsPath,
		findingsPath,
		evidencePath,
		execFn,
		...rootOpts,
		...tracking,
	});
}

/** Task index links vs. where the files are. Report only unless --fix. */
function runCheck({ rest, rootOpts, fsMod }) {
	const unknown = rest.filter((a) => a !== '--fix');
	if (unknown.length > 0) {
		return { ok: false, error: `check: unknown argument ${unknown[0]}` };
	}
	return checkTaskIndexes({
		projectsRoot: rootOpts.projectsRoot ?? DEFAULT_PROJECTS_ROOT,
		fix: rest.includes('--fix'),
		fsMod,
	});
}

function runPostMergeCheck({
	rest,
	rootOpts,
	tracking,
	execFn,
	canonicalProject,
}) {
	const flags = parsePostMergeFlags(rest);
	if (flags.error) return { ok: false, error: flags.error };
	// The names as typed become the registered ones.
	if (flags.project) flags.project = canonicalProject(flags.project);
	if (flags.ticket) {
		flags.ticket = flags.ticket.replace(/^[^#]+(?=#)/, (name) =>
			canonicalProject(name),
		);
	}
	const closeOpts = {
		execFn,
		...tracking,
		...(flags.project ? { project: flags.project } : {}),
		projectsRoot: rootOpts.projectsRoot ?? DEFAULT_PROJECTS_ROOT,
	};
	return flags.sweep
		? sweepMergedTickets(flags.project, {
				...closeOpts,
				apply: flags.apply,
			})
		: postMergeCheck(flags.pr, {
				...closeOpts,
				...(flags.ticket ? { ticket: flags.ticket } : {}),
			});
}

function runDispatchContext({
	rest,
	rootOpts,
	tracking,
	skillsHubRoot,
	fsMod,
}) {
	// A hub root in play (cwd default or --hub-root) names where its skills
	// live: `skills/` on a deployed hub, `agents/skills` in the source repo.
	return dispatchContext(rest[0], {
		...rootOpts,
		...(tracking.hubRoot ? { hubRoot: tracking.hubRoot } : {}),
		...(skillsHubRoot
			? { skillsRoot: resolveSkillsRoot(skillsHubRoot, fsMod) }
			: {}),
	});
}

/** What run records and start requests need: both live with the hub. */
function hubRecordOpts({
	rootOpts,
	boundHubRoot,
	hubType,
	now,
	fsMod,
	canonicalProject,
}) {
	return {
		hubRoot: boundHubRoot,
		hubType,
		projectsRoot: rootOpts.projectsRoot ?? DEFAULT_PROJECTS_ROOT,
		now,
		fsMod,
		// A renamed project's old name, the same way reads take it.
		canonicalProject,
	};
}

/** Run records live with the hub, so they need a hub root; a bare --projects-root has none. */
function runRunRecords(cli) {
	return runSubcommand(cli.rest, hubRecordOpts(cli));
}

/** Start requests live with the hub, like run records. */
function runRequest(cli) {
	return requestSubcommand(cli.rest, hubRecordOpts(cli));
}

function runComment({ rest, rootOpts, tracking, fsMod, execFn }) {
	return commentOnTask(rest, { ...rootOpts, ...tracking, fsMod, execFn });
}

function runCreatePr({ rest, rootOpts, tracking, fsMod, execFn }) {
	return createPullRequestForTask(rest, {
		...rootOpts,
		...tracking,
		fsMod,
		execFn,
	});
}

function runCreateParent({
	rest,
	rootOpts,
	tracking,
	fsMod,
	execFn,
	canonicalProject,
}) {
	const at = rest.indexOf('--project') + 1;
	const args =
		at > 0 && rest[at] ? rest.with(at, canonicalProject(rest[at])) : rest;
	return createParentItem(args, {
		...rootOpts,
		...tracking,
		fsMod,
		execFn,
	});
}

function runCreate({
	cmd,
	rest,
	rootOpts,
	tracking,
	hubType,
	canonicalProject,
	fsMod,
}) {
	const boards = takeBoardsFlags(rest);
	const { fields, rest: flaglessArgs } = parseCreateFlags(boards.rest);
	const createArgs = canonicalTaskArgs(cmd, flaglessArgs, canonicalProject);
	// Checked here, not in createTask: imports keep the state their item has.
	if (fields.status !== undefined && !CREATE_STATES.includes(fields.status)) {
		return {
			ok: false,
			error: `task create --status accepts only: ${CREATE_STATES.join(', ')}.`,
		};
	}
	if (createArgs[1] === 'ado') {
		// The id comes from the tracker: Azure DevOps assigns it.
		return createBoardsTask(createArgs[0], createArgs[2], {
			fields,
			flags: boards.flags,
			...rootOpts,
			...tracking,
			isVaultShaped: isVaultBackedHubType(hubType),
			fsMod,
		});
	}
	// A reference for the other tracker, or a setting that cannot be used, is
	// refused before the file is written.
	const refused =
		ownTrackerRefusal(tracking.hubRoot, createArgs[0]) ??
		foreignRefusal(tracking.hubRoot, createArgs[0], fields, '');
	if (refused) return { ok: false, error: refused };
	if (boards.found) {
		return {
			ok: false,
			error:
				'--parent, --title, --type and --description-file apply only to an Azure DevOps task: task create <project> ado <slug> ...',
		};
	}
	return createTask(createArgs[0], createArgs[1], createArgs[2], {
		fields,
		...rootOpts,
		isVaultShaped: isVaultBackedHubType(hubType),
		fsMod,
	});
}

export function runCli(
	argv,
	{
		fsMod = fs,
		execFn = execFileSync,
		cwd = process.cwd(),
		now = () => new Date(),
		trackerOpts,
	} = {},
) {
	const context = resolveCliContext(argv, { fsMod, cwd, trackerOpts });
	if (context.error) return context.error;
	const { strippedArgv, canonicalProject } = context;

	const [cmd, ...args] = strippedArgv;
	// `create` and `transition` take flags before their positionals; they are
	// resolved after the flags come out, in their handlers.
	const rest =
		cmd === 'create' || cmd === 'transition'
			? args
			: canonicalTaskArgs(
					// `comment` reads a ticket id too; only the tracker choice needs it.
					cmd === 'comment' && context.perProject ? 'read' : cmd,
					args,
					canonicalProject,
				);
	const cli = { ...context, cmd, rest, fsMod, execFn, now };
	let output;

	switch (cmd) {
		case 'read':
			output = runRead(cli);
			break;
		case 'list':
			output = runList(cli);
			break;
		case 'transition':
			output = runTransition(cli);
			break;
		case 'update-field':
			output = runUpdateField(cli);
			break;
		case 'waves':
			output = runWaves(cli);
			break;
		case 'append-section':
			output = runAppendSection(cli);
			break;
		case 'qa-report':
			output = runQaReport(cli);
			break;
		case 'check':
			output = runCheck(cli);
			break;
		case 'post-merge-check':
			output = runPostMergeCheck(cli);
			break;
		case 'dispatch-context':
			output = runDispatchContext(cli);
			break;
		case 'run':
			output = runRunRecords(cli);
			break;
		case 'comment':
			output = runComment(cli);
			break;
		case 'create-pr':
			output = runCreatePr(cli);
			break;
		case 'create-parent':
			output = runCreateParent(cli);
			break;
		case 'request':
			output = runRequest(cli);
			break;
		case 'create':
			output = runCreate(cli);
			break;
		default:
			output = {
				ok: false,
				error: `unknown command: ${cmd ?? '(none)'}. Usage: task <read|list|transition|update-field|check|waves|append-section|qa-report|comment|post-merge-check|dispatch-context|create|create-parent|create-pr|import-issues|from-scan|run|request> ... [--projects-root <path>] [--hub-root <path>]`,
			};
	}

	return output;
}

/**
 * Read all of stdin synchronously (blocks until EOF), decoded and checked like
 * a handed-over file. Used by `append-section` when content is piped in rather
 * than passed as an argument (avoids shell-escaping multi-line markdown). A
 * terminal or a closed pipe that cannot be read is empty content.
 */
function readStdin(fsMod) {
	const piped = readHandedText(0, 'piped text', fsMod);
	return piped.unread ? { text: '' } : piped;
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

/**
 * After a successful `task create` in a hub, run each CLI plugin's
 * `afterTaskCreate` hook (see lib/cli-plugins.js). A hook that throws is
 * reported on stderr and otherwise ignored: a hook must never fail task
 * creation, and stdout stays the command's JSON.
 *
 * The hub is resolved the same way runCli resolves it for `create`:
 * `--hub-root`, or the current directory when it holds a
 * workspace.config.json. `--projects-root` means no hub, so no hooks run.
 *
 * @param {string[]} argv  the CLI arguments given to runCli
 * @param {{ok?: boolean}} output  runCli's result
 * @param {object} [opts]
 * @param {object[]} [opts.plugins]  CLI plugins; discovered when omitted
 * @returns {Promise<void>}
 */
export async function runAfterTaskCreate(
	argv,
	output,
	{
		fsMod = fs,
		cwd = process.cwd(),
		plugins,
		refreshVaultIndexFn = refreshVaultIndex,
	} = {},
) {
	if (argv[0] !== 'create' || !output?.ok) return;
	const { hubRoot: flagHubRoot, rest } = extractHubRootFlag(argv);
	if (extractProjectsRootFlag(rest).present) return;
	const hubRoot = flagHubRoot ?? (isHubRoot(cwd, fsMod) ? cwd : null);
	if (!hubRoot) return;
	// A task in a new project folder leaves the project unlinked until the vault
	// index runs: build it so the project's hub note is linked from the projects
	// index. Only when the project is not linked yet, so a task in a known
	// project stays a single write. A failure is a warning, never a failed create.
	if (typeof output.path === 'string') {
		const project = path.basename(path.dirname(path.dirname(output.path)));
		if (!projectIsIndexed(vaultRootFor(hubRoot), project, fsMod)) {
			const indexed = await refreshVaultIndexFn({ hubRoot, fsMod });
			if (indexed.ran && !indexed.ok) {
				process.stderr.write(
					`[task] WARNING: vault index build failed: ${indexed.error}. Run "${npmCommand()} run vault:index" to link the project.
`,
				);
			}
		}
	}
	for (const plugin of plugins ?? (await loadCliPlugins())) {
		if (typeof plugin.afterTaskCreate !== 'function') continue;
		try {
			await plugin.afterTaskCreate({ hubRoot, output, fsMod });
		} catch (err) {
			process.stderr.write(`[task] after-create hook failed: ${err.message}\n`);
		}
	}
}

if (isMain) {
	installCrashReporter({ source: 'npm-run' });
	let output;
	const argv = process.argv.slice(2);
	try {
		if (argv[0] === 'import-issues') {
			// Reads GitHub over the network, so it runs outside the synchronous runCli.
			const { runImportIssues } = await import('./issue-import.js');
			output = await runImportIssues(argv.slice(1), {
				createTaskFn: createTask,
			});
		} else if (argv[0] === 'from-scan') {
			const { runFromScan } = await import('./from-scan.js');
			output = await runFromScan(argv.slice(1), {
				createTaskFn: createTask,
			});
		} else {
			output = runCli(argv);
		}
	} catch (err) {
		output = { ok: false, error: err.message };
	}
	await runAfterTaskCreate(argv, output);
	for (const w of output?.warnings ?? []) {
		process.stderr.write(`warning: ${w}\n`);
	}
	process.stdout.write(JSON.stringify(output, null, 2) + '\n');
	process.exit(output.ok ? 0 : 1);
}
