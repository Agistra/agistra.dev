/**
 * task-transition.js — `task transition`, in three steps: validate (nothing is
 * written), local write, tracker mirror.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
	parseFrontmatter,
	changeTaskStatus,
	taskNumberOf,
	writableTaskStates,
} from './tasks.js';
import { parseGithubIssueRef } from './ticket-drift.js';
import { scanForSecrets, formatSecretScanError } from './secret-scan.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
	numberMismatchWarning,
} from './task-ids.js';
import {
	resolveGithubRef,
	trackerFor,
	trackerRefusal,
	foreignRefusal,
	projectTracker,
	resolveTrackerRef,
	describeUnresolvedRef,
	trackerOps,
	checkLabelsExist,
} from './task-tracker-ref.js';
import { refuseMove } from './task-moves.js';
import {
	readOverride,
	writeOverrideLine,
	postOverrideComment,
} from './task-override.js';

/**
 * Find the ticket a transition is asked for. Refuses a bad state, a refused
 * tracker, an unresolved id and a secret in the incoming values. Returns
 * `{ taskPath, project }`, or null with the refusal in `result`.
 */
function locateForTransition(
	result,
	id,
	newState,
	{ projectsRoot, frontmatterUpdates, hubRoot },
) {
	// A missing, empty or unknown state is refused before anything is read or
	// written: no local write, no file move, no GitHub call. There is no
	// default state; closing a ticket is `transition <id> closed`, said out loud.
	const states = writableTaskStates();
	if (
		typeof newState !== 'string' ||
		newState.trim() === '' ||
		!states.includes(newState)
	) {
		const given =
			typeof newState === 'string' && newState.trim() !== ''
				? `unknown state "${newState}"`
				: 'a new state is required';
		result.error = `${given}. Valid states: ${states.join(', ')}. Nothing was changed.`;
		return null;
	}

	const resolved = resolveTask(id, { projectsRoot });

	// A refused tracker setting fails here, before any local write.
	const refused = trackerRefusal(hubRoot, resolved.project);
	if (refused) {
		result.error = refused;
		return null;
	}

	const taskPath = resolved.path;
	if (!taskPath) {
		const failure = unresolvedResult(id, resolved);
		result.error = failure.error;
		if (failure.matches) result.matches = failure.matches;
		return null;
	}
	result.project = resolved.project;
	result.resolvedFile = path.basename(taskPath);
	result.warnings = [];
	const mismatch = numberMismatchWarning(id, taskPath);
	if (mismatch) result.warnings.push(mismatch);

	// Secret scan the incoming frontmatter-updates values before writing —
	// never partially writes the file. Only the caller-supplied updates are
	// scanned here (not the file's own pre-existing frontmatter/body), since
	// those are the only new content this call introduces.
	const frontmatterUpdatesContent = Object.values(frontmatterUpdates)
		.map(String)
		.join('\n');
	const secretMatch = scanForSecrets(frontmatterUpdatesContent);
	if (secretMatch) {
		result.error = formatSecretScanError(secretMatch);
		result.steps.push({ step: 'local-write', ok: false, error: result.error });
		return null;
	}

	return { taskPath, project: resolved.project };
}

/**
 * Read the ticket as it is and check the move can start. Returns the state
 * before the move, or null when `result` is already final: nothing to change,
 * or a label the move needs is missing.
 */
function checkBeforeWrite(
	result,
	{ taskPath, project },
	newState,
	{ execFn, frontmatterUpdates, hubRoot, override, mergeCheck },
) {
	const rawBefore = fs.readFileSync(taskPath, 'utf-8');
	const { meta: metaBefore, body: bodyBefore } = parseFrontmatter(rawBefore);
	const oldState = metaBefore.status;

	// Already in the target state: nothing to write and nothing to tell GitHub.
	// (A caller that also supplies --github is changing the ticket, so that
	// call goes on to the normal path.)
	if (oldState === newState && Object.keys(frontmatterUpdates).length === 0) {
		result.ok = true;
		result.path = taskPath;
		result.note = `nothing changed: ${project}#task_${taskNumberOf(taskPath)} is already ${newState}; no file write and no GitHub update`;
		result.mirror = 'skipped (already in target state)';
		return null;
	}

	// A reference for the other tracker: refused before any write, whether it is
	// in the file or comes with this call.
	const foreign = foreignRefusal(
		hubRoot,
		project,
		{ ...metaBefore, ...frontmatterUpdates },
		bodyBefore,
	);
	if (foreign) {
		result.error = foreign;
		return null;
	}

	// The move must be in the table, unless an override was accepted.
	const refusal = override
		? null
		: refuseMove({
				from: oldState,
				to: newState,
				verifier: metaBefore.verifier,
				mergeCheck,
			});
	if (refusal) {
		result.error = `${refusal} Nothing was changed.`;
		return null;
	}

	// Before any write: the issue's repository must have the label this move
	// adds. A missing label stops the move here, with nothing written locally or
	// on GitHub; the command never creates labels itself.
	{
		const earlyIncoming =
			frontmatterUpdates.github ?? frontmatterUpdates['github-issue'];
		const earlyRef =
			earlyIncoming !== undefined
				? parseGithubIssueRef(earlyIncoming)
				: resolveGithubRef(metaBefore, bodyBefore);
		if (earlyRef && newState !== 'closed') {
			const check = checkLabelsExist(
				earlyRef,
				[newState],
				execFn,
				trackerFor(hubRoot, project),
			);
			if (check) {
				result.error = check;
				return null;
			}
		}
	}

	return { metaBefore, bodyBefore, oldState };
}

/**
 * Step 1 + 2: atomic local write (frontmatter status + filename rename).
 * Returns whether it was written.
 */
function writeTransition(result, taskPath, newState, frontmatterUpdates) {
	let newPath;
	try {
		newPath = changeTaskStatus(taskPath, newState, frontmatterUpdates);
		result.steps.push({ step: 'local-write', ok: true, path: newPath });
	} catch (err) {
		result.steps.push({ step: 'local-write', ok: false, error: err.message });
		result.error = `local write failed: ${err.message}`;
		return false;
	}
	result.path = newPath;
	return true;
}

/**
 * Tell the tracker about a move that is already written locally, and record the
 * outcome in `result`.
 */
function mirrorTransition(
	result,
	{ metaBefore, bodyBefore, oldState, newState },
	{ execFn, frontmatterUpdates, hubRoot, trackerOpts, project },
) {
	// No tracker configured for this task — local-only transition is complete.
	// Prefer this call's own incoming --github value (if supplied) over the
	// file's pre-update frontmatter/body — see the doc comment of transitionTask.
	const tracker = trackerFor(hubRoot, project);
	const incomingGithub =
		frontmatterUpdates.github ??
		frontmatterUpdates['github-issue'] ??
		(tracker?.REF_FIELD ? frontmatterUpdates[tracker.REF_FIELD] : undefined);
	const githubRef =
		incomingGithub !== undefined
			? typeof tracker?.parseRef === 'function'
				? tracker.parseRef(incomingGithub)
				: parseGithubIssueRef(incomingGithub)
			: resolveTrackerRef(metaBefore, bodyBefore, tracker);
	if (!githubRef) {
		result.ok = true;
		// The incoming --github value's own unparseable-but-present case keeps
		// the existing "no tracker configured" wording (a supplied value that
		// doesn't resolve to a real issue, e.g. a PR URL, is a caller mistake,
		// not evidence a tracker field exists on the file) -- only the file's
		// own frontmatter field gets the more specific message.
		result.mirror =
			incomingGithub !== undefined
				? 'skipped (no tracker configured)'
				: describeUnresolvedRef(metaBefore, tracker);
		return;
	}

	// Step 3: tracker sync and post-verify (label swap, or close, then a
	// read-back). A failure leaves the local write in place.
	let mirror;
	try {
		mirror = projectTracker(hubRoot, project).changeState(
			githubRef,
			{ oldState, newState },
			trackerOps({ execFn, hubRoot, trackerOpts }),
		);
	} catch (err) {
		result.error = err.message;
		return;
	}
	result.steps.push(...mirror.steps);
	if (!mirror.ok) {
		result.error = mirror.error;
		return;
	}

	result.ok = true;
	result.mirror = 'synced';
}

/**
 * `task transition <id> <new-state> [--github <url>] [--override "<reason>" --by <role>]` — the atomic, ordered
 * lifecycle transition (AC 2). The state is required: a missing, empty or
 * unknown one is refused with the valid states, and nothing is changed. The optional `--github <url>` flag sets the `github:` frontmatter field in the same call.
 *
 * A move that is not in the table of task-moves.js is refused unless an
 * override is accepted (task-override.js). `mergeCheck` is an internal option
 * of the merge check; no command-line flag sets it.
 *
 *   1. frontmatter `status:` update (via changeTaskStatus)
 *   2. frontmatter `github:` update (if `--github` flag supplied)
 *   3. filename infix rename (via changeTaskStatus, same call)
 *   4. tracker sync through the selected tracker module (lib/tracker.js) —
 *      on GitHub: remove old `state:*` label, add new one (only when a
 *      `github`/`github-issue` tracker reference is present)
 *   5. post-verify: read the item back and confirm the new state actually
 *      landed — explicit failure if not (no silent success)
 *
 * Steps 1-3 are a single atomic local write (already true of
 * `changeTaskStatus` — content write then rename). If the local write
 * succeeds but the tracker mirror (steps 4-5) fails, the result reports
 * `ok: false` with the specific failed step while leaving the local write
 * in place (per ticket-lifecycle-mode's "local write is authoritative and
 * happens first" rule) — the caller/CLI exits non-zero and the failure is
 * not swallowed.
 *
 * Tracker-ref resolution: when this same call supplies a
 * `frontmatterUpdates.github`/`frontmatterUpdates['github-issue']` value
 * (i.e. `--github <url>` was passed), that incoming value is resolved first
 * and used for the mirror sync — not the file's pre-update frontmatter/body.
 * Otherwise resolution falls back to `resolveGithubRef(metaBefore, bodyBefore)`
 * exactly as before. This matters because a task's prior `github:` field can
 * hold a non-issue reference (e.g. a PR URL, before the issue URL was ever
 * written) that `resolveGithubRef` can't parse — without preferring the
 * incoming value, a `--github <valid-issue-url>` call would silently report
 * "no tracker configured" and skip the mirror even though it just supplied a
 * good reference in the same call.
 */
export function transitionTask(
	id,
	newState,
	{
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		execFn = execFileSync,
		frontmatterUpdates = {},
		hubRoot,
		trackerOpts,
		override: reason,
		by,
		mergeCheck = false,
		now = () => new Date(),
	} = {},
) {
	const result = { ok: false, steps: [] };

	const ticket = locateForTransition(result, id, newState, {
		projectsRoot,
		frontmatterUpdates,
		hubRoot,
	});
	if (!ticket) return result;

	const override = readOverride(
		{ override: reason, by },
		{ ...ticket, hubRoot, projectsRoot },
	);
	if (override?.error) {
		result.error = override.error;
		return result;
	}

	const before = checkBeforeWrite(result, ticket, newState, {
		execFn,
		frontmatterUpdates,
		hubRoot,
		override,
		mergeCheck,
	});
	if (!before) return result;

	if (!writeTransition(result, ticket.taskPath, newState, frontmatterUpdates)) {
		return result;
	}

	const line =
		override &&
		writeOverrideLine(
			result,
			override,
			{ from: before.oldState, to: newState },
			now(),
		);
	if (override && !line) return result;

	mirrorTransition(
		result,
		{ ...before, newState },
		{
			execFn,
			frontmatterUpdates,
			hubRoot,
			trackerOpts,
			project: ticket.project,
		},
	);
	// The comment is posted even when the state mirror failed: the move happened.
	if (line) {
		const tracker = trackerFor(hubRoot, ticket.project);
		const ref = resolveTrackerRef(
			before.metaBefore,
			before.bodyBefore,
			tracker,
		);
		if (ref) {
			const mirrorError = result.ok ? null : result.error;
			postOverrideComment(
				result,
				ref,
				line,
				trackerOps({
					execFn,
					hubRoot,
					trackerOpts,
					project: ticket.project,
				}),
			);
			if (mirrorError) {
				result.ok = false;
				result.error = mirrorError;
			}
		}
	}
	return result;
}
