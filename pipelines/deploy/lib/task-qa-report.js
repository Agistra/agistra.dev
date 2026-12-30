/**
 * task-qa-report.js — `task qa-report`: validate the request, post and record
 * the report, then move the ticket by its verdict.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

import { parseFrontmatter, appendTaskSection } from './tasks.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
} from './task-ids.js';
import {
	trackerFor,
	trackerRefusal,
	foreignRefusal,
	projectTracker,
	resolveTrackerRef,
	trackerOps,
	checkLabelsExist,
} from './task-tracker-ref.js';
import { postAndVerify, failureReason } from './task-comment.js';
import { transitionTask } from './task-transition.js';
import { readHandedText, refuseText } from './handed-text.js';
import { refuseMove } from './task-moves.js';

const FAIL_VERDICTS = new Set(['FAIL', 'PARTIAL', 'PARTIAL PASS']);

/**
 * Compose the QA report comment/section body. Content/judgment (which ACs
 * pass, what the findings are) is entirely the caller's (Tester's)
 * responsibility — this only assembles the supplied pieces into one report.
 */
export function composeQaReport(
	id,
	verdict,
	{ findingsContent, gapsContent, evidence } = {},
) {
	const lines = [`## QA Report — ${id}`, '', `**Verdict:** ${verdict}`];
	if (Array.isArray(evidence) && evidence.length > 0) {
		lines.push('', '### Evidence');
		for (const e of evidence) {
			lines.push(
				'',
				`- claim: ${e.claim}`,
				`  source: ${e.source}`,
				`  observed: ${e.observed}`,
			);
		}
	}
	if (findingsContent && findingsContent.trim()) {
		lines.push('', findingsContent.trim());
	}
	if (gapsContent && gapsContent.trim()) {
		lines.push('', '### Gap Closure Reference', '', gapsContent.trim());
	}
	lines.push('');
	return lines.join('\n');
}

const EVIDENCE_FIELDS = ['claim', 'source', 'observed'];

/**
 * Validate a parsed evidence-block array: every entry needs a non-empty
 * string `claim`, `source` and `observed`. Returns an error string, or null
 * when valid.
 */
function validateEvidence(evidence) {
	if (!Array.isArray(evidence) || evidence.length === 0) {
		return 'evidence must be a non-empty JSON array';
	}
	for (const [i, entry] of evidence.entries()) {
		for (const field of EVIDENCE_FIELDS) {
			const v = entry && entry[field];
			if (typeof v !== 'string' || !v.trim()) {
				return `evidence entry ${i + 1} is missing a non-empty "${field}"`;
			}
		}
	}
	return null;
}

/**
 * Discovery of an open PR for the current branch on the same repo as the
 * linked item. Task files have no explicit PR frontmatter field today, so
 * this infers the PR from the current git branch through the tracker.
 *
 * @returns {{ pr?: object|null, skipped?: string, failed?: string }} `pr` is
 *   null when the lookup worked and found none; `skipped` says why there was
 *   nothing to look up; `failed` says why the lookup itself did not work.
 */
function discoverPrRef(githubRef, ops) {
	let branch;
	try {
		branch = ops
			.execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
				encoding: 'utf-8',
			})
			.trim();
	} catch {
		return { skipped: 'the current branch could not be read' };
	}
	if (!branch) return { skipped: 'there is no current branch' };
	if (branch === 'HEAD') return { skipped: 'HEAD is detached' };
	try {
		const pr = projectTracker(ops.hubRoot, ops.trackerProject).findBranchPr(
			githubRef,
			branch,
			ops,
		);
		if (!pr) return { pr: null };
		// A pull request in Azure Repos is named by organisation and number.
		if (githubRef.organization) {
			return {
				pr: { organization: githubRef.organization, number: pr.number },
			};
		}
		return {
			pr: {
				owner: githubRef.owner,
				repo: githubRef.repo,
				number: pr.number,
			},
		};
	} catch (err) {
		if (err?.nothingToLookUp) return { skipped: err.message };
		return { failed: failureReason(err) };
	}
}

/**
 * The verdict's kind, `pass`, `blocked` or `fail`. Null, with the refusal in
 * `result`, for a missing or unknown verdict.
 */
function checkVerdict(result, verdict) {
	if (!verdict) {
		result.error = 'verdict is required';
		return null;
	}
	const verdictUpper = String(verdict).toUpperCase();
	const isPass = verdictUpper === 'PASS';
	const isBlocked = verdictUpper === 'BLOCKED';
	const isFail =
		FAIL_VERDICTS.has(verdictUpper) || verdictUpper.startsWith('PARTIAL');
	// Validate before any read or write: an unknown verdict must post nothing.
	if (!isPass && !isBlocked && !isFail) {
		// the verdict is not quoted: it may be report text given by mistake
		result.error =
			'unrecognized verdict (expected PASS, FAIL, PARTIAL PASS, or BLOCKED)';
		return null;
	}
	if (isPass) return 'pass';
	return isBlocked ? 'blocked' : 'fail';
}

/** Why nothing may be posted or written for this ticket, or null. */
function reportRefusal(hubRoot, project, meta, body) {
	return (
		trackerRefusal(hubRoot, project) ??
		foreignRefusal(hubRoot, project, meta, body)
	);
}

/** The ticket the report is about, or null with the failure in `result`. */
function readReportTicket(result, id, { projectsRoot, fsMod, hubRoot }) {
	const resolved = resolveTask(id, { projectsRoot, fsMod });
	const taskPath = resolved.path;
	if (!taskPath) {
		const failure = unresolvedResult(id, resolved);
		result.error = failure.error;
		if (failure.matches) result.matches = failure.matches;
		return null;
	}
	result.project = resolved.project;
	result.path = taskPath;

	const raw = fsMod.readFileSync(taskPath, 'utf-8');
	const { meta, body } = parseFrontmatter(raw);
	// A refused tracker setting, or a reference for the other tracker, fails
	// here, before any post or local write.
	const refused = reportRefusal(hubRoot, resolved.project, meta, body);
	if (refused) {
		result.error = refused;
		return null;
	}
	return { taskPath, meta, body };
}

/** One handed-over file as text, or null with the failure in `result`. */
function readReportFile(result, file, kind, fsMod) {
	if (!fsMod.existsSync(file)) {
		result.error = `${kind} file not found: ${file}`;
		return null;
	}
	const read = readHandedText(file, `${kind} file`, fsMod);
	if (read.error) {
		result.error = read.error;
		return null;
	}
	return read.text;
}

/** The checked evidence block of `text`, or null with the failure in `result`. */
function parseEvidence(result, text, evidencePath) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		// the parser's own message quotes the file
		result.error = `evidence file is not valid JSON: ${evidencePath}`;
		return null;
	}
	const evidenceError = validateEvidence(parsed);
	if (evidenceError) {
		result.error = evidenceError;
		return null;
	}
	return parsed;
}

/**
 * The text of the gaps and findings files and the checked evidence block, each
 * only when its path is given. Null with the failure in `result`.
 */
function readReportFiles(
	result,
	{ gapsPath, findingsPath, evidencePath },
	fsMod,
) {
	let gapsContent = null;
	if (gapsPath) {
		gapsContent = readReportFile(result, gapsPath, 'gaps', fsMod);
		if (gapsContent === null) return null;
	}

	let findingsContent = null;
	if (findingsPath) {
		findingsContent = readReportFile(result, findingsPath, 'findings', fsMod);
		if (findingsContent === null) return null;
	}

	let evidence;
	if (evidencePath) {
		const text = readReportFile(result, evidencePath, 'evidence', fsMod);
		if (text === null) return null;
		evidence = parseEvidence(result, text, evidencePath);
		if (evidence === null) return null;
	}

	return { gapsContent, findingsContent, evidence };
}

/**
 * Before the report is posted or written: the labels this verdict needs.
 * Returns false, with the message in `result`, when one is missing.
 */
function checkVerdictLabels(
	result,
	{ kind, meta, githubRef, execFn, tracker },
) {
	if (!githubRef || kind === 'blocked') return true;
	const needed =
		kind === 'pass'
			? ['state:qa-passed']
			: [
					'state:changes-requested',
					`qa-fail-${(parseInt(meta['fail-count'] ?? '0', 10) || 0) + 1}`,
				];
	const missing = checkLabelsExist(githubRef, needed, execFn, tracker);
	if (missing) {
		result.error = missing;
		return false;
	}
	return true;
}

/**
 * The pull request the report also goes to, looked up before anything is
 * posted. Null, with the failure in `result`, when an Azure Repos lookup did
 * not work: stopping here means a rerun posts each report once.
 */
function lookUpPr(result, githubRef, ops) {
	if (!githubRef) return {};
	const found = discoverPrRef(githubRef, ops);
	if (found.failed && githubRef.organization) {
		result.error = `the pull request lookup failed, so nothing was posted or changed: ${found.failed}. Fix that and run qa-report again`;
		result.steps.push({ step: 'pr-lookup', ok: false, error: found.failed });
		return null;
	}
	return found;
}

/** What the `post-pr` step says when the report went to the issue only. */
function issueOnlyNote(githubRef, found) {
	let why = 'no open PR found for current branch';
	if (found.failed) why = `the pull request lookup failed (${found.failed})`;
	else if (githubRef.organization && found.skipped)
		why = `pull request not looked up: ${found.skipped}`;
	return `${why} — issue-only posting`;
}

/**
 * Post the report to the issue and, if one is found, the branch's PR. Returns
 * false, with the failure in `result`, when a post did not land.
 */
function postReport(result, githubRef, found, reportBody, ops) {
	if (!githubRef) {
		result.steps.push({
			step: 'post',
			ok: true,
			note: 'no tracker configured — skipped',
		});
		return true;
	}

	const issueResult = postAndVerify(
		'issue',
		githubRef,
		reportBody,
		ops,
		result.steps,
		result.evidence,
	);
	if (!issueResult.ok) {
		result.error = issueResult.error;
		return false;
	}

	const prRef = found.pr;
	if (prRef) {
		const prResult = postAndVerify(
			'pr',
			prRef,
			reportBody,
			ops,
			result.steps,
			result.evidence,
		);
		if (!prResult.ok) {
			result.error = prResult.error;
			return false;
		}
		result.pr = prRef;
	} else {
		result.steps.push({
			step: 'post-pr',
			ok: true,
			note: issueOnlyNote(githubRef, found),
		});
	}
	return true;
}

/** Append a section to the task file as one recorded step. */
function appendStep(result, taskPath, step, section, content) {
	try {
		appendTaskSection(taskPath, section, content);
		result.steps.push({ step, ok: true });
		return true;
	} catch (err) {
		result.steps.push({ step, ok: false, error: err.message });
		result.error = `${step} failed: ${err.message}`;
		return false;
	}
}

/** Move the ticket as one recorded step. */
function transitionStep(result, id, newState, opts) {
	const transitionResult = transitionTask(id, newState, opts);
	result.steps.push({
		step: 'transition',
		ok: transitionResult.ok,
		detail: transitionResult,
	});
	if (!transitionResult.ok) {
		result.error = `transition failed: ${transitionResult.error}`;
		return false;
	}
	result.path = transitionResult.path;
	return true;
}

/**
 * Swap the issue's `qa-fail-N` label for the new count. Returns false, with the
 * failure in `result`, when the new label could not be added.
 */
function syncFailLabel(
	result,
	githubRef,
	{ currentFailCount, newFailCount, hubRoot, ops },
) {
	const failLabel = `qa-fail-${newFailCount}`;
	if (currentFailCount >= 1) {
		try {
			projectTracker(hubRoot, result.project).removeTag(
				githubRef,
				`qa-fail-${currentFailCount}`,
				ops,
			);
		} catch {
			// best-effort: prior fail label may not exist
		}
	}
	try {
		projectTracker(hubRoot, result.project).addTag(githubRef, failLabel, ops);
		result.steps.push({
			step: 'qa-fail-label',
			ok: true,
			label: failLabel,
		});
	} catch (err) {
		result.steps.push({
			step: 'qa-fail-label',
			ok: false,
			error: err.message,
		});
		result.error = `qa-fail label sync failed: ${err.message}`;
		return false;
	}
	return true;
}

/**
 * FAIL or PARTIAL: record the gaps, move the ticket back with its new fail
 * count, and label the issue with that count.
 */
function recordFailure(
	result,
	id,
	{ taskPath, meta, gapsContent, githubRef, tracker, ops, transitionOpts },
) {
	if (
		gapsContent &&
		!appendStep(
			result,
			taskPath,
			'append-gap-closure',
			'Gap Closure',
			gapsContent,
		)
	) {
		return false;
	}

	const currentFailCount = parseInt(meta['fail-count'] ?? '0', 10) || 0;
	const newFailCount = currentFailCount + 1;
	const frontmatterUpdates = { 'fail-count': newFailCount };
	if (newFailCount >= 3) frontmatterUpdates.parked = true;

	const moved = transitionStep(result, id, 'state:changes-requested', {
		...transitionOpts,
		frontmatterUpdates,
	});
	if (!moved) return false;

	// A tracker without labels (Azure DevOps) keeps the fail count in the
	// task file and the QA report comment instead.
	if (githubRef && tracker?.SUPPORTS_LABELS !== false) {
		return syncFailLabel(result, githubRef, {
			currentFailCount,
			newFailCount,
			hubRoot: transitionOpts.hubRoot,
			ops,
		});
	}
	return true;
}

/**
 * `task qa-report <id> <verdict> [--gaps <path>] [--findings <path>] [--evidence <path>]`
 * (AC 1-4). Composes the report, posts it to the linked issue and
 * (if discoverable) PR, post-verifies each post landed, appends the local
 * `## QA Report` section (plus `## Gap Closure` on FAIL/PARTIAL when
 * `--gaps` is supplied), and performs the matching state transition.
 *
 * Any post-verify failure aborts before any state transition happens — the
 * local task file's frontmatter/filename are left untouched so a caller can
 * retry without a partial, silently-inconsistent state (mirrors
 * `transitionTask`'s "no silent success" contract).
 */
export function qaReport(
	id,
	verdict,
	{
		gapsPath,
		findingsPath,
		evidencePath,
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		execFn = execFileSync,
		fsMod = fs,
		hubRoot,
		trackerOpts,
	} = {},
) {
	const result = { ok: false, steps: [], evidence: [] };
	const ops = trackerOps({ execFn, hubRoot, trackerOpts });

	// Validate.
	const kind = checkVerdict(result, verdict);
	if (!kind) return result;
	const ticket = readReportTicket(result, id, {
		projectsRoot,
		fsMod,
		hubRoot,
	});
	if (!ticket) return result;
	const { taskPath, meta, body } = ticket;
	const { project } = result;
	const files = readReportFiles(
		result,
		{ gapsPath, findingsPath, evidencePath },
		fsMod,
	);
	if (!files) return result;
	const { gapsContent, findingsContent, evidence } = files;

	// A verdict the ticket cannot move on posts and writes nothing.
	const refusal =
		kind !== 'blocked' &&
		refuseMove({
			from: meta.status,
			to: kind === 'pass' ? 'state:qa-passed' : 'state:changes-requested',
			verifier: meta.verifier,
		});
	if (refusal) {
		result.error = `${refusal} Nothing was posted or changed.`;
		return result;
	}

	const reportBody = composeQaReport(id, verdict, {
		findingsContent,
		gapsContent,
		evidence,
	});
	// The report as composed, verdict and evidence included: nothing is posted
	// or written when it holds a secret or an escaped NUL.
	const reportError = refuseText(reportBody, 'QA report');
	if (reportError) {
		result.error = reportError;
		return result;
	}

	const tracker = trackerFor(hubRoot, project);
	const githubRef = resolveTrackerRef(meta, body, tracker);
	const labelsOk = checkVerdictLabels(result, {
		kind,
		meta,
		githubRef,
		execFn,
		tracker,
	});
	if (!labelsOk) return result;

	// Look the pull request up, post, then write.
	const postOps = { ...ops, trackerProject: project };
	const found = lookUpPr(result, githubRef, postOps);
	if (!found) return result;
	if (!postReport(result, githubRef, found, reportBody, postOps)) {
		return result;
	}
	if (
		!appendStep(result, taskPath, 'append-qa-report', 'QA Report', reportBody)
	) {
		return result;
	}

	// Move the ticket by the verdict.
	const transitionOpts = { projectsRoot, execFn, hubRoot, trackerOpts };
	if (kind === 'pass') {
		if (!transitionStep(result, id, 'state:qa-passed', transitionOpts)) {
			return result;
		}
	} else if (kind === 'fail') {
		const recorded = recordFailure(result, id, {
			taskPath,
			meta,
			gapsContent,
			githubRef,
			tracker,
			ops,
			transitionOpts,
		});
		if (!recorded) return result;
	} else {
		// BLOCKED: report posted and recorded; state, labels and fail-count stay.
		result.steps.push({
			step: 'blocked',
			ok: true,
			note: 'ticket is blocked, not failed — state, labels and fail-count unchanged',
		});
	}

	result.ok = true;
	result.verdict = verdict;
	return result;
}
