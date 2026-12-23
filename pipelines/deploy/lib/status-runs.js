/**
 * status-runs.js — agent run records.
 *
 * One small JSON file per agent run, so the hub can say what is running, for
 * how long, and whether it has gone quiet. `npm run task -- run start|touch|end`
 * writes them; `npm run status` reads them.
 *
 * Where the records live (local hub state, never committed):
 *   - vault-backed hubs: `<hub>/vault/Workspace/Runs/<run-id>.json`, inside the
 *     vault's Workspace area, which the hub's .gitignore already excludes.
 *   - every other hub:   `<hub>/.agent-runs/<run-id>.json`, ignored by the
 *     hub's .gitignore.
 *
 * A record: id, agent, instance, ticket (`<project>#task_N`, or null for work
 * with no ticket), project, worktree, activity, object, started_at, updated_at,
 * ended_at, outcome, note; a run of a plain chat session also has kind
 * "session" and its session_id. Times are ISO 8601 UTC strings.
 *
 * A ticket must be project-qualified. A bare id is refused, the same rule the
 * other id-taking `task` commands apply to an ambiguous bare id.
 *
 * Live state (written by the hub's Claude Code hooks, where it has them) adds live_state, live_message, live_at,
 * session_id and live_agent_id to an open record; a record without them is
 * valid and has no live state.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { findTaskInProject, taskNumberOf } from './tasks.js';
import {
	projectTaskDir,
	resolveVaultLayout,
	workspacePaths,
} from './vault-layout.js';
import { scanForSecrets, formatSecretScanError } from './secret-scan.js';
import { toStoredPath, workspacesRootOrNull } from './work-cli.js';
import { sanitize } from './terminal-text.js';

/** Folder, relative to the hub root, that holds records on a hub with no vault. */
export const LOCAL_RUNS_DIR = '.agent-runs';

export const RUN_OUTCOMES = ['done', 'failed', 'stopped'];

/**
 * What each role can say it is doing (`others` holds the verbs of any further
 * agent profile in the hub): the one list that validates and groups
 * activities. A verb outside it is accepted and stored as free text.
 */
export const RUN_ACTIVITIES = Object.freeze({
	architect: Object.freeze([
		'scoping',
		'designing',
		'writing-adr',
		'writing-ticket',
		'reviewing',
		'releasing',
		'evaluating',
	]),
	builder: Object.freeze(['implementing', 'fixing', 'investigating']),
	tester: Object.freeze(['testing', 'retesting']),
	router: Object.freeze(['relaying']),
	// Verbs of the hub's other agent profiles (those with no row above).
	others: Object.freeze(['drafting', 'triaging', 'preparing']),
});

const KNOWN_ACTIVITIES = new Set(Object.values(RUN_ACTIVITIES).flat());

/** Activities whose object is a ticket, so it must be a project-qualified one. */
export const TICKET_ACTIVITIES = Object.freeze([
	'scoping',
	'implementing',
	'fixing',
]);

const MAX_ACTIVITY_LENGTH = 60;
const MAX_OBJECT_LENGTH = 120;

/** True when the verb is on the fixed list. */
export function isKnownActivity(verb) {
	return KNOWN_ACTIVITIES.has(verb);
}

/**
 * How a view words a run's activity: "implementing <project>#task_N" for a listed
 * verb, "Working on <text>" for free text, null when the run has none.
 */
export function describeActivity(run) {
	const verb = typeof run?.activity === 'string' ? run.activity : '';
	if (!verb) return null;
	const object = typeof run?.object === 'string' ? run.object : '';
	if (isKnownActivity(verb)) return object ? `${verb} ${object}` : verb;
	return `Working on ${object ? `${verb} ${object}` : verb}`;
}

const RUN_ID_PATTERN = /^run-[A-Za-z0-9][A-Za-z0-9-]*$/;
/**
 * A chat-session run with no hook event for this long is closed (by the next
 * hook event of any session) and, until then, hidden from `npm run status`:
 * its window was killed, or the machine slept, and no SessionEnd came.
 */
export const SESSION_SILENT_HOURS = 12;

/** When a run last showed life, in ms: its last hook event, else its last update. */
export function lastSignOfLife(run) {
	const t = Date.parse(run.live_at ?? run.updated_at ?? run.started_at ?? '');
	return Number.isNaN(t) ? 0 : t;
}

/** A Claude Code session id as `run start --session` and the hook accept it. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const AGENT_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * Folder that holds a hub's run records.
 *
 * @param {string} hubRoot
 * @param {string|undefined} hubType
 * @returns {string} absolute path (the folder may not exist yet)
 */
export function runsDirFor(hubRoot, hubType) {
	const layout = resolveVaultLayout(hubType);
	const inVault = workspacePaths(hubRoot, layout).runs;
	return inVault ?? path.join(hubRoot, LOCAL_RUNS_DIR);
}

function compactStamp(date) {
	return date
		.toISOString()
		.replace(/\.\d+Z$/, 'Z')
		.replace(/[-:]/g, '');
}

/** `run-<UTC stamp>-<agent>-<4 hex>`; only letters, digits and "-". */
export function newRunId(agent, now, random = () => crypto.randomBytes(2)) {
	return `run-${compactStamp(now)}-${agent}-${random().toString('hex')}`;
}

function recordPath(runsDir, id) {
	return path.join(runsDir, `${id}.json`);
}

function writeRecord(runsDir, record, fsMod) {
	fsMod.mkdirSync(runsDir, { recursive: true });
	const target = recordPath(runsDir, record.id);
	const temp = `${target}.${process.pid}.tmp`;
	fsMod.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
	fsMod.renameSync(temp, target);
}

/** Write a run record into a runs folder (also used when hook events update a run). */
export function writeRunRecord(runsDir, record, fsMod = fs) {
	writeRecord(runsDir, record, fsMod);
}

// Every read-modify-write of one run record (run activity, touch and end, and
// the live-state hook) holds `<run-id>.lock`, so a stale copy is never written
// over a newer one. A lock older than RUN_LOCK_STALE_MS is left over from a
// writer that died and is taken over.
const RUN_LOCK_ATTEMPTS = 100;
const RUN_LOCK_STALE_MS = 30 * 1000;

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn(record)` holding the run's lock, with the record as it is on disk
 * now (null when the file is gone or unreadable). Returns what `fn` returns,
 * or `{ ok: false, busy: true, error }` when the lock stays held.
 */
export function withRunLock(runsDir, id, fn, fsMod = fs) {
	fsMod.mkdirSync(runsDir, { recursive: true });
	const lockPath = path.join(runsDir, `${id}.lock`);
	let fd = null;
	for (let attempt = 0; attempt < RUN_LOCK_ATTEMPTS && fd === null; attempt++) {
		try {
			fd = fsMod.openSync(lockPath, 'wx');
		} catch (err) {
			if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
			try {
				const age = Date.now() - fsMod.statSync(lockPath).mtimeMs;
				if (age > RUN_LOCK_STALE_MS) fsMod.unlinkSync(lockPath);
			} catch {
				// released between the attempt and the check
			}
			sleepSync(5 + Math.floor(Math.random() * 20));
		}
	}
	if (fd === null) {
		return {
			...failure(`run ${id} is being updated by another process; try again`),
			busy: true,
		};
	}
	try {
		const file = recordPath(runsDir, id);
		return fn(fsMod.existsSync(file) ? readRecord(file, fsMod) : null);
	} finally {
		try {
			fsMod.closeSync(fd);
		} catch {
			// nothing to do
		}
		try {
			fsMod.unlinkSync(lockPath);
		} catch {
			// already gone
		}
	}
}

/** True when the text matches a secret pattern. */
export function scanForSecretsInText(text) {
	return Boolean(scanForSecrets(String(text)));
}

function readRecord(file, fsMod) {
	try {
		const record = JSON.parse(fsMod.readFileSync(file, 'utf-8'));
		if (
			record &&
			typeof record === 'object' &&
			typeof record.id === 'string' &&
			typeof record.started_at === 'string'
		) {
			return record;
		}
	} catch {
		// unreadable or not JSON: reported by listRuns, never thrown
	}
	return null;
}

/**
 * Every run record in a folder, oldest start first. Files that cannot be read
 * come back in `problems`.
 *
 * @returns {{ runs: object[], problems: string[] }}
 */
export function listRuns(runsDir, { fsMod = fs } = {}) {
	let names;
	try {
		names = fsMod.readdirSync(runsDir).filter((n) => n.endsWith('.json'));
	} catch {
		return { runs: [], problems: [] };
	}
	const runs = [];
	const problems = [];
	for (const name of names.sort()) {
		const record = readRecord(path.join(runsDir, name), fsMod);
		if (record) runs.push(record);
		else problems.push(name);
	}
	runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
	return { runs, problems };
}

function failure(error) {
	return { ok: false, error };
}

const sameName = (name) => name;

/**
 * Resolve a project-qualified ticket to its canonical reference. The project
 * part goes through `canonicalProject` first (a renamed project's old name
 * gives its current one, as `task read` does). Refuses a bare id, an unknown
 * project and an unknown ticket.
 */
function resolveQualifiedTicket(
	ticket,
	projectsRoot,
	fsMod,
	canonicalProject = sameName,
) {
	const text = typeof ticket === 'string' ? ticket.trim() : '';
	const hash = text.indexOf('#');
	if (hash <= 0 || hash === text.length - 1) {
		return failure(
			`a run needs a project-qualified ticket as <project>#task_N; got ${JSON.stringify(text)}. A bare id is refused. Nothing was written.`,
		);
	}
	const project = canonicalProject(text.slice(0, hash));
	const query = text.slice(hash + 1);
	if (/[\\/]/.test(project)) {
		return failure(`invalid project name ${JSON.stringify(project)}`);
	}
	const projectDir = projectTaskDir(projectsRoot, project);
	if (!fsMod.existsSync(projectDir)) {
		return failure(`unknown project: ${project}`);
	}
	const found = findTaskInProject(projectDir, query);
	if (!found) return failure(`task not found: ${project}#${query}`);
	const num = taskNumberOf(found);
	return { ok: true, project, ticket: `${project}#task_${num}` };
}

function checkText(label, value) {
	if (value === undefined || value === null) return null;
	const hit = scanForSecrets(String(value));
	return hit ? `${label}: ${formatSecretScanError(hit)}` : null;
}

/**
 * The worktree as stored: relative to the workspaces root (with `/`) when it is
 * inside the root, so a moved parent folder does not break it; as given
 * otherwise (a scratch clone elsewhere).
 */
function storedWorktree(hubRoot, worktree) {
	if (worktree === undefined || worktree === null) return null;
	const root = workspacesRootOrNull(hubRoot);
	if (!root) return worktree;
	const absolute = path.resolve(worktree);
	const stored = toStoredPath(root, absolute);
	return stored === absolute ? worktree : stored;
}

/**
 * Start a run record.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {string|undefined} opts.hubType
 * @param {string} opts.projectsRoot  tasks root (the folder whose children are projects)
 * @param {string} opts.ticket        `<project>#task_N`
 * @param {string} opts.agent
 * @param {number|string} [opts.instance]
 * @param {string} [opts.worktree]
 * @param {() => Date} [opts.now]
 */
export function startRun({
	hubRoot,
	hubType,
	projectsRoot,
	ticket,
	agent,
	instance,
	worktree,
	activity,
	object,
	session,
	canonicalProject,
	now = () => new Date(),
	fsMod = fs,
}) {
	if (typeof agent !== 'string' || !AGENT_PATTERN.test(agent)) {
		return failure(
			'run start needs --agent <id> (lowercase letters, digits and "-", starting with a letter)',
		);
	}
	let instanceNumber = null;
	if (instance !== undefined) {
		if (!/^\d+$/.test(String(instance)) || Number(instance) < 1) {
			return failure(
				`--instance must be a whole number, 1 or more; got ${JSON.stringify(instance)}`,
			);
		}
		instanceNumber = Number(instance);
	}
	const described = describeWork({
		activity,
		object,
		ticket,
		projectsRoot,
		fsMod,
		needTicketOrActivity: true,
		canonicalProject,
	});
	if (!described.ok) return described;
	const secret = checkText('worktree', worktree);
	if (secret) return failure(secret);
	let sessionId = null;
	if (session !== undefined) {
		if (typeof session !== 'string' || !SESSION_ID_PATTERN.test(session)) {
			return failure(
				'--session must be the Claude Code session id (letters, digits, ".", "_" and "-")',
			);
		}
		const dup = listRuns(runsDirFor(hubRoot, hubType), { fsMod }).runs.find(
			(r) => !r.ended_at && r.session_id === session,
		);
		if (dup) {
			return failure(
				`session ${session} already has an open run: ${dup.id}. Nothing was written.`,
			);
		}
		sessionId = session;
	}

	const at = now();
	const record = {
		id: newRunId(agent, at),
		agent,
		instance: instanceNumber,
		ticket: described.ticket,
		project: described.project,
		worktree: storedWorktree(hubRoot, worktree),
		...(described.activity && {
			activity: described.activity,
			object: described.object,
		}),
		...(sessionId && { kind: 'session', session_id: sessionId }),
		started_at: at.toISOString(),
		updated_at: at.toISOString(),
		ended_at: null,
		outcome: null,
		note: null,
	};
	const dir = runsDirFor(hubRoot, hubType);
	writeRecord(dir, record, fsMod);
	return { ok: true, run: record, path: recordPath(dir, record.id) };
}

function cleanText(value) {
	return Array.from(String(value), (ch) => {
		const code = ch.charCodeAt(0);
		return code < 32 || code === 127 ? ' ' : ch;
	})
		.join('')
		.trim();
}

/**
 * Work out a run's ticket, activity and object from what the caller gave.
 * The ticket is optional when an activity is given; it is required when the
 * activity's object is a ticket (the object itself may be that ticket).
 *
 * @returns {{ ok: true, ticket: string|null, project: string|null, activity: string|null, object: string|null } | { ok: false, error: string }}
 */
function describeWork({
	activity,
	object,
	ticket,
	projectsRoot,
	fsMod,
	needTicketOrActivity,
	canonicalProject,
}) {
	const verb = activity === undefined ? '' : cleanText(activity).toLowerCase();
	const objectText = object === undefined ? '' : cleanText(object);
	const ticketText = typeof ticket === 'string' ? ticket.trim() : '';
	if (activity !== undefined && verb === '') {
		return failure('--activity needs a verb, for example implementing');
	}
	if (verb.length > MAX_ACTIVITY_LENGTH) {
		return failure(
			`--activity is longer than ${MAX_ACTIVITY_LENGTH} characters`,
		);
	}
	if (objectText.length > MAX_OBJECT_LENGTH) {
		return failure(`--object is longer than ${MAX_OBJECT_LENGTH} characters`);
	}
	for (const [label, value] of [
		['activity', verb],
		['object', objectText],
	]) {
		const hit = checkText(label, value);
		if (hit) return failure(hit);
	}
	const ticketVerb = TICKET_ACTIVITIES.includes(verb);
	if (!verb && !ticketText) {
		return needTicketOrActivity
			? failure(
					`a run needs a project-qualified ticket as <project>#task_N, or --activity <verb>; got ${JSON.stringify(ticketText)}. Nothing was written.`,
				)
			: failure('an activity needs a verb');
	}
	// The ticket: given as the ticket argument, or (for a ticket activity) as the object.
	const ticketArg = ticketText || (ticketVerb ? objectText : '');
	if (!ticketArg) {
		if (ticketVerb) {
			return failure(
				`${verb} works on a ticket: give it as <project>#task_N (the ticket argument or --object). Nothing was written.`,
			);
		}
		return {
			ok: true,
			ticket: null,
			project: null,
			activity: verb || null,
			object: objectText || null,
		};
	}
	const resolved = resolveQualifiedTicket(
		ticketArg,
		projectsRoot,
		fsMod,
		canonicalProject,
	);
	if (!resolved.ok) {
		return ticketVerb && !ticketText
			? failure(
					`${verb} works on a ticket: the object must be a project-qualified ticket as <project>#task_N. ${resolved.error}`,
				)
			: resolved;
	}
	return {
		ok: true,
		ticket: resolved.ticket,
		project: resolved.project,
		activity: verb || null,
		// A ticket given as the object is stored as the resolved ticket.
		object:
			objectText && ticketText ? objectText : verb ? resolved.ticket : null,
	};
}

/**
 * `run activity <run-id> <verb> [object]`: change what an open run is doing.
 * A ticket activity needs a project-qualified ticket as its object (or the
 * run already has one).
 */
export function setRunActivity({
	hubRoot,
	hubType,
	projectsRoot,
	id,
	activity,
	object,
	canonicalProject,
	now = () => new Date(),
	fsMod = fs,
}) {
	const dir = runsDirFor(hubRoot, hubType);
	const loaded = loadOpenRun(dir, id, fsMod, 'given an activity');
	if (!loaded.ok) return loaded;
	if (activity === undefined) {
		return failure(
			'run activity needs a verb: run activity <run-id> <verb> [object]',
		);
	}
	const verb = cleanText(activity).toLowerCase();
	const ticketVerb = TICKET_ACTIVITIES.includes(verb);
	const described = describeWork({
		activity,
		object,
		// A ticket activity with no object keeps the run's own ticket.
		ticket:
			ticketVerb && (object === undefined || object === '')
				? (loaded.record.ticket ?? undefined)
				: undefined,
		projectsRoot,
		fsMod,
		needTicketOrActivity: false,
		canonicalProject,
	});
	if (!described.ok) return described;
	const at = now().toISOString();
	return updateOpenRun(dir, id, fsMod, 'given an activity', (current) => ({
		...current,
		activity: described.activity,
		object: described.object,
		...(described.ticket && {
			ticket: described.ticket,
			project: described.project,
		}),
		updated_at: at,
	}));
}

function loadOpenRun(runsDir, id, fsMod, verb) {
	if (typeof id !== 'string' || !RUN_ID_PATTERN.test(id)) {
		return failure(`unknown run id: ${JSON.stringify(id ?? '')}`);
	}
	const file = recordPath(runsDir, id);
	if (!fsMod.existsSync(file)) return failure(`unknown run id: ${id}`);
	const record = readRecord(file, fsMod);
	if (!record) return failure(`run record is unreadable: ${id}`);
	return openOrFailure(record, id, verb);
}

function openOrFailure(record, id, verb) {
	if (!record) return failure(`run record is unreadable: ${id}`);
	if (record.ended_at) {
		return failure(
			`run ${id} already ended (${record.outcome}) at ${record.ended_at}; it cannot be ${verb}`,
		);
	}
	return { ok: true, record };
}

/**
 * Check the run, then change it under its lock: `change(record)` gets the
 * record as it is on disk inside the lock and returns the record to write.
 */
function updateOpenRun(runsDir, id, fsMod, verb, change) {
	const loaded = loadOpenRun(runsDir, id, fsMod, verb);
	if (!loaded.ok) return loaded;
	return withRunLock(
		runsDir,
		id,
		(current) => {
			const fresh = openOrFailure(current, id, verb);
			if (!fresh.ok) return fresh;
			const record = change(fresh.record);
			writeRecord(runsDir, record, fsMod);
			return { ok: true, run: record };
		},
		fsMod,
	);
}

/** `run touch <run-id>`: set `updated_at` to now. */
export function touchRun({
	hubRoot,
	hubType,
	id,
	now = () => new Date(),
	fsMod = fs,
}) {
	const dir = runsDirFor(hubRoot, hubType);
	return updateOpenRun(dir, id, fsMod, 'touched', (current) => ({
		...current,
		updated_at: now().toISOString(),
	}));
}

/** `run end <run-id> --outcome done|failed|stopped [--note "..."]`. */
export function endRun({
	hubRoot,
	hubType,
	id,
	outcome,
	note,
	now = () => new Date(),
	fsMod = fs,
}) {
	if (!RUN_OUTCOMES.includes(outcome)) {
		return failure(
			`--outcome must be one of ${RUN_OUTCOMES.join(', ')}; got ${JSON.stringify(outcome ?? '')}`,
		);
	}
	const secret = checkText('note', note);
	if (secret) return failure(secret);
	const dir = runsDirFor(hubRoot, hubType);
	const at = now().toISOString();
	return updateOpenRun(dir, id, fsMod, 'ended again', (current) => ({
		...current,
		updated_at: at,
		ended_at: at,
		outcome,
		note: note ?? null,
	}));
}

/** Value of `--flag value` in args, plus the args with the pair removed. */
function takeFlag(args, flag) {
	const idx = args.indexOf(flag);
	if (idx === -1) return { value: undefined, rest: args };
	return {
		value: args[idx + 1],
		rest: [...args.slice(0, idx), ...args.slice(idx + 2)],
	};
}

/**
 * Run the `run` subcommand of `npm run task`.
 *
 * @param {string[]} args  everything after `run`
 * @param {object} ctx     { hubRoot, hubType, projectsRoot, now, fsMod,
 *   canonicalProject } — canonicalProject turns a renamed project's old name
 *   into its current one (identity when absent), as `task read` does.
 */
export function runSubcommand(args, ctx) {
	const [verb, ...rest] = args;
	const usage =
		'Usage: task run <start [<project>#task_N] --agent <id> [--activity <verb> [--object <text>]] [--session <session-id>] [--instance N] [--worktree <path>] | activity <run-id> <verb> [object] | touch <run-id> | end <run-id> --outcome done|failed|stopped [--note "..."] | list>';
	if (!ctx.hubRoot) {
		return failure(
			'run records need a hub root: run from the hub folder or pass --hub-root <path>',
		);
	}
	const base = {
		hubRoot: ctx.hubRoot,
		hubType: ctx.hubType,
		now: ctx.now,
		fsMod: ctx.fsMod,
	};
	switch (verb) {
		case 'start': {
			const a = takeFlag(rest, '--agent');
			const i = takeFlag(a.rest, '--instance');
			const w = takeFlag(i.rest, '--worktree');
			const v = takeFlag(w.rest, '--activity');
			const o = takeFlag(v.rest, '--object');
			const sess = takeFlag(o.rest, '--session');
			return startRun({
				...base,
				projectsRoot: ctx.projectsRoot,
				ticket: sess.rest[0],
				session: sess.value,
				agent: a.value,
				instance: i.value,
				worktree: w.value,
				activity: v.value,
				object: o.value,
				canonicalProject: ctx.canonicalProject,
			});
		}
		case 'activity':
			return setRunActivity({
				...base,
				projectsRoot: ctx.projectsRoot,
				id: rest[0],
				activity: rest[1],
				object: rest.length > 2 ? rest.slice(2).join(' ') : undefined,
				canonicalProject: ctx.canonicalProject,
			});
		case 'touch':
			return touchRun({ ...base, id: rest[0] });
		case 'end': {
			const o = takeFlag(rest, '--outcome');
			const n = takeFlag(o.rest, '--note');
			return endRun({
				...base,
				id: n.rest[0],
				outcome: o.value,
				note: n.value,
			});
		}
		case 'list': {
			const { runs, problems } = listRuns(
				runsDirFor(ctx.hubRoot, ctx.hubType),
				{ fsMod: ctx.fsMod },
			);
			return { ok: true, runs, problems };
		}
		default:
			return failure(`unknown run command: ${verb ?? '(none)'}. ${usage}`);
	}
}

// ── Start requests ────────────────────────────────────────────────────────────
//
// The dashboard never starts an agent. When the team lead asks for one it writes
// a request: `<runs folder>/requests/<req-id>.json`. Architect reads the open
// requests (in `npm run status`), decides, and sets the state with
// `task request start|hold|done <id>`. A request is `waiting` (for Architect),
// `started` (with the run id when given), `held` (with a one-line reason) or
// `done` (closed, no longer listed). Only the CLI changes a state; the
// dashboard writes the request once and then only reads it.

export const REQUEST_STATES = Object.freeze([
	'waiting',
	'started',
	'held',
	'done',
]);
/** The agents a request can ask for. */
export const REQUEST_AGENTS = Object.freeze(['builder', 'tester']);
const REQUEST_ID_PATTERN = /^req-[A-Za-z0-9][A-Za-z0-9-]*$/;
const MAX_REASON_LENGTH = 120;

/** Folder that holds the start requests of a hub. */
export function requestsDirFor(hubRoot, hubType) {
	return path.join(runsDirFor(hubRoot, hubType), 'requests');
}

/** `req-<UTC stamp>-<4 hex>`. */
export function newRequestId(now, random = () => crypto.randomBytes(2)) {
	return `req-${compactStamp(now)}-${random().toString('hex')}`;
}

function readRequest(file, fsMod) {
	try {
		const r = JSON.parse(fsMod.readFileSync(file, 'utf-8'));
		if (
			r &&
			typeof r === 'object' &&
			typeof r.id === 'string' &&
			typeof r.ticket === 'string' &&
			REQUEST_STATES.includes(r.state)
		) {
			return r;
		}
	} catch {
		// unreadable: left out
	}
	return null;
}

/**
 * Every request of a hub, oldest first; `open` leaves out the done ones.
 * Records that cannot be read are skipped.
 */
export function listRequests(
	hubRoot,
	hubType,
	{ fsMod = fs, open = false } = {},
) {
	const dir = requestsDirFor(hubRoot, hubType);
	let names;
	try {
		names = fsMod.readdirSync(dir).filter((n) => n.endsWith('.json'));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names.sort()) {
		const r = readRequest(path.join(dir, name), fsMod);
		if (r && (!open || r.state !== 'done')) out.push(r);
	}
	return out.sort((a, b) =>
		String(a.created_at).localeCompare(String(b.created_at)),
	);
}

/**
 * Write a start request for a ticket. One open request per ticket and agent:
 * asking again returns the one that is there.
 */
export function addRequest({
	hubRoot,
	hubType,
	projectsRoot,
	ticket,
	agent,
	requestedBy = 'cli',
	canonicalProject,
	now = () => new Date(),
	fsMod = fs,
}) {
	if (!REQUEST_AGENTS.includes(agent)) {
		return failure(
			`a request asks for one of ${REQUEST_AGENTS.join(', ')}; got ${JSON.stringify(agent ?? '')}`,
		);
	}
	const resolved = resolveQualifiedTicket(
		ticket,
		projectsRoot,
		fsMod,
		canonicalProject,
	);
	if (!resolved.ok) return resolved;
	const same = listRequests(hubRoot, hubType, { fsMod, open: true }).find(
		(r) => r.ticket === resolved.ticket && r.agent === agent,
	);
	if (same) {
		return failure(
			`${agent} is already requested for ${resolved.ticket} (${same.id}, ${same.state}). Nothing was written.`,
		);
	}
	const at = now();
	const record = {
		id: newRequestId(at),
		ticket: resolved.ticket,
		project: resolved.project,
		agent,
		state: 'waiting',
		reason: null,
		run: null,
		requested_by: requestedBy,
		created_at: at.toISOString(),
		updated_at: at.toISOString(),
	};
	const dir = requestsDirFor(hubRoot, hubType);
	fsMod.mkdirSync(dir, { recursive: true });
	const target = path.join(dir, `${record.id}.json`);
	const temp = `${target}.${process.pid}.tmp`;
	fsMod.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
	fsMod.renameSync(temp, target);
	return { ok: true, request: record, path: target };
}

/**
 * Architect's side: set a request's state. `held` needs a reason; `started`
 * may name the run; `done` closes it.
 */
export function setRequestState({
	hubRoot,
	hubType,
	id,
	state,
	reason,
	run,
	now = () => new Date(),
	fsMod = fs,
}) {
	if (typeof id !== 'string' || !REQUEST_ID_PATTERN.test(id)) {
		return failure(`unknown request id: ${JSON.stringify(id ?? '')}`);
	}
	if (!['started', 'held', 'done'].includes(state)) {
		return failure('a request moves to started, held or done');
	}
	const file = path.join(requestsDirFor(hubRoot, hubType), `${id}.json`);
	const current = fsMod.existsSync(file) ? readRequest(file, fsMod) : null;
	if (!current) return failure(`unknown request id: ${id}`);
	if (current.state === 'done') {
		return failure(`request ${id} is already done; it cannot change`);
	}
	let why = null;
	if (reason !== undefined) {
		why = sanitize(reason);
		if (why.length > MAX_REASON_LENGTH) {
			return failure(`--reason is longer than ${MAX_REASON_LENGTH} characters`);
		}
		const hit = checkText('reason', why);
		if (hit) return failure(hit);
	}
	if (state === 'held' && !why) {
		return failure(
			'hold needs a reason: task request hold <id> --reason "waits for the release fix"',
		);
	}
	let runId = null;
	if (run !== undefined) {
		if (typeof run !== 'string' || !RUN_ID_PATTERN.test(run)) {
			return failure(`--run must be a run id; got ${JSON.stringify(run)}`);
		}
		runId = run;
	}
	if (state === 'started' && runId === null) {
		return failure(
			'start needs the run: task request start <id> --run <run-id>',
		);
	}
	const next = {
		...current,
		state,
		reason: state === 'held' ? why : null,
		run: state === 'started' ? (runId ?? current.run ?? null) : current.run,
		updated_at: now().toISOString(),
	};
	const temp = `${file}.${process.pid}.tmp`;
	fsMod.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
	fsMod.renameSync(temp, file);
	return { ok: true, request: next };
}

/**
 * The `request` subcommand of `npm run task`:
 * `add <ticket> --agent builder|tester`, `start <id> [--run <run-id>]`,
 * `hold <id> --reason "..."`, `done <id>`, `list`.
 */
export function requestSubcommand(args, ctx) {
	const [verb, ...rest] = args;
	const usage =
		'Usage: task request <add <project>#task_N --agent builder|tester | start <id> --run <run-id> | hold <id> --reason "..." | done <id> [--reason "..."] | list>';
	if (!ctx.hubRoot) {
		return failure(
			'start requests need a hub root: run from the hub folder or pass --hub-root <path>',
		);
	}
	const base = {
		hubRoot: ctx.hubRoot,
		hubType: ctx.hubType,
		now: ctx.now,
		fsMod: ctx.fsMod,
	};
	const r = takeFlag(rest, '--reason');
	switch (verb) {
		case 'add': {
			const a = takeFlag(r.rest, '--agent');
			return addRequest({
				...base,
				projectsRoot: ctx.projectsRoot,
				ticket: a.rest[0],
				agent: a.value,
				requestedBy: 'cli',
				canonicalProject: ctx.canonicalProject,
			});
		}
		case 'start': {
			const u = takeFlag(r.rest, '--run');
			return setRequestState({
				...base,
				id: u.rest[0],
				state: 'started',
				reason: r.value,
				run: u.value,
			});
		}
		case 'hold':
		case 'done':
			return setRequestState({
				...base,
				id: r.rest[0],
				state: verb === 'hold' ? 'held' : 'done',
				reason: r.value,
			});
		case 'list':
			return {
				ok: true,
				requests: listRequests(ctx.hubRoot, ctx.hubType, {
					fsMod: ctx.fsMod,
					open: !rest.includes('--all'),
				}),
			};
		default:
			return failure(`unknown request command: ${verb ?? '(none)'}. ${usage}`);
	}
}
