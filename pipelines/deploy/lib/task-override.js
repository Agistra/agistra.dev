/**
 * task-override.js — `task transition ... --override "<reason>" --by <role>`:
 * who may ask, when it is refused, and the record it leaves on the ticket and
 * the tracker. `--by` is a statement, not a proof.
 */

import path from 'node:path';

import { appendTaskSection, taskNumberOf } from './tasks.js';
import { cleanLine } from './tracker-contract.js';
import { scanForSecrets, formatSecretScanError } from './secret-scan.js';
import { listRuns, runsDirFor } from './status-runs.js';
import { isHubRoot, tryHubType } from './hub-type.js';
import { readJsonSafe } from '../wizard.js';
import { postAndVerify } from './task-comment.js';
import { OVERRIDE_FORM } from './task-moves.js';

const OVERRIDE_ROLES = ['architect', 'team-lead'];
const BLOCKING_AGENTS = ['builder', 'tester'];

/**
 * The hub whose run records apply. With `--projects-root` there is no hub
 * option, so the tasks folder's parents and the current directory are tried.
 */
function findHub(hubRoot, projectsRoot) {
	const root = path.resolve(projectsRoot);
	return [hubRoot, path.dirname(root), path.dirname(path.dirname(root)), '.']
		.filter(Boolean)
		.find((dir) => isHubRoot(dir));
}

function openRunOn(ticket, { hubRoot, projectsRoot }) {
	const hub = findHub(hubRoot, projectsRoot);
	if (!hub) return null;
	const config = readJsonSafe(path.join(hub, 'workspace.config.json'));
	const { hubType } = tryHubType(hub, config);
	return listRuns(runsDirFor(hub, hubType)).runs.find(
		(r) =>
			!r.ended_at && r.ticket === ticket && BLOCKING_AGENTS.includes(r.agent),
	);
}

/**
 * Check an override request. Returns `{ reason, by }`, null when none was
 * asked for, or `{ error }`.
 */
export function readOverride(
	{ override, by },
	{ project, taskPath, hubRoot, projectsRoot },
) {
	if (override === undefined && by === undefined) return null;
	const refuse = (why) => ({ error: `${why}. Nothing was changed.` });
	const reason = cleanLine(override);
	const role = String(by ?? '')
		.trim()
		.toLowerCase();
	if (!reason || !OVERRIDE_ROLES.includes(role)) {
		return refuse(`an override needs both: ${OVERRIDE_FORM}`);
	}
	const secret = scanForSecrets(reason);
	if (secret) return refuse(formatSecretScanError(secret));
	const run = openRunOn(`${project}#task_${taskNumberOf(taskPath)}`, {
		hubRoot,
		projectsRoot,
	});
	if (run) {
		return refuse(
			`no override while a ${run.agent} run is open on this ticket: end it first (npm run task -- run end ${run.id} --outcome stopped)`,
		);
	}
	return { reason, by: role };
}

/** Add the override's line to the ticket. */
export function writeOverrideLine(result, override, { from, to }, now) {
	const line = `- ${now.toISOString()} | ${from || '(no status)'} -> ${to} | by ${override.by} | ${override.reason}`;
	try {
		appendTaskSection(result.path, 'Overrides', line);
		result.steps.push({ step: 'override-record', ok: true });
		return line;
	} catch (err) {
		result.steps.push({
			step: 'override-record',
			ok: false,
			error: err.message,
		});
		result.ok = false;
		result.error = `the ticket moved, but the override line was not written: ${err.message}`;
		return null;
	}
}

/** Post the override's line on the tracker item, and read it back. */
export function postOverrideComment(result, ref, line, ops) {
	const posted = postAndVerify(
		'issue',
		ref,
		`Ticket move override: ${line.slice(2)}`,
		ops,
		result.steps,
	);
	if (posted.ok) return;
	result.ok = false;
	result.error = `the ticket moved, but the override comment did not land (post it with task comment): ${posted.error}`;
}
