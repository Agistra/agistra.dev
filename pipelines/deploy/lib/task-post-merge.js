/**
 * task-post-merge.js — `task post-merge-check <pr>`: close the ticket of a
 * merged pull request and fast-forward the default branch.
 */

import { execFileSync } from 'node:child_process';

import {
	implicitProject,
	projectTracker,
	unknownProjectRefusal,
} from './task-tracker-ref.js';
import { cleanLine } from './tracker-contract.js';
import { DEFAULT_PROJECTS_ROOT } from './task-ids.js';
import { leadingTaskId } from './tasks.js';
import {
	ticketNumberOfBranch,
	openTickets,
	fetchPrState,
	closeForPr,
} from './task-close.js';

function normalizeGhErrorMessage(err) {
	if (!err) return 'unknown error';
	if (typeof err.message === 'string' && err.message.trim())
		return err.message.trim();
	return String(err);
}

function readTextCommand(execFn, cmd, args) {
	return execFn(cmd, args, { encoding: 'utf-8' }).trim();
}

function fetchDefaultBranch(execFn, trackerOpts, hubRoot, trackerProject) {
	return projectTracker(hubRoot, trackerProject).readDefaultBranch({
		execFn,
		...(hubRoot ? { hubRoot } : {}),
		...trackerOpts,
	});
}

/** `<project>#task_<id>` as `{ project, number }`, or null. */
function parseTicketRef(ref) {
	const m = /^(.+)#(task_.+)$/.exec(ref ?? '');
	const number = m && leadingTaskId(m[2]);
	return number && m[2] === `task_${number}` ? { project: m[1], number } : null;
}

/**
 * Which ticket a pull request belongs to: `ticket` (`<project>#task_<id>`) when
 * given, else the open ticket whose id the head branch names
 * (`feat|fix/task_<id>`), narrowed by `project`. Null ticket comes with a
 * reason.
 */
function ticketOfPr(pr, { ticket, project, projectsRoot }) {
	if (ticket) {
		const parsed = parseTicketRef(ticket);
		return parsed
			? { ticket: parsed }
			: {
					reason: `--ticket must be <project>#task_N or <project>#task_ado-N, got "${ticket}"`,
				};
	}
	const number = ticketNumberOfBranch(pr.headRefName);
	if (!number) {
		return {
			reason: `branch ${pr.headRefName ?? '(unknown)'} does not name a ticket`,
		};
	}
	const matches = openTickets(projectsRoot, project).filter(
		(t) => t.number === number,
	);
	if (matches.length === 0) {
		return {
			reason: `no open ticket task_${number} for branch ${pr.headRefName}`,
		};
	}
	if (matches.length > 1) {
		return {
			reason: `task_${number} is open in ${matches.map((m) => m.project).join(', ')}: give --project or --ticket`,
		};
	}
	return { ticket: matches[0] };
}

export function postMergeCheck(
	prNumber,
	{
		execFn = execFileSync,
		trackerOpts,
		hubRoot,
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		project,
		ticket,
		transition,
		apply = true,
	} = {},
) {
	if (!prNumber) {
		return { ok: false, error: 'pr-number is required' };
	}

	// A pull request number alone names no project: take the one given, else
	// the checkout's.
	const given = parseTicketRef(ticket)?.project ?? project;
	const implied = given ? {} : implicitProject(hubRoot, execFn);
	const trackerProject = given ?? implied.project;
	const refused =
		implied.error ??
		unknownProjectRefusal(hubRoot, trackerProject, projectsRoot);
	if (refused) {
		return { ok: false, error: refused, prNumber: String(prNumber) };
	}

	const pr = fetchPrState(
		prNumber,
		execFn,
		trackerOpts,
		hubRoot,
		trackerProject,
	);
	if (pr.error) {
		return { ok: false, error: pr.error, prNumber: String(prNumber) };
	}

	const found = ticketOfPr(pr, {
		ticket,
		project: project ?? (implied.fromCheckout ? implied.project : undefined),
		projectsRoot,
	});
	const close = found.ticket
		? closeForPr(
				found.ticket,
				pr,
				{ projectsRoot, execFn, trackerOpts, hubRoot, transition },
				{ apply },
			)
		: { closed: false, reason: found.reason };

	return {
		...gitSyncAfterMerge(prNumber, pr, {
			execFn,
			trackerOpts,
			hubRoot,
			trackerProject,
		}),
		close,
	};
}

/** The merged pull request as the result reports it. */
function mergedPrSummary(pr) {
	return {
		number: pr.number,
		state: pr.state,
		mergedAt: pr.mergedAt ?? null,
		baseRefName: pr.baseRefName ?? null,
		title: pr.title == null ? null : cleanLine(pr.title),
		url: pr.url ?? null,
	};
}

/**
 * Fetch and fast-forward the checked-out branch. Returns why it could not, or
 * null when it did. A dirty tree is left alone.
 */
function fastForwardCheckout(execFn) {
	const dirty = readTextCommand(execFn, 'git', ['status', '--porcelain']);
	if (dirty) return 'dirty working tree; aborting without git fetch or pull';

	try {
		execFn('git', ['fetch', 'origin'], { encoding: 'utf-8' });
	} catch (err) {
		return `git fetch failed: ${normalizeGhErrorMessage(err)}`;
	}

	try {
		execFn('git', ['pull', '--ff-only'], { encoding: 'utf-8' });
	} catch (err) {
		return `fast-forward failed: ${normalizeGhErrorMessage(err)}`;
	}
	return null;
}

function gitSyncAfterMerge(
	prNumber,
	pr,
	{ execFn, trackerOpts, hubRoot, trackerProject },
) {
	const merged =
		Boolean(pr.mergedAt) || String(pr.state).toUpperCase() === 'MERGED';
	if (!merged) {
		return {
			ok: true,
			prNumber: String(prNumber),
			merged: false,
			state: pr.state,
			baseRefName: pr.baseRefName ?? null,
			message: `PR #${prNumber} is not merged; no git action taken.`,
		};
	}

	const defaultBranch =
		fetchDefaultBranch(execFn, trackerOpts, hubRoot, trackerProject) ??
		pr.baseRefName ??
		null;
	if (!defaultBranch) {
		return {
			ok: false,
			error: 'default branch could not be determined',
			prNumber: String(prNumber),
		};
	}

	const currentBranch = readTextCommand(execFn, 'git', [
		'branch',
		'--show-current',
	]);
	if (currentBranch === '') {
		return {
			ok: true,
			prNumber: String(prNumber),
			merged: true,
			defaultBranch,
			currentBranch,
			fastForward: `skipped (not on ${defaultBranch})`,
			pr: mergedPrSummary(pr),
			message: `PR #${prNumber} is merged; fast-forward skipped (detached HEAD, not on ${defaultBranch}).`,
		};
	}
	if (currentBranch !== defaultBranch) {
		return {
			ok: false,
			error: `post-merge-check must run on the default branch (${defaultBranch}); current branch is ${currentBranch}`,
			prNumber: String(prNumber),
			defaultBranch,
			currentBranch,
		};
	}

	const failure = fastForwardCheckout(execFn);
	if (failure) {
		return {
			ok: false,
			error: failure,
			prNumber: String(prNumber),
			defaultBranch,
			currentBranch,
		};
	}

	const headInfo = readTextCommand(execFn, 'git', [
		'log',
		'-1',
		'--format=%H%n%s',
	]).split(/\r?\n/);
	const [sha = '', subject = ''] = headInfo;

	return {
		ok: true,
		prNumber: String(prNumber),
		merged: true,
		defaultBranch,
		currentBranch,
		pr: mergedPrSummary(pr),
		head: {
			sha,
			subject,
		},
		message: `Default branch ${defaultBranch} fast-forwarded after confirming PR #${prNumber} was merged.`,
	};
}
