/**
 * task-close.js — close a ticket when its pull request merged, and the
 * `task post-merge-check --sweep` over a project.
 */

import { execFileSync } from 'node:child_process';

import { listAllTasks, leadingTaskId } from './tasks.js';
import { DEFAULT_PROJECTS_ROOT } from './task-ids.js';
import {
	projectTracker,
	trackerFor,
	trackerRefusal,
	unknownProjectRefusal,
	resolveTrackerRef,
	trackerOps,
} from './task-tracker-ref.js';
import { readTask } from './task-files.js';
import { transitionTask } from './task-transition.js';

/** A base branch other work stacks on: closing the ticket there would be early. */
const STACKED_BASE = /^(feat|fix)\//;

/**
 * The pull request numbers in a ticket's `prs` frontmatter field: a comma
 * separated value (`5, 6`) or YAML items. Null when the field is
 * absent or empty, so the caller moves on to the next source.
 */
export function ticketPrsField(meta) {
	const raw = meta?.prs;
	if (raw === undefined || raw === null) return null;
	const text = Array.isArray(raw) ? raw.join(',') : String(raw);
	const numbers = [...text.matchAll(/\d+/g)].map((m) => Number(m[0]));
	return numbers.length > 0 ? numbers : null;
}

/**
 * The ticket id (`5`, `ado-123`) when a branch is named `feat/task_<id>...` or
 * `fix/task_<id>...`.
 */
export function ticketNumberOfBranch(branch) {
	const m = /^(?:feat|fix)\/(.*)$/.exec(branch ?? '');
	return m ? leadingTaskId(m[1]) : null;
}

/** The open tickets (todo or in flight) of one project, or of all of them. */
export function openTickets(projectsRoot, project) {
	const out = [];
	for (const entry of listAllTasks(projectsRoot)) {
		if (project && entry.project !== project) continue;
		const files = [
			...entry.todos.map((file) => ({ file, state: 'todo' })),
			...entry.inFlight,
		];
		for (const { file, state } of files) {
			const num = leadingTaskId(file);
			if (num) out.push({ project: entry.project, number: num, state });
		}
	}
	return out;
}

/**
 * The ticket's own pull requests and where the list came from, in order: the
 * `prs` field; the pull requests the tracker links to the ticket's issue; or
 * none (then only the pull request being checked counts). The ticket's prose
 * is never read. `{ error }` when the tracker link lookup fails.
 */
function ticketPrSource(ticket, readLinked) {
	const fromField = ticketPrsField(ticket.meta);
	if (fromField) return { numbers: fromField, source: 'prs field' };
	const linked = readLinked();
	if (linked?.error) return { error: linked.error };
	if (linked?.numbers?.length) {
		return { numbers: linked.numbers, source: 'linked issue' };
	}
	return { numbers: [], source: null };
}

/**
 * Why the ticket must stay open although its pull request merged, or null.
 * Reads the other pull requests of the ticket (see `ticketPrSource`) through
 * the tracker. `readLinked` returns `{ numbers }`, `{ error }` or null.
 */
function closeRefusal(pr, ticket, readPr, readLinked = () => null) {
	const state = String(ticket.meta?.status ?? '').trim();
	const verifier = String(ticket.meta?.verifier ?? '')
		.trim()
		.toLowerCase();
	const done =
		state === 'state:qa-passed' ||
		(state === 'state:ready-for-review' && verifier === 'architect');
	if (!done) {
		return `the ticket is ${state || '(no state)'}: it closes only at state:qa-passed, or at state:ready-for-review when its verifier is Architect`;
	}
	const merged =
		Boolean(pr.mergedAt) || String(pr.state).toUpperCase() === 'MERGED';
	if (!merged) return `PR #${pr.number} is not merged`;
	if (STACKED_BASE.test(pr.baseRefName ?? '')) {
		return `PR #${pr.number} merged into the stacked base ${pr.baseRefName}, not into a line base`;
	}
	const own = ticketPrSource(ticket, readLinked);
	if (own.error) {
		return `could not read the pull requests linked to the ticket's issue: ${own.error}`;
	}
	for (const n of own.numbers) {
		if (n === Number(pr.number)) continue;
		const other = readPr(n);
		if (other.error) {
			// A number that is not a pull request does not hold the ticket.
			if (/not found/i.test(other.error)) continue;
			return `could not read PR #${n} from the ticket's ${own.source}: ${other.error}`;
		}
		if (String(other.state).toUpperCase() === 'OPEN') {
			return `the ticket's ${own.source} lists PR #${n}, which is still open`;
		}
	}
	return null;
}

/**
 * Close a ticket through the same path as `task transition <id> closed`. The
 * move is retried once when it fails; a retry that finds the file already
 * closed is checked against the tracker, because the first attempt may have
 * moved the file and failed on the tracker.
 */
export function closeTicketWithRetry(
	id,
	{ transition = transitionTask, ...opts } = {},
) {
	// The merge check may close from any open state.
	opts = { ...opts, mergeCheck: true };
	const first = transition(id, 'closed', opts);
	if (first.ok) return { ...first, attempts: 1 };
	const second = transition(id, 'closed', opts);
	const result = { ...second, attempts: 2, firstError: first.error ?? null };
	if (!second.ok || !/already closed/.test(second.note ?? '')) return result;
	try {
		const task = readTask(id, { projectsRoot: opts.projectsRoot });
		const tracker = projectTracker(opts.hubRoot, task.project);
		const ref = task.ok
			? resolveTrackerRef(task.meta, task.body, tracker)
			: null;
		if (ref && typeof tracker.readItemState === 'function') {
			const state = tracker.readItemState(ref, trackerOps(opts));
			if (!/closed|done|removed/i.test(String(state.state))) {
				return {
					...result,
					ok: false,
					error: `retry found the ticket file closed but the tracker item is ${state.state}: ${first.error ?? 'first attempt failed'}`,
				};
			}
		}
	} catch (err) {
		return {
			...result,
			ok: false,
			error: `tracker check failed: ${err.message}`,
		};
	}
	return result;
}

export function fetchPrState(prNumber, execFn, trackerOpts, hubRoot, project) {
	return projectTracker(hubRoot, project).readPrState(prNumber, {
		execFn,
		...(hubRoot ? { hubRoot } : {}),
		...trackerOpts,
	});
}

/**
 * Close the ticket a merged pull request belongs to, or say why not.
 * `ticket` is `{ project, number }`; with `apply: false` nothing is written.
 */
export function closeForPr(ticket, pr, ctx, { apply }) {
	const id = `${ticket.project}#task_${ticket.number}`;
	const task = readTask(id, { projectsRoot: ctx.projectsRoot });
	if (!task.ok) return { ticket: id, closed: false, reason: task.error };
	const readPr = (n) =>
		fetchPrState(n, ctx.execFn, ctx.trackerOpts, ctx.hubRoot, ticket.project);
	const readLinked = () => {
		try {
			const tracker = projectTracker(ctx.hubRoot, ticket.project);
			if (typeof tracker.readLinkedPrs !== 'function') return null;
			const ref = resolveTrackerRef(task.meta, task.body, tracker);
			if (!ref) return null;
			return tracker.readLinkedPrs(ref, trackerOps(ctx));
		} catch (err) {
			return { error: err.message };
		}
	};
	const reason = closeRefusal(pr, task, readPr, readLinked);
	if (reason) return { ticket: id, pr: pr.number, closed: false, reason };
	if (!apply)
		return { ticket: id, pr: pr.number, closed: false, wouldClose: true };
	const r = closeTicketWithRetry(id, {
		projectsRoot: ctx.projectsRoot,
		execFn: ctx.execFn,
		hubRoot: ctx.hubRoot,
		trackerOpts: ctx.trackerOpts,
		transition: ctx.transition,
	});
	return r.ok
		? { ticket: id, pr: pr.number, closed: true, attempts: r.attempts }
		: {
				ticket: id,
				pr: pr.number,
				closed: false,
				reason: r.error,
				attempts: r.attempts,
			};
}

/**
 * `task post-merge-check --sweep --project <p> [--apply]`: every in-flight
 * ticket of the project whose branch (feat|fix/task_<id>) has a merged pull
 * request. Lists the closes it would make; closes only with `apply`.
 * Run it from the project's own checkout: the branch lookup reads that repo.
 */
export function sweepMergedTickets(
	project,
	{
		apply = false,
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		execFn = execFileSync,
		hubRoot,
		trackerOpts,
		transition,
		cwd = process.cwd(),
	} = {},
) {
	if (!project) return { ok: false, error: '--sweep needs --project <name>' };
	const unknown = unknownProjectRefusal(hubRoot, project, projectsRoot);
	if (unknown) return { ok: false, error: unknown };
	const tracker = trackerFor(hubRoot, project);
	if (!tracker) return { ok: false, error: trackerRefusal(hubRoot, project) };
	const ctx = { projectsRoot, execFn, hubRoot, trackerOpts, transition };
	const tickets = openTickets(projectsRoot, project).filter(
		(t) => t.state !== 'todo',
	);
	const closes = [];
	const refused = [];
	for (const t of tickets) {
		let latest = null;
		for (const kind of ['feat', 'fix']) {
			const found = tracker.latestBranchPr(
				{ branch: `${kind}/task_${t.number}`, cwd },
				trackerOps(ctx),
			);
			if (found.number != null) {
				latest = found;
				break;
			}
		}
		if (!latest || String(latest.state).toUpperCase() !== 'MERGED') continue;
		const pr = fetchPrState(
			latest.number,
			execFn,
			trackerOpts,
			hubRoot,
			project,
		);
		if (pr.error) {
			refused.push({ ticket: `${project}#task_${t.number}`, reason: pr.error });
			continue;
		}
		const row = closeForPr(t, pr, ctx, { apply });
		(row.closed || row.wouldClose ? closes : refused).push(row);
	}
	return {
		ok: true,
		project,
		apply,
		checked: tickets.length,
		closes,
		refused,
		message: apply
			? `Closed ${closes.length} ticket(s); ${refused.length} left open.`
			: `Would close ${closes.length} ticket(s); ${refused.length} left open. Add --apply to close them.`,
	};
}
