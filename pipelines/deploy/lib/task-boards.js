/**
 * task-boards.js — the commands of an Azure DevOps hub: `task create ... ado`,
 * `create-parent` and `create-pr`.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

import { parseFrontmatter, serializeFrontmatter } from './tasks.js';
import { HUB_ROOT } from './tracker.js';
import { readHubConfig, trackerProjectName } from './project-aliases.js';
import { cleanLine } from './tracker-contract.js';
import { readHandedText, refuseText } from './handed-text.js';
import { failureReason } from './task-comment.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
} from './task-ids.js';
import {
	resolveTrackerRef,
	describeUnresolvedRef,
	trackerOps,
	foreignRefusal,
	unknownProjectRefusal,
	projectTracker,
	implicitProject,
} from './task-tracker-ref.js';
import { createTask } from './task-create.js';

const BOARDS_FLAGS = ['--parent', '--title', '--type', '--description-file'];

/** `--project <name>`, for `create-parent`, which has no project argument. */
function takeProjectFlag(args) {
	const at = args.indexOf('--project');
	if (at === -1) return { rest: args };
	return {
		project: args[at + 1],
		rest: [...args.slice(0, at), ...args.slice(at + 2)],
	};
}

/**
 * Take the Boards flags (`--parent`, `--title`, `--type`, `--description-file`)
 * and their values out of `args`.
 *
 * @returns {{ flags: object, rest: string[], found: boolean }}
 */
export function takeBoardsFlags(args) {
	const flags = {};
	let rest = [...args];
	let found = false;
	for (const flag of [...BOARDS_FLAGS, '--approved']) {
		const idx = rest.indexOf(flag);
		if (idx === -1) continue;
		found = true;
		if (flag === '--approved') {
			flags.approved = true;
			rest = [...rest.slice(0, idx), ...rest.slice(idx + 1)];
			continue;
		}
		flags[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] =
			rest[idx + 1];
		rest = [...rest.slice(0, idx), ...rest.slice(idx + 2)];
	}
	return { flags, rest, found };
}

/** The tracker module for a command that needs Azure DevOps, or an error result. */
function boardsTracker(hubRoot, project) {
	let tracker;
	try {
		tracker = projectTracker(hubRoot, project);
	} catch (err) {
		return { error: err.message };
	}
	if (tracker.NAME !== 'azure-devops') {
		const config = readHubConfig(hubRoot ?? HUB_ROOT);
		const { name } = trackerProjectName(config, project);
		const own = config?.projects?.[name]?.tracker;
		return {
			error: own
				? `project "${name}" does not use Azure DevOps (its tracker is ${tracker.NAME}); nothing was created`
				: 'this hub does not use Azure DevOps (tracker.plugin is not azure-devops); nothing was created',
		};
	}
	return { tracker };
}

function readDescription(file, fsMod) {
	if (file === undefined) return { text: undefined };
	if (typeof file !== 'string' || !fsMod.existsSync(file)) {
		return { error: `description file not found: ${file}` };
	}
	return readHandedText(file, 'description file', fsMod);
}

/**
 * `task create <project> ado <slug> --parent <id> --title <text> [--type T]
 * [--description-file F] [--verifier V] ...` on an Azure DevOps hub: creates
 * the child work item under the parent (tagged `agistra`), then the local task
 * file `task_ado-<id>_<slug>.md`, so Azure DevOps assigns the id. If the
 * local file cannot be written the work item stays; its link is in the error.
 */
export function createBoardsTask(
	project,
	slug,
	{
		fields = {},
		flags = {},
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		isVaultShaped = false,
		fsMod = fs,
		hubRoot,
		trackerOpts,
	} = {},
) {
	if (!project) return { ok: false, error: 'project is required' };
	if (!slug) return { ok: false, error: 'slug is required' };
	if (!fields.verifier) return { ok: false, error: 'verifier is required' };
	if (!flags.parent) {
		return {
			ok: false,
			error:
				'--parent <work item id> is required: the parent the child is created under',
		};
	}
	// A title is one clean line: the work item and the file heading carry no
	// line break, control character, bidi override or zero-width character.
	const title = cleanLine(flags.title);
	if (!title) {
		return { ok: false, error: '--title <text> is required' };
	}
	// Checked before the work item exists, not only when the file is written.
	try {
		serializeFrontmatter(fields);
	} catch (err) {
		return { ok: false, error: err.message };
	}
	const unknown = unknownProjectRefusal(hubRoot, project, projectsRoot);
	if (unknown) return { ok: false, error: unknown };
	const found = boardsTracker(hubRoot, project);
	if (found.error) return { ok: false, error: found.error };
	const description = readDescription(flags.descriptionFile, fsMod);
	if (description.error) return { ok: false, error: description.error };
	const titleRefusal = refuseText(title, 'title');
	if (titleRefusal) return { ok: false, error: titleRefusal };

	let url;
	try {
		url = found.tracker.createItem(
			{
				parent: flags.parent,
				title,
				description: description.text,
				type: flags.type,
			},
			trackerOps({ hubRoot, trackerOpts }),
		);
	} catch (err) {
		return {
			ok: false,
			error: `creating the work item failed: ${failureReason(err)}`,
		};
	}
	const ref = found.tracker.parseRef(url);
	const body = `\n# ${title}\n\n**Azure DevOps:** ${url}\n${
		description.text ? `\n${description.text.trim()}\n` : ''
	}`;
	const created = createTask(project, `ado-${ref.number}`, slug, {
		fields: { ...fields, 'azure-devops': url },
		body,
		projectsRoot,
		isVaultShaped,
		fsMod,
	});
	if (!created.ok) {
		return {
			ok: false,
			error: `the work item was created (${url}) but the task file was not: ${created.error}`,
			workItem: url,
		};
	}
	return { ...created, workItem: url };
}

/**
 * `task create-parent --title <text> [--type T] [--description-file F] --approved`
 * on an Azure DevOps hub: creates a parent-level work item, tagged `agistra`.
 * `--approved` says the team lead said yes for this exact item; there is no
 * setting that allows it without asking.
 */
export function createParentItem(
	args,
	{
		hubRoot,
		trackerOpts,
		fsMod = fs,
		execFn = execFileSync,
		projectsRoot = DEFAULT_PROJECTS_ROOT,
	} = {},
) {
	const { project: given, rest } = takeProjectFlag(args);
	const { flags } = takeBoardsFlags(rest);
	if (!flags.approved) {
		return {
			ok: false,
			error:
				"a parent work item needs the team lead's yes for this exact item: say so with --approved. Nothing was created",
		};
	}
	// A title is one clean line: the work item and the file heading carry no
	// line break, control character, bidi override or zero-width character.
	const title = cleanLine(flags.title);
	if (!title) {
		return { ok: false, error: '--title <text> is required' };
	}
	const implied = given ? { project: given } : implicitProject(hubRoot, execFn);
	const refused =
		implied.error ??
		unknownProjectRefusal(hubRoot, implied.project, projectsRoot);
	if (refused) return { ok: false, error: refused };
	const found = boardsTracker(hubRoot, implied.project);
	if (found.error) return { ok: false, error: found.error };
	const description = readDescription(flags.descriptionFile, fsMod);
	if (description.error) return { ok: false, error: description.error };
	const titleRefusal = refuseText(title, 'title');
	if (titleRefusal) return { ok: false, error: titleRefusal };
	try {
		const url = found.tracker.createItem(
			{
				title,
				description: description.text,
				type: flags.type,
				asParent: true,
			},
			trackerOps({ hubRoot, trackerOpts }),
		);
		return { ok: true, workItem: url, id: found.tracker.parseRef(url).number };
	} catch (err) {
		return {
			ok: false,
			error: `creating the work item failed: ${failureReason(err)}`,
		};
	}
}

const PR_FLAGS = [
	'--head',
	'--base',
	'--repo',
	'--title',
	'--description-file',
];

/**
 * `task create-pr <id> --title <text> [--head <branch>] [--base <branch>]
 * [--repo <project/repository>] [--description-file <path>]` on an Azure
 * DevOps hub: opens a pull request in Azure Repos, linked to the task's work
 * item. The head defaults to the current branch, the base to the repository's
 * default branch, the repository to the one `origin` names. The title and
 * description reach Azure DevOps in a temp file, not on a command line.
 */
export function createPullRequestForTask(
	args,
	{
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		fsMod = fs,
		hubRoot,
		trackerOpts,
		execFn = execFileSync,
	} = {},
) {
	let rest = [...args];
	const flags = {};
	for (const flag of PR_FLAGS) {
		const idx = rest.indexOf(flag);
		if (idx === -1) continue;
		flags[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] =
			rest[idx + 1];
		rest = [...rest.slice(0, idx), ...rest.slice(idx + 2)];
	}
	const [id] = rest;
	if (!id) return { ok: false, error: 'task id is required' };
	// A title is one clean line: no line break, control character, bidi
	// override or zero-width character reaches the pull request.
	const title = cleanLine(flags.title);
	if (!title) {
		return { ok: false, error: '--title <text> is required' };
	}
	const resolved = resolveTask(id, { projectsRoot, fsMod });
	const found = boardsTracker(hubRoot, resolved.project);
	if (found.error) {
		return {
			ok: false,
			error: `${found.error.replace('nothing was created', 'no pull request was opened')} (on GitHub, open it with gh pr create)`,
		};
	}
	const description = readDescription(flags.descriptionFile, fsMod);
	if (description.error) return { ok: false, error: description.error };
	const titleRefusal = refuseText(title, 'title');
	if (titleRefusal) return { ok: false, error: titleRefusal };
	if (!resolved.path) return unresolvedResult(id, resolved);
	const { meta, body } = parseFrontmatter(
		fsMod.readFileSync(resolved.path, 'utf-8'),
	);
	const foreign = foreignRefusal(hubRoot, resolved.project, meta, body);
	if (foreign) return { ok: false, error: foreign };
	const ref = resolveTrackerRef(meta, body, found.tracker);
	if (!ref) {
		return {
			ok: false,
			error: `${describeUnresolvedRef(meta, found.tracker)}: the task has no work item to link the pull request to`,
		};
	}
	let head = flags.head;
	if (head === undefined) {
		try {
			head = execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
				encoding: 'utf-8',
			}).trim();
		} catch (err) {
			return {
				ok: false,
				error: `could not read the current branch: ${err.message}`,
			};
		}
		if (!head || head === 'HEAD') {
			return {
				ok: false,
				error: 'no branch is checked out: give --head <branch>',
			};
		}
	}
	try {
		const url = found.tracker.createPr(
			{
				repo: flags.repo,
				base: flags.base,
				head,
				title,
				body: description.text,
				workItemId: ref.number,
			},
			trackerOps({ execFn, hubRoot, trackerOpts }),
		);
		return { ok: true, pr: url, workItem: ref.number, head };
	} catch (err) {
		return {
			ok: false,
			error: `opening the pull request failed: ${failureReason(err)}`,
		};
	}
}
