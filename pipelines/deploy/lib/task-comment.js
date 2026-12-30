/**
 * task-comment.js — post a comment on a tracker item and verify it landed;
 * `task comment`.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

import { parseFrontmatter } from './tasks.js';
import { cleanLine } from './tracker-contract.js';
import { readHandedText, refuseText } from './handed-text.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
} from './task-ids.js';
import {
	projectTracker,
	trackerFor,
	foreignRefusal,
	ownTrackerRefusal,
	resolveTrackerRef,
	describeUnresolvedRef,
	trackerOps,
} from './task-tracker-ref.js';

function fetchComments(kind, ref, ops) {
	return projectTracker(ops.hubRoot, ops.trackerProject).readComments(
		kind,
		ref,
		ops,
	);
}

/**
 * Why a tracker call failed, as one short line. The command line is never
 * repeated: it can hold the report or comment text. Neither is a JSON parse
 * error, which quotes the output it read.
 */
export function failureReason(err) {
	if (err instanceof SyntaxError) return 'the output was not JSON';
	const stderr = String(err?.stderr ?? '')
		.split('\n')
		.find((l) => l.trim());
	const first = String(err?.message ?? err)
		.split('\n')[0]
		.replace(/^Command failed:.*$/, 'the command failed');
	return cleanLine(stderr ?? first).slice(0, 200);
}

/**
 * Post `body` to a GitHub issue or PR, then re-fetch the comment list to
 * confirm it actually landed (the same label post-verify pattern applied
 * to comments). Pushes `post-<kind>`/`verify-<kind>` steps onto `steps` and
 * returns `{ ok, error }` — never throws.
 */
export function postAndVerify(kind, ref, body, ops, steps, evidence) {
	let tracker;
	try {
		tracker = projectTracker(ops.hubRoot, ops.trackerProject);
		if (kind === 'issue') tracker.comment(ref, body, ops);
		else tracker.commentOnPr(ref, body, ops);
		steps.push({ step: `post-${kind}`, ok: true });
	} catch (err) {
		const why = failureReason(err);
		steps.push({ step: `post-${kind}`, ok: false, error: why });
		return { ok: false, error: `posting to ${kind} failed: ${why}` };
	}

	try {
		const comments = fetchComments(kind, ref, ops);
		const landed =
			typeof tracker.commentLanded === 'function'
				? tracker.commentLanded(comments, body)
				: comments.some(
						(c) => typeof c === 'string' && c.includes(body.trim()),
					);
		if (!landed) {
			const msg = `QA report comment not found on ${kind} after posting (post-verify failed)`;
			steps.push({ step: `verify-${kind}`, ok: false, error: msg });
			return { ok: false, error: msg };
		}
		steps.push({ step: `verify-${kind}`, ok: true });
		evidence?.push({
			claim: `QA report landed on ${kind} #${ref.number}`,
			source: tracker.describeCommentRead(kind, ref),
			observed: 'posted comment body found in re-fetched comments',
		});
	} catch (err) {
		const why = failureReason(err);
		steps.push({ step: `verify-${kind}`, ok: false, error: why });
		return {
			ok: false,
			error: `verifying ${kind} post failed: ${why}`,
		};
	}

	return { ok: true };
}

/**
 * `task comment <id> [--file <path>] [text]`: post a comment on the task's
 * tracker item (a PR link, a note), then read the comments back to confirm it
 * landed. Free text can come from a file, so no shell quoting is involved.
 */
export function commentOnTask(
	args,
	{
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		fsMod = fs,
		hubRoot,
		trackerOpts,
		execFn = execFileSync,
	} = {},
) {
	const fileIdx = args.indexOf('--file');
	const file = fileIdx === -1 ? undefined : args[fileIdx + 1];
	const rest =
		fileIdx === -1
			? args
			: [...args.slice(0, fileIdx), ...args.slice(fileIdx + 2)];
	const [id, ...words] = rest;
	if (!id) return { ok: false, error: 'task id is required' };
	let text = words.join(' ');
	if (file !== undefined) {
		if (!fsMod.existsSync(file)) {
			return { ok: false, error: `comment file not found: ${file}` };
		}
		const read = readHandedText(file, 'comment file', fsMod);
		if (read.error) return { ok: false, error: read.error };
		text = read.text;
	}
	if (!text.trim()) {
		return {
			ok: false,
			error: 'the comment is empty: give text or --file <path>',
		};
	}
	const refusal = refuseText(text, 'comment');
	if (refusal) return { ok: false, error: refusal };
	const resolved = resolveTask(id, { projectsRoot, fsMod });
	if (!resolved.path) return unresolvedResult(id, resolved);
	const { meta, body } = parseFrontmatter(
		fsMod.readFileSync(resolved.path, 'utf-8'),
	);
	const { project } = resolved;
	const refused =
		ownTrackerRefusal(hubRoot, project) ??
		foreignRefusal(hubRoot, project, meta, body);
	if (refused) return { ok: false, error: refused, project };
	const tracker = trackerFor(hubRoot, project);
	const ref = resolveTrackerRef(meta, body, tracker);
	if (!ref) {
		return {
			ok: false,
			error: `${describeUnresolvedRef(meta, tracker)}: the task has no tracker item to comment on`,
		};
	}
	const steps = [];
	const evidence = [];
	const ops = trackerOps({ execFn, hubRoot, trackerOpts, project });
	const posted = postAndVerify('issue', ref, text, ops, steps, evidence);
	return {
		ok: posted.ok,
		...(posted.ok ? {} : { error: posted.error }),
		project: resolved.project,
		path: resolved.path,
		steps,
	};
}
