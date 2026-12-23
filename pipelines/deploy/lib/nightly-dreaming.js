/**
 * Nightly dreaming auto-trigger — Windows Scheduled Task registration.
 *
 * Registers an opt-in nightly Windows Scheduled Task that invokes headless Claude Code
 * with a directive prompt that triggers the `dreaming` skill's end-of-day memory
 * consolidation, reusing the exact invocation pattern already proven by the Telegram
 * relay daemon's Router auto-dispatch (see relay/adapters/claude-code.js's
 * dispatchRouter(), which spawns `claude -p "<prompt>" --model haiku`
 * with `cwd: hubRoot`).
 *
 * Windows-only for v1 — Mac/Linux (cron/launchd) deferred.
 *
 * **Prompt wording:** the original v1 prompt was a bare
 * `"Good night Team"`, which reliably fails in a cold, non-interactive session — reproduced
 * directly (not guessed): `cmd.exe /c claude -p "Good night Team" --model
 * haiku` returns a generic "Good night! Rest well." with zero tool
 * calls and zero file reads. The bare phrase only works interactively because the user has
 * usually already addressed an agent by name first, which pulls CLAUDE.md's Startup Rule
 * (and from there the `dreaming` skill's trigger-phrase catalogue) into active play. A cold
 * headless turn with no prior context has nothing to anchor "Good night Team" to an agent
 * identity, so the model treats it as generic small talk instead. The fix addresses the
 * prompt to Architect by name (the same entity `agents/skills/dreaming/SKILL.md`'s own
 * "Dispatch behaviour" section documents as owning the full-team consolidation cascade when
 * it receives the trigger directly) and adds an explicit non-interactive directive so the
 * model performs real file reads/writes instead of only replying in words. Proven via a
 * real, unmocked end-to-end run against a scratch hub copy (see PR description) — an actual
 * memory file was rewritten with genuine current-state content, not just an exit-0 process.
 *
 * **Permission mode:** memory consolidation is all file-writing
 * tool calls, and a Scheduled Task run has no TTY and nobody present at 2am to approve a
 * permission prompt — those writes would otherwise be silently blocked. `claude --help`
 * documents `--permission-mode bypassPermissions` for exactly this non-interactive case;
 * it is now included in the registered task's Arguments alongside the directive prompt.
 *
 * Registration uses a full Task Scheduler XML definition (not the simple
 * `schtasks /create /tr "..."` command-line form). The XML schema's <WorkingDirectory>
 * element is the only schtasks-supported way to set the task's real "Start in" directory —
 * the simple command-line form has no equivalent switch. Getting this right matters: the
 * Working Directory Verification protocol in agent-foundations depends on `claude -p`
 * resolving `.claude/agents/` from the hub root, not from whatever directory Task
 * Scheduler happens to default to (typically %SystemRoot%\System32).
 *
 * The Exec action's Command is `cmd.exe` (not `claude` directly) with `/c claude ...` as
 * Arguments: `claude` may be an npm-installed `.cmd` shim, and Task Scheduler's
 * CreateProcess-based Exec action does not perform the PATHEXT/.cmd resolution an
 * interactive shell performs. Routing through `cmd.exe /c` reproduces that resolution.
 * (lib/claude-cli.js resolves the real executable itself instead; this path keeps cmd.exe
 * because the prompt here is a fixed directive, not caller-supplied text.)
 */
import { PROBE_TIMEOUT_MS } from './npm-install.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	archiveSnapshotDirs,
	isVaultBackedHubType,
	resolveMemoryRoot,
	resolveMemoryRootForHub,
	resolveTasksRoot,
} from './memory-root.js';
import { effectiveHubType } from './hub-type.js';
import {
	NIGHTLY_DREAMING_CHILD_TIMEOUT_MS,
	NIGHTLY_DREAMING_POST_RUN_ALLOWANCE_MS,
	NIGHTLY_DREAMING_TASK_TIME_LIMIT_MS,
	NIGHTLY_SLOT_GRACE_MS,
	acquireNightlyLock,
	evaluateNightlyDue,
	parseDailyTrigger,
	pendingUsageLimitRetry,
	releaseNightlyLock,
	sameWindowsFolder,
} from './nightly-dreaming-gate.js';
import {
	defaultClaudeHome,
	resolveClaudeMemoryFolder,
} from './claude-memory-collect.js';
// vault-index.js is intentionally NOT statically imported here (and must never be) —
// it ships only to vault-backed tiers (dev:sub/ops; see extras.js), while this
// module ships unconditionally to every tier and is itself statically imported by
// doctor.js. A static top-level import of a tier-gated file breaks ESM module
// resolution for every free-tier deploy before any code even runs, regardless of
// whether the code path that needs it is reached — confirmed via a real deployed
// "dev" tier hub crashing doctor.js with ERR_MODULE_NOT_FOUND. See the lazy, guarded
// `await import('./vault-index.js')` inside runNightlyDreamingWithLogging() below,
// which mirrors doctor.js's own existing pattern for optional, tier-gated plugin files.

export const NIGHTLY_DREAMING_TASK_NAME = 'AgistraDevNightlyDreaming';
export const DEFAULT_NIGHTLY_DREAMING_TIME = '02:00';
// Sonnet-class model addressed by Claude Code's provider-neutral alias, not a raw
// provider-specific model id: the CLI resolves `sonnet` per configured provider
// (Anthropic API, Bedrock, ...), so one value works on every hub. Dreaming has judgment
// steps (what to promote, contradiction review, what to retire) that a small model
// skips by answering conversationally in a cold headless session.
export const NIGHTLY_DREAMING_MODEL = 'sonnet';
// Exit code returned when `claude -p` exited 0 but left no evidence that consolidation
// ran. Distinct from claude's own exit codes so the Scheduled Task result is honest.
export const NIGHTLY_DREAMING_NO_EFFECT_EXIT_CODE = 2;
// Addressed to Architect by name (required for the cold-session CLAUDE.md Startup Rule to
// fire at all) plus an explicit non-interactive directive (required so the model performs
// real file reads/writes instead of a conversational acknowledgement). See the file header
// comment above for the full root-cause writeup and real E2E proof.
export const NIGHTLY_DREAMING_PROMPT =
	'Architect, Good night Team. Run the dreaming skill end-of-day memory consolidation now. ' +
	'This is an unattended automated run, not interactive chat -- actually perform the file ' +
	'reads and writes yourself, do not just acknowledge in words. If any MCP tool (e.g. ' +
	'obsidian) is unavailable, still write to the vault paths via direct file edit -- never ' +
	'fall back to the old free-tier memory/ location.';
// Non-interactive permission mode — nobody is present overnight to approve a permission
// prompt for the file-writing tool calls consolidation requires.
export const NIGHTLY_DREAMING_PERMISSION_MODE = 'bypassPermissions';
// How long after logon the catch-up trigger fires, so it does not compete with the
// logon itself.
export const NIGHTLY_DREAMING_LOGON_DELAY = 'PT10M';

// Where the nightly run records its last clean run. Kept in the log folder (local hub
// state, never committed). Written at the END of a successful run. It holds the run's
// START time (an edit made while the run worked is newer than it, so it counts), the
// files the run itself wrote with their mtimes (so the run's own housekeeping does not
// count as activity the next night), and whether memory-verify resolved entries.
export const NIGHTLY_DREAMING_STATE_FILE = 'nightly-dreaming-state.json';
// The log line a quiet night writes. The effect check and doctor read it back by this
// marker, so the wording lives in one place.
export const QUIET_NIGHT_MARKER = 'quiet night:';

const QUIET_ACK_SUFFIX = 'nothing to consolidate';

// How long the claude session may run before the wrapper stops it, and the Scheduled
// Task's own limit above that. The wrapper must hit its limit first: it can still write
// the finish line and run the sweep and index afterwards, while the task's limit is a hard
// kill that leaves no trace in the log. Runs of 49 to 59 minutes have been seen, so the
// old one-hour task limit sat inside normal run time.
export { NIGHTLY_DREAMING_CHILD_TIMEOUT_MS };
// The limits themselves live in nightly-dreaming-gate.js, which derives the run lock's
// stale age from them. Task Scheduler wants an ISO 8601 duration.
export const NIGHTLY_DREAMING_TASK_TIME_LIMIT = `PT${NIGHTLY_DREAMING_TASK_TIME_LIMIT_MS / 3_600_000}H`;
// A run with a start line and no finish line is "unfinished" once it is older than the
// longest a live run can take (child limit plus the sweep and index that follow).
const UNFINISHED_AFTER_MS =
	NIGHTLY_DREAMING_CHILD_TIMEOUT_MS + NIGHTLY_DREAMING_POST_RUN_ALLOWANCE_MS;
// Log lines the doctor and the next run read back; the wording lives here once.
export const TIMEOUT_MARKER = 'TIMEOUT:';
export const INTERRUPTED_MARKER = 'INTERRUPTED:';
export const PREVIOUS_RUN_UNFINISHED_MARKER = 'previous run did not finish';

// A usage-limit stop is a recorded skip, not a failure. The log line the
// doctor reads back; the wording lives here once.
export const USAGE_LIMIT_SKIP_MARKER = 'skipped: usage limit';
export const NIGHTLY_DREAMING_SKIP_FILE = 'nightly-dreaming-skip.json';
// Retry slack after the reset, and the wait used when the CLI gives no reset time (the
// subscription's rolling 5-hour window).
const RETRY_SLACK_MS = 5 * 60_000;
const UNKNOWN_RESET_WAIT_MS = 5 * 3_600_000;
const RETRY_WINDOW_MS = 24 * 3_600_000;

// What the claude CLI prints when a subscription window or the API rejects a request.
// Texts from https://code.claude.com/docs/en/errors ("You've hit your session limit",
// "You've hit your weekly limit", "Usage limit reached", "Request rejected (429)") plus
// the older print-mode line "Claude AI usage limit reached|<epoch seconds>" and the
// "5-hour limit reached" wording. Spend limits ("monthly spend limit") are not matched:
// they do not reset overnight.
const USAGE_LIMIT_PATTERNS = [
	/usage limit reached/i,
	// Any short window name: session, weekly, 5-hour, Opus, Sonnet, ...
	/you['\u2019]ve hit your [\w -]{0,20}limit/i,
	/temporarily limiting requests/i,
	/\b(?:5|five)-hour limit reached/i,
	/request rejected \(429\)/i,
	/\bhttp 429\b|\bstatus(?: code)?:? 429\b|rate_limit_error/i,
];

// Lines naming a spend, budget or per-person cap are not a window that resets overnight.
const NOT_A_WINDOW_LIMIT =
	/spend limit|budget|monthly|individual|org['\u2019]s|channel|team['\u2019]s/i;

/** Absolute path of the pending-skip record. */
export function nightlyDreamingSkipPath(hubRoot) {
	return path.join(hubRoot, 'logs', NIGHTLY_DREAMING_SKIP_FILE);
}

function nextLocalClock(hour12, minute, meridiem, now) {
	let h = hour12 % 12;
	if (/^p/i.test(meridiem)) h += 12;
	const d = new Date(now);
	d.setHours(h, minute, 0, 0);
	if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
	return d;
}

/**
 * Read a usage or rate limit stop out of a `claude -p` result. The CLI is not
 * consistent about the exit code (reports exist of 0 and 1 for the same stop), so the
 * rule is the message text: a non-zero exit with a limit message anywhere in the
 * output, or an exit 0 whose whole output is a short limit message (a long successful
 * session that merely mentions a limit is not a stop).
 *
 * @returns {{ resetAt: Date|null, message: string }|null}
 */
export function detectUsageLimit({ stdout, stderr, status, now = new Date() }) {
	const text = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
	if (!text) return null;
	const hit = text
		.split('\n')
		.find(
			(l) =>
				!NOT_A_WINDOW_LIMIT.test(l) &&
				USAGE_LIMIT_PATTERNS.some((p) => p.test(l)),
		);
	if (!hit) return null;
	if (status === 0 && text.length > 400) return null;
	const message = hit.trim().slice(0, 200);
	let resetAt = null;
	const epoch = /usage limit reached\|(\d{9,13})/i.exec(text);
	const iso = /resets?(?: at)?\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(text);
	// The "(Australia/Sydney)" zone suffix after the clock time is ignored: the time is
	// read as the machine's local time, which is the zone the CLI printed it in.
	const clock = /resets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(
		text,
	);
	if (epoch) {
		const n = Number(epoch[1]);
		resetAt = new Date(n < 1e11 ? n * 1000 : n);
	} else if (iso) {
		resetAt = new Date(iso[1]);
	} else if (clock) {
		resetAt = nextLocalClock(
			Number(clock[1]),
			Number(clock[2] ?? 0),
			clock[3],
			now,
		);
	}
	if (resetAt && Number.isNaN(resetAt.getTime())) resetAt = null;
	return { resetAt, message };
}

function readSkipRecord({ hubRoot, fsMod = fs }) {
	try {
		const parsed = JSON.parse(
			fsMod.readFileSync(nightlyDreamingSkipPath(hubRoot), 'utf-8'),
		);
		return Number.isNaN(Date.parse(parsed?.firstSkipAt)) ? null : parsed;
	} catch {
		return null;
	}
}

function clearSkipRecord({ hubRoot, fsMod = fs }) {
	try {
		fsMod.unlinkSync(nightlyDreamingSkipPath(hubRoot));
	} catch {
		// no record: nothing to clear
	}
}

/** Absolute path of the nightly run's state file. */
export function nightlyDreamingStatePath(hubRoot) {
	return path.join(hubRoot, 'logs', NIGHTLY_DREAMING_STATE_FILE);
}

/**
 * The last clean nightly run (exit 0, whether it consolidated or found a quiet night):
 * when it started, the files it wrote itself (`path -> mtimeMs`), and how many entries
 * memory-verify resolved. Null when there is none or the state file is unreadable.
 *
 * @returns {{ at: Date, runWrites: Record<string, number>, verifyResolved: number }|null}
 */
function readNightlyState({ hubRoot, fsMod = fs }) {
	try {
		const parsed = JSON.parse(
			fsMod.readFileSync(nightlyDreamingStatePath(hubRoot), 'utf-8'),
		);
		const t = Date.parse(parsed?.lastSuccessfulRunAt);
		if (Number.isNaN(t)) return null;
		return {
			at: new Date(t),
			runWrites: parsed.runWrites ?? {},
			verifyResolved: Number(parsed.verifyResolved) || 0,
		};
	} catch {
		return null;
	}
}

/**
 * When the last clean nightly run started, or null when there is none.
 *
 * @returns {Date|null}
 */
export function readLastSuccessfulRun({ hubRoot, fsMod = fs }) {
	return readNightlyState({ hubRoot, fsMod })?.at ?? null;
}

function writeNightlyState({ hubRoot, state, fsMod = fs }) {
	fsMod.writeFileSync(
		nightlyDreamingStatePath(hubRoot),
		`${JSON.stringify(
			{
				lastSuccessfulRunAt: state.at.toISOString(),
				outcome: state.outcome,
				runWrites: state.runWrites,
				verifyResolved: state.verifyResolved,
			},
			null,
			2,
		)}\n`,
	);
}

function readHubTypeSafe(hubRoot, fsMod) {
	let config = null;
	try {
		config = JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		);
	} catch {
		// no readable config: fall back to the packaged hub type, if any
	}
	try {
		return effectiveHubType(hubRoot, config, fsMod);
	} catch {
		return undefined;
	}
}

/** Calls `visit(file, mtimeMs)` for each file under `dir` (recursive) that passes `accept`; stops when it returns true. */
function walkFiles(dir, fsMod, accept, visit) {
	let entries;
	try {
		entries = fsMod.readdirSync(dir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		if (entry.name === '.git' || entry.name === 'node_modules') continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (walkFiles(full, fsMod, accept, visit)) return true;
		} else if (entry.isFile() && accept(entry.name)) {
			let mtimeMs;
			try {
				mtimeMs = fsMod.statSync(full).mtimeMs;
			} catch {
				continue; // vanished between listing and stat
			}
			if (visit(full, mtimeMs)) return true;
		}
	}
	return false;
}

/** The folders whose files count as activity, with the file-name filter for each. */
function watchedRoots({ hubRoot, hubType, fsMod, claudeHome }) {
	const roots = [
		{
			label: 'memory file',
			dir: resolveMemoryRootSafe(hubRoot, fsMod),
			accept: () => true,
		},
		{
			label: 'Claude Code memory file',
			dir: claudeMemoryFolder(hubRoot, claudeHome, fsMod),
			accept: () => true,
		},
		{
			label: 'task file',
			dir: resolveTasksRoot(hubRoot, hubType),
			accept: (name) => /^task_.*\.md$/.test(name),
		},
	];
	return roots.filter((r) => r.dir);
}

/** Claude Code's own memory folder for this hub, or null when there is none. */
function claudeMemoryFolder(hubRoot, claudeHome, fsMod) {
	try {
		return resolveClaudeMemoryFolder({
			hubRoot,
			claudeHome: claudeHome ?? defaultClaudeHome(),
			fsMod,
		}).folder;
	} catch {
		return null;
	}
}

/** `path -> mtimeMs` of every watched file. */
function snapshotWatched(opts) {
	const out = {};
	for (const { dir, accept } of watchedRoots(opts)) {
		walkFiles(dir, opts.fsMod, accept, (file, mtimeMs) => {
			out[file] = mtimeMs;
		});
	}
	return out;
}

// fs methods that write a file, and which argument is the file written.
const WRITE_TARGETS = {
	writeFileSync: 0,
	appendFileSync: 0,
	copyFileSync: 1,
	cpSync: 1,
	renameSync: 1,
	utimesSync: 0,
	openSync: 0,
};

/**
 * `fsMod` with each written path added to `written` (resolved). A file module
 * for one step, so the run knows the writes it made itself.
 */
function recordingFs(fsMod, written) {
	return new Proxy(fsMod, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== 'function') return value;
			if (!Object.hasOwn(WRITE_TARGETS, prop)) return value.bind(target);
			return (...args) => {
				const file = args[WRITE_TARGETS[prop]];
				const readOnly =
					prop === 'openSync' && /^r$|^rs$/.test(String(args[1] ?? 'r'));
				if (!readOnly && typeof file === 'string')
					written.add(path.resolve(file));
				return value.apply(target, args);
			};
		},
	});
}

// A HOT entry older than this is due to move to WARM (dreaming skill, decay rules).
const HOT_DECAY_MS = 48 * 3_600_000;

/** True when a note's HOT section holds anything beyond blank lines and `_(...)_` placeholders. */
function hasHotEntries(text) {
	// CRLF and LF notes read the same: `.` stops at a bare \r, so the heading
	// line of a CRLF note would never match.
	const section = /^##[ \t]+HOT\b.*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im.exec(
		text.replace(/\r\n?/g, '\n'),
	);
	return (section?.[1] ?? '')
		.split(/\r?\n/)
		.some((line) => line.trim() !== '' && !/^_\(.*\)_$/.test(line.trim()));
}

/**
 * Free tiers have no code sweep, so HOT decay exists only as a step of the session. Find
 * a note whose HOT section has entries and that nobody has touched for longer than the
 * decay window: every entry in it is then past the window.
 */
function findStaleHotNote({ memoryRoot, nowMs, fsMod }) {
	let names;
	try {
		names = fsMod.readdirSync(memoryRoot).filter((n) => n.endsWith('.md'));
	} catch {
		return null;
	}
	for (const name of names) {
		const file = path.join(memoryRoot, name);
		try {
			if (nowMs - fsMod.statSync(file).mtimeMs <= HOT_DECAY_MS) continue;
			if (hasHotEntries(fsMod.readFileSync(file, 'utf-8'))) return file;
		} catch {
			// unreadable note: no signal
		}
	}
	return null;
}

function defaultGitFn(args, cwd) {
	return spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 15_000 });
}

/**
 * Has anything happened in the hub since `since`? Signals, checked cheapest first; the
 * first hit wins:
 *   - memory: a file in the keyed memory tree was added or changed;
 *   - Claude Code memory: a file in the hub's `~/.claude/projects/<slug>/memory/` changed;
 *   - task: a task file (`task_*.md`) was added or changed;
 *   - run: a run record started, was updated, or ended;
 *   - stale HOT: on a tier with no code sweep, a note holds HOT entries past the decay
 *     window (only a session decays them);
 *   - commit: the hub's repo has a commit on its current branch.
 * A signal that cannot be read (no run folder, no Claude Code folder, hub not a git repo)
 * is not a hit.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {Date} opts.since
 * @param {Record<string, number>} [opts.ignore]  `path -> mtimeMs` of files an earlier run
 *   wrote itself; a file still at that mtime is not activity.
 * @param {string} [opts.claudeHome]  Claude Code's home folder; default `~/.claude`.
 * @param {Date} [opts.now]
 * @param {object} [opts.fsMod]
 * @param {function} [opts.gitFn]  `(args, cwd) => { status, stdout }`, `spawnSync`-shaped.
 * @returns {Promise<{ active: boolean, reason?: string }>}
 */
export async function detectActivitySince({
	hubRoot,
	since,
	ignore = {},
	claudeHome,
	now = new Date(),
	fsMod = fs,
	gitFn = defaultGitFn,
}) {
	const sinceMs = since.getTime();
	const hubType = readHubTypeSafe(hubRoot, fsMod);

	for (const { label, dir, accept } of watchedRoots({
		hubRoot,
		hubType,
		fsMod,
		claudeHome,
	})) {
		let hit = null;
		walkFiles(dir, fsMod, accept, (file, mtimeMs) => {
			if (mtimeMs > sinceMs && ignore[file] !== mtimeMs) hit = file;
			return hit !== null;
		});
		if (hit) {
			return {
				active: true,
				reason: `${label} changed (${path.relative(hubRoot, hit)})`,
			};
		}
	}

	try {
		const { runsDirFor } = await import('./status-runs.js');
		const runsDir = runsDirFor(hubRoot, hubType);
		for (const name of fsMod.readdirSync(runsDir)) {
			if (!name.endsWith('.json')) continue;
			let record;
			try {
				record = JSON.parse(
					fsMod.readFileSync(path.join(runsDir, name), 'utf-8'),
				);
			} catch {
				continue;
			}
			const stamps = [
				record?.started_at,
				record?.updated_at,
				record?.ended_at,
			].map((v) => Date.parse(v));
			if (stamps.some((t) => !Number.isNaN(t) && t > sinceMs)) {
				return {
					active: true,
					reason: `run record started, updated or ended (${name})`,
				};
			}
		}
	} catch {
		// no run folder, or the run module is not in this hub: no run signal
	}

	if (!isVaultBackedHubType(hubType)) {
		const memoryRoot = resolveMemoryRootSafe(hubRoot, fsMod);
		const stale = findStaleHotNote({
			memoryRoot,
			nowMs: now.getTime(),
			fsMod,
		});
		if (stale) {
			return {
				active: true,
				reason: `HOT entries older than 48h in ${path.relative(hubRoot, stale)} (no code sweep on this tier)`,
			};
		}
	}

	try {
		// Only the hub's own repo counts: a hub folder nested in another repo has no commits of its own.
		const prefix = gitFn(['rev-parse', '--show-prefix'], hubRoot);
		if (prefix?.status === 0 && String(prefix.stdout).trim() === '') {
			const log = gitFn(['log', '-1', '--format=%ct'], hubRoot);
			const seconds = Number(String(log?.stdout ?? '').trim());
			if (
				log?.status === 0 &&
				Number.isFinite(seconds) &&
				seconds * 1000 > sinceMs
			) {
				return { active: true, reason: 'commit in the hub repo' };
			}
		}
	} catch {
		// git missing: no commit signal
	}
	return { active: false };
}

/**
 * The newest run block in the newest log that holds one: the text after its start line,
 * and the log's file name. A day with only start-gate lines (a start that found nothing
 * to do) holds no run, so the search goes back to the newest log that does.
 *
 * @returns {{ lastRun: string, logFile: string }|null}
 */
function readNewestRun({ hubRoot, fsMod = fs }) {
	const logDir = path.join(hubRoot, 'logs');
	let names;
	try {
		names = fsMod
			.readdirSync(logDir)
			.filter((n) => /^nightly-dreaming-\d{4}-\d{2}-\d{2}\.log$/.test(n))
			.sort();
	} catch {
		return null;
	}
	for (let i = names.length - 1; i >= 0; i--) {
		try {
			const text = fsMod.readFileSync(path.join(logDir, names[i]), 'utf-8');
			if (text.includes('=== nightly-dreaming run started')) {
				const starts = text.split('=== nightly-dreaming run started');
				return { lastRun: starts[starts.length - 1], logFile: names[i] };
			}
		} catch {
			// unreadable: try the day before
		}
	}
	return null;
}

const FINISH_LINE =
	/=== nightly-dreaming run finished (\S+) \(exit (\d+)\) ===/;

/**
 * A run that has a start line and no finish line, once it is older than a live run can
 * be: the process was ended where this module could not write (the Scheduled Task's own
 * time limit is a hard kill, as are a shutdown, a crash and a logoff). The next run, the
 * effect check and doctor check 19 report it instead of saying nothing.
 *
 * @returns {{ startedAt: string, logFile: string }|null}
 */
export function findUnfinishedRun({ hubRoot, fsMod = fs, now = new Date() }) {
	const run = readNewestRun({ hubRoot, fsMod });
	if (!run || FINISH_LINE.test(run.lastRun)) return null;
	const startedAt = /^\s*(\S+) ===/.exec(run.lastRun)?.[1];
	const startedMs = Date.parse(startedAt);
	if (Number.isNaN(startedMs)) return null;
	if (now.getTime() - startedMs < UNFINISHED_AFTER_MS) return null;
	return { startedAt, logFile: run.logFile };
}

/**
 * Outcome of the newest nightly run in the newest log, read from the log text.
 * `quiet` means the run found no activity and exited 0 within `maxAgeDays`; `skipped` a
 * usage-limit stop; `unfinished` a run with no finish line (see findUnfinishedRun);
 * `timed-out` and `interrupted` a run the wrapper itself stopped or saw stopped.
 *
 * @returns {{ outcome: 'quiet'|'skipped'|'unfinished'|'timed-out'|'interrupted'|'other'|'none', finishedAt?: string, startedAt?: string, logFile?: string, detail?: string, until?: string }}
 */
export function readLastNightlyRunOutcome({
	hubRoot,
	fsMod = fs,
	now = new Date(),
	maxAgeDays = 3,
}) {
	const run = readNewestRun({ hubRoot, fsMod });
	if (!run) return { outcome: 'none' };
	const { lastRun, logFile } = run;
	const withinAge = (iso) => {
		const ms = Date.parse(iso);
		return !Number.isNaN(ms) && now.getTime() - ms <= maxAgeDays * 86_400_000;
	};
	const anyFinish = FINISH_LINE.exec(lastRun);
	if (!anyFinish) {
		const unfinished = findUnfinishedRun({ hubRoot, fsMod, now });
		return unfinished && withinAge(unfinished.startedAt)
			? { outcome: 'unfinished', ...unfinished }
			: { outcome: 'other' };
	}
	for (const [marker, outcome] of [
		[TIMEOUT_MARKER, 'timed-out'],
		[INTERRUPTED_MARKER, 'interrupted'],
	]) {
		const line = lastRun.split('\n').find((l) => l.startsWith(marker));
		if (line && withinAge(anyFinish[1])) {
			return {
				outcome,
				finishedAt: anyFinish[1],
				logFile,
				detail: line.trim(),
			};
		}
	}
	const finished =
		/=== nightly-dreaming run finished (\S+) \(exit 0\) ===/.exec(lastRun);
	const skippedRun = lastRun.includes(USAGE_LIMIT_SKIP_MARKER);
	if (!finished || !(skippedRun || lastRun.includes(QUIET_NIGHT_MARKER))) {
		return { outcome: 'other' };
	}
	if (!withinAge(finished[1])) return { outcome: 'other' };
	if (skippedRun) {
		const until = new RegExp(`${USAGE_LIMIT_SKIP_MARKER} until (\\S+)`).exec(
			lastRun,
		);
		return {
			outcome: 'skipped',
			finishedAt: finished[1],
			...(until ? { until: until[1] } : {}),
		};
	}
	const line = lastRun.split('\n').find((l) => l.includes(QUIET_NIGHT_MARKER));
	return { outcome: 'quiet', finishedAt: finished[1], detail: line?.trim() };
}

/**
 * End a child process and everything it started. `cmd.exe /c claude` leaves `claude` as a
 * grandchild, and killing only the shell would leave it running, so Windows ends the tree.
 */
export function killProcessTree(
	child,
	{ platform = process.platform, spawnSyncFn = spawnSync } = {},
) {
	if (!child || child.pid === undefined) return;
	try {
		if (platform === 'win32') {
			spawnSyncFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
				stdio: 'ignore',
				windowsHide: true,
				timeout: 15_000,
			});
		} else {
			child.kill('SIGKILL');
		}
	} catch {
		// already gone
	}
}

const CHILD_OUTPUT_CAP = 10 * 1024 * 1024;
// After the tree is killed the pipes close at once; this only covers a pipe held open
// by something outside the tree, so the wrapper still reaches its finish line.
const POST_KILL_WAIT_MS = 10_000;

/**
 * Run a command and resolve to a `spawnSync`-shaped result, ending it (and its process
 * tree) when `timeout` ms pass. Unlike `spawnSync` this leaves the wrapper free to react
 * to a signal while the session runs, and unlike `spawnSync`'s own `timeout` it ends the
 * grandchild too. A stopped run has `timedOut: true`.
 *
 * @returns {Promise<{ stdout: string, stderr: string, status: number|null, signal?: string|null, error?: Error, timedOut?: true }>}
 */
export function runChildWithTimeout(
	command,
	args,
	{
		cwd,
		timeout,
		onSpawn,
		spawnFn = spawn,
		killTreeFn = killProcessTree,
		postKillWaitMs = POST_KILL_WAIT_MS,
	} = {},
) {
	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		let timer;
		let waitTimer;
		const settle = (extra) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(waitTimer);
			resolve({ stdout, stderr, ...extra, ...(timedOut ? { timedOut } : {}) });
		};
		let child;
		try {
			// stdin is closed at once, as spawnSync did: `claude -p` reads stdin when it is not
			// a TTY and would wait on an open pipe nobody writes to.
			child = spawnFn(command, args, {
				cwd,
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (error) {
			settle({ status: null, error });
			return;
		}
		onSpawn?.(child);
		const collect = (stream, add) => {
			stream?.setEncoding?.('utf-8');
			stream?.on('data', add);
		};
		collect(child.stdout, (d) => {
			if (stdout.length < CHILD_OUTPUT_CAP) stdout += d;
		});
		collect(child.stderr, (d) => {
			if (stderr.length < CHILD_OUTPUT_CAP) stderr += d;
		});
		child.on('error', (error) => settle({ status: null, error }));
		child.on('close', (status, signal) => settle({ status, signal }));
		if (Number.isFinite(timeout) && timeout > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				killTreeFn(child);
				waitTimer = setTimeout(
					() => settle({ status: null, signal: 'SIGKILL' }),
					postKillWaitMs,
				);
			}, timeout);
		}
	});
}

const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'];

/**
 * While the session runs, write the finish line if the wrapper is told to stop (console
 * closed, Ctrl+C, a service stop). A hard kill cannot be caught; that case is found by
 * the next run (see findUnfinishedRun).
 *
 * @returns {() => void} removes the handlers
 */
export function installInterruptLog({
	append,
	now = () => new Date(),
	getChild = () => null,
	proc = process,
	killTreeFn = killProcessTree,
	exitFn = (code) => process.exit(code),
}) {
	const handlers = INTERRUPT_SIGNALS.map((signal) => {
		const handler = () => {
			try {
				killTreeFn(getChild());
				append(
					`\n${INTERRUPTED_MARKER} the run received ${signal} and stopped before it finished\n` +
						`\n=== nightly-dreaming run finished ${now().toISOString()} (exit 1) ===\n`,
				);
			} finally {
				exitFn(1);
			}
		};
		proc.on(signal, handler);
		return [signal, handler];
	});
	return () => {
		for (const [signal, handler] of handlers) proc.off(signal, handler);
	};
}

// Where each adapter keeps an agent's profile. The dreaming skill invokes an agent only
// when its profile is in the hub.
const PROFILE_PATHS = [
	(name) => path.join('.claude', 'agents', `${name}.md`),
	(name) => path.join('.codex', 'agents', `${name}.toml`),
	(name) => path.join('.cursor', 'agents', `${name}.md`),
	(name) => path.join('.github', 'agents', `${name}.agent.md`),
];

/**
 * The agents expected to reply: those with a memory folder (`<memory root>/<agent>/<agent>-hot.md`)
 * and a profile in the hub, else architect alone. A leftover memory folder for an agent
 * without a profile is never invoked, so never expected.
 */
function discoverMemoryAgents(hubRoot, memoryRoot, fsMod) {
	try {
		const found = fsMod
			.readdirSync(memoryRoot, { withFileTypes: true })
			.filter(
				(d) =>
					d.isDirectory() &&
					fsMod.existsSync(path.join(memoryRoot, d.name, `${d.name}-hot.md`)) &&
					PROFILE_PATHS.some((profile) =>
						fsMod.existsSync(path.join(hubRoot, profile(d.name))),
					),
			)
			.map((d) => d.name)
			.sort();
		return found.length ? found : ['architect'];
	} catch {
		return ['architect'];
	}
}

/** True when `output` has the line `<agent>: nothing to consolidate` (markdown decoration allowed). */
function hasQuietAck(output, agent) {
	const re = new RegExp(
		`^[\\s>*_\`-]*${agent}[\\s*_\`]*:[\\s*_\`]*${QUIET_ACK_SUFFIX}`,
		'im',
	);
	return re.test(output);
}

// Number of hex characters of the SHA-256 digest appended to the base task name.
// 12 hex chars = 48 bits of the hubRoot's digest — collision probability across the
// small number of hubs realistically registered on one machine is negligible, and the
// resulting name (base name + 1 dash + 12 chars = 38 chars total) sits nowhere near
// Windows Task Scheduler's task-name length ceiling (confirmed empirically: `schtasks
// /create /tn <38-char-name>` succeeds without truncation or error — see the PR
// description for the exact commands run). Task names may contain letters, digits,
// and `-` without any escaping/quoting concerns (also confirmed empirically), so a
// plain hex suffix needs no further sanitization.
const NIGHTLY_DREAMING_TASK_NAME_HASH_LENGTH = 12;

/**
 * Derive a Scheduled Task name unique to this hub's resolved absolute path.
 *
 * Two or more hubs on the same Windows machine must never register under the same
 * Scheduled Task name — `registerNightlyDreamingTask` calls `schtasks /create ... /f`,
 * and `/f` force-overwrites any existing task with that name with no warning. Appending
 * a short hash of the hub's own absolute root path to the shared base name gives every
 * hub a distinct, stable (same hubRoot always produces the same name — no randomness)
 * task name, so a second hub's `npm run setup` can never silently hijack a first hub's
 * already-registered task.
 *
 * @param {string} hubRoot  Absolute hub root path. Required — the hash is meaningless
 *   (and would collide across every hub) without a real, hub-specific path to hash.
 * @returns {string}
 */
export function computeNightlyDreamingTaskName(hubRoot) {
	if (!hubRoot) {
		throw new Error('computeNightlyDreamingTaskName: hubRoot is required');
	}
	const digest = crypto.createHash('sha256').update(hubRoot).digest('hex');
	return `${NIGHTLY_DREAMING_TASK_NAME}-${digest.slice(0, NIGHTLY_DREAMING_TASK_NAME_HASH_LENGTH)}`;
}

/**
 * Minimal XML text escaping for the values interpolated into the task definition
 * (hub path, prompt text). Task names/models are internal constants, not user input,
 * but hubRoot is a real filesystem path that may legitimately contain `&` or similar.
 *
 * Exported (generic name, no feature-specific literal) so other Scheduled-Task
 * registration modules built on this same shape (e.g. a logon-task registrar for a
 * different feature) can reuse it rather than re-implementing XML escaping — see this
 * file's own header comment on the "copy the shape, don't invent a new mechanism"
 * precedent this module itself establishes.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeXml(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/**
 * Today's date as a local (not UTC) YYYY-MM-DD string. Used as the CalendarTrigger's
 * StartBoundary date component — using `toISOString()` (UTC) here could shift the
 * first-occurrence date by one day in some timezones near local midnight; the daily
 * recurrence itself is unaffected either way, but the local date is the correct value.
 *
 * @param {Date} [d]
 * @returns {string}
 */
export function localDateString(d = new Date()) {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/**
 * Build the Task Scheduler XML definition for the nightly dreaming task.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot     Absolute hub root — becomes the task's WorkingDirectory
 *   ("Start in"). Required.
 * @param {string} [opts.time]      Local HH:MM start time (24h). Defaults to an off-peak time.
 * @param {string} [opts.startDate] YYYY-MM-DD for the trigger's StartBoundary date component
 *   (the task recurs daily thereafter regardless of this date). Defaults to today (local).
 * @param {string} [opts.model]
 * @param {string} [opts.prompt]
 * @param {string} [opts.permissionMode]  Non-interactive permission mode (see file header
 *   comment — file-writing tool calls need this with nobody present to approve them).
 * @param {boolean} [opts.oneShot]  A single-fire trigger (with `endBoundary`, a
 *   self-removing task) instead of the daily one: the one retry after a usage-limit skip.
 *   The daily task also gets a logon trigger for `username`; the one-shot does not.
 * @param {string} [opts.username]  User the logon trigger is scoped to (default: the
 *   current OS user).
 * @returns {string} XML document text (CRLF line endings, as Windows tooling expects).
 */
export function buildNightlyDreamingTaskXml({
	hubRoot,
	time = DEFAULT_NIGHTLY_DREAMING_TIME,
	startDate = localDateString(),
	model = NIGHTLY_DREAMING_MODEL,
	prompt = NIGHTLY_DREAMING_PROMPT,
	permissionMode = NIGHTLY_DREAMING_PERMISSION_MODE,
	oneShot = false,
	endBoundary = null,
	username = os.userInfo().username,
}) {
	if (!hubRoot) {
		throw new Error('buildNightlyDreamingTaskXml: hubRoot is required');
	}
	const startBoundary = `${startDate}T${time}:00`;
	// A one-shot task (the single retry after a usage-limit skip) fires once and removes
	// itself after its EndBoundary passes.
	const triggerLines = oneShot
		? [
				'    <TimeTrigger>',
				`      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>`,
				...(endBoundary
					? [`      <EndBoundary>${escapeXml(endBoundary)}</EndBoundary>`]
					: []),
				'      <Enabled>true</Enabled>',
				'    </TimeTrigger>',
			]
		: [
				'    <CalendarTrigger>',
				`      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>`,
				'      <Enabled>true</Enabled>',
				'      <ScheduleByDay>',
				'        <DaysInterval>1</DaysInterval>',
				'      </ScheduleByDay>',
				'    </CalendarTrigger>',
				// The task runs for a logged-on user only, so a night the machine spent
				// restarting or logged off is lost. The logon trigger catches it up; the
				// start gate (see nightly-dreaming-gate.js) skips it when a run is fresh.
				'    <LogonTrigger>',
				`      <UserId>${escapeXml(username)}</UserId>`,
				`      <Delay>${NIGHTLY_DREAMING_LOGON_DELAY}</Delay>`,
				'      <Enabled>true</Enabled>',
				'    </LogonTrigger>',
			];
	// The Exec action no longer calls `claude` directly — it calls this same module's
	// own CLI entry point (see the `isMain` block at the bottom of this file), which
	// wraps the exact same `cmd.exe /c claude ...` invocation but captures real
	// stdout/stderr to a dated log file under logs/ first. Routed through this module
	// (rather than a separate wrapper script) so log-capture logic lives in one place,
	// stays covered by the same DI test pattern as the rest of this file, and never
	// needs a second entry added to extras.js/package-*.js's lib-file allowlists.
	const scriptPath = path.win32.join(
		hubRoot,
		'pipelines',
		'deploy',
		'lib',
		'nightly-dreaming.js',
	);
	const args = `/c node "${scriptPath}" "${prompt}" ${model} ${permissionMode}`;
	return [
		'<?xml version="1.0" encoding="UTF-16"?>',
		'<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
		'  <RegistrationInfo>',
		'    <Description>Agistra Dev nightly end-of-day memory consolidation ("Good night Team"). Opt-in, registered by npm run setup.</Description>',
		'  </RegistrationInfo>',
		'  <Triggers>',
		...triggerLines,
		'  </Triggers>',
		'  <Principals>',
		'    <Principal id="Author">',
		'      <LogonType>InteractiveToken</LogonType>',
		'      <RunLevel>LeastPrivilege</RunLevel>',
		'    </Principal>',
		'  </Principals>',
		'  <Settings>',
		'    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
		'    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
		'    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
		'    <StartWhenAvailable>true</StartWhenAvailable>',
		'    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
		'    <AllowHardTerminate>true</AllowHardTerminate>',
		`    <ExecutionTimeLimit>${NIGHTLY_DREAMING_TASK_TIME_LIMIT}</ExecutionTimeLimit>`,
		...(oneShot && endBoundary
			? ['    <DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>']
			: []),
		'    <Enabled>true</Enabled>',
		'  </Settings>',
		'  <Actions Context="Author">',
		'    <Exec>',
		'      <Command>cmd.exe</Command>',
		`      <Arguments>${escapeXml(args)}</Arguments>`,
		`      <WorkingDirectory>${escapeXml(hubRoot)}</WorkingDirectory>`,
		'    </Exec>',
		'  </Actions>',
		'</Task>',
		'',
	].join('\r\n');
}

/**
 * Check whether the nightly dreaming Scheduled Task is currently registered.
 *
 * @param {object} [opts]
 * @param {string} [opts.taskName]
 * @param {function} [opts.execFn]  Injectable execFileSync for testing.
 * @returns {boolean}
 */
export function isNightlyDreamingTaskRegistered({
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	execFn = execFileSync,
} = {}) {
	try {
		execFn('schtasks', ['/query', '/tn', taskName], {
			stdio: 'pipe',
			timeout: PROBE_TIMEOUT_MS,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Query the live registered task definition back from Task Scheduler as XML.
 * Used for real end-to-end verification (confirming what Windows actually persisted,
 * not just what this module attempted to write) and is also useful for QA/Tester.
 *
 * @param {object} [opts]
 * @param {string} [opts.taskName]
 * @param {function} [opts.execFn]
 * @param {number} [opts.timeoutMs]
 * @returns {string|null}  XML text, or null if the task is not registered / query failed.
 */
export function queryNightlyDreamingTaskXml({
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	execFn = execFileSync,
	timeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
	try {
		const raw = execFn('schtasks', ['/query', '/tn', taskName, '/xml', 'ONE'], {
			stdio: 'pipe',
			encoding: 'utf-8',
			timeout: timeoutMs,
		});
		return raw?.toString ? raw.toString() : raw;
	} catch {
		return null;
	}
}

/**
 * Whether a registered nightly task needs its definition refreshed: it has the daily
 * trigger but no logon trigger (it was registered before the catch-up existed). The
 * daily time it already has is kept, so a trigger the user moved is not reset.
 *
 * @param {string|null} xml  The live definition from `queryNightlyDreamingTaskXml`.
 * @returns {{ refresh: boolean, time?: string }}
 */
export function planNightlyDreamingRefresh(xml) {
	const daily = parseDailyTrigger(xml);
	// A definition the parser does not understand is left alone.
	if (!daily.ok || daily.hasLogonTrigger) return { refresh: false };
	return { refresh: true, time: daily.time };
}

/**
 * Register the nightly dreaming Scheduled Task. Idempotent — `/f` forces overwrite of
 * an existing task with the same name, so re-running setup with a changed hub path (or
 * simply re-confirming the opt-in) safely replaces the prior definition rather than
 * erroring on a name collision.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {string} [opts.taskName]
 * @param {string} [opts.time]
 * @param {function} [opts.execFn]   Injectable execFileSync for testing.
 * @param {object}   [opts.fsMod]    Injectable fs module for testing.
 * @param {string}   [opts.tmpDir]   Directory to stage the XML definition file in.
 * @returns {{ ok: boolean, error?: string, xmlPath?: string }}
 */
export function registerNightlyDreamingTask({
	hubRoot,
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	time = DEFAULT_NIGHTLY_DREAMING_TIME,
	execFn = execFileSync,
	fsMod = fs,
	tmpDir = os.tmpdir(),
	startDate,
	oneShot = false,
	endBoundary = null,
} = {}) {
	if (!hubRoot) {
		return { ok: false, error: 'hubRoot is required' };
	}
	let xml;
	try {
		xml = buildNightlyDreamingTaskXml({
			hubRoot,
			time,
			...(startDate ? { startDate } : {}),
			oneShot,
			endBoundary,
		});
	} catch (err) {
		return { ok: false, error: err.message };
	}
	// This XML temp-file path is always Windows-style (schtasks is Windows-only), so use
	// path.win32 explicitly rather than the OS-native path module — on a non-Windows CI
	// runner, plain path.join would treat the drive-letter-prefixed tmpDir as an opaque
	// POSIX segment and join it with a forward slash, producing a mixed-separator path
	// that never matches the Windows-style path schtasks/tests expect.
	const xmlPath = path.win32.join(tmpDir, `${taskName}.xml`);
	try {
		// schtasks requires the XML definition file to be Unicode (UTF-16) AND
		// requires a byte-order-mark to reliably detect that encoding — without the
		// BOM, schtasks misreads the file and fails with a confusing "task XML is
		// malformed... one root element" error even though the text content is
		// perfectly valid XML. Node's 'utf16le' encoding does not add a BOM on its
		// own, so it is prepended explicitly here (U+FEFF encodes to the correct
		// 0xFF 0xFE byte pair in UTF-16LE).
		const BOM = String.fromCharCode(0xfeff);
		fsMod.writeFileSync(xmlPath, BOM + xml, { encoding: 'utf16le' });
	} catch (err) {
		return { ok: false, error: `could not write task XML: ${err.message}` };
	}
	try {
		execFn('schtasks', ['/create', '/tn', taskName, '/xml', xmlPath, '/f'], {
			stdio: 'pipe',
			timeout: PROBE_TIMEOUT_MS,
		});
		return { ok: true, xmlPath };
	} catch (err) {
		return { ok: false, error: err.message ?? String(err), xmlPath };
	} finally {
		try {
			fsMod.unlinkSync(xmlPath);
		} catch {
			// best-effort cleanup — schtasks has already read the file by this point
		}
	}
}

/**
 * Remove the nightly dreaming Scheduled Task, if registered. Never errors when the task
 * is already absent — that is treated as a successful no-op, matching the "safe-degrade"
 * convention used elsewhere in this codebase for optional/already-satisfied state.
 *
 * @param {object} [opts]
 * @param {string} [opts.taskName]
 * @param {function} [opts.execFn]
 * @returns {{ ok: boolean, removed: boolean, error?: string }}
 */
export function removeNightlyDreamingTask({
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	execFn = execFileSync,
} = {}) {
	if (!isNightlyDreamingTaskRegistered({ taskName, execFn })) {
		return { ok: true, removed: false };
	}
	try {
		execFn('schtasks', ['/delete', '/tn', taskName, '/f'], {
			stdio: 'pipe',
			timeout: PROBE_TIMEOUT_MS,
		});
		return { ok: true, removed: true };
	} catch (err) {
		return { ok: false, removed: false, error: err.message ?? String(err) };
	}
}

/** Most individual resolved-key lines the nightly log lists per step, before collapsing the rest into one "... and N more" line. */
export const MAX_RESOLVED_KEY_LOG_LINES = 50;

/**
 * Format a capped, one-line-per-key block for the nightly log: every resolved
 * entry by name, not just the run's summary count, so the team lead can see
 * (and undo, via `memory add`) exactly what closed. Beyond
 * `MAX_RESOLVED_KEY_LOG_LINES` the remaining keys collapse into one
 * "... and N more" line rather than flooding the log.
 *
 * @param {string[]} labels  one already-formatted `<agent>/<key>: <reason>` string per entry
 * @returns {string}  `''` when `labels` is empty, otherwise a leading `\n` plus
 *   one `  resolved <label>` line per entry (capped)
 */
export function formatResolvedKeyLines(labels) {
	if (!labels || labels.length === 0) return '';
	const shown = labels.slice(0, MAX_RESOLVED_KEY_LOG_LINES);
	const lines = shown.map((label) => `  resolved ${label}`);
	const omitted = labels.length - shown.length;
	if (omitted > 0) lines.push(`  ... and ${omitted} more`);
	return '\n' + lines.join('\n');
}

// A read-only task query that hangs must not hold a start up.
const GATE_QUERY_TIMEOUT_MS = 5000;

/**
 * The daily trigger time of this hub's own registered task, read live. The task name is
 * the one setup recorded in workspace.config.json (a custom or older name stays as it
 * was), else the per-hub name setup would have registered. The definition must be this
 * hub's: its working directory has to be the hub root, since the older default name is
 * shared by every hub on the machine. Anything else (no task, a query that fails or
 * times out, a definition the parser does not understand) is unreadable, never a guess.
 *
 * @returns {{ time: string, taskName: string }|{ time: null, taskName: string, reason: string }}
 */
function readDailyTime({ hubRoot, fsMod, queryTaskXmlFn }) {
	let taskName = computeNightlyDreamingTaskName(hubRoot);
	try {
		const recorded = JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		)?.nightlyDreaming?.taskName;
		if (typeof recorded === 'string' && recorded) taskName = recorded;
	} catch {
		// no readable config: the per-hub name
	}
	try {
		const parsed = parseDailyTrigger(queryTaskXmlFn({ taskName }));
		if (!parsed.ok) return { time: null, taskName, reason: parsed.reason };
		if (
			!parsed.workingDirectory ||
			!sameWindowsFolder(parsed.workingDirectory, hubRoot)
		) {
			return {
				time: null,
				taskName,
				reason: 'the task belongs to another folder',
			};
		}
		return { time: parsed.time, taskName };
	} catch (err) {
		return { time: null, taskName, reason: `query failed: ${err.message}` };
	}
}

const gateLogName = (hubRoot, now) =>
	path.join(hubRoot, 'logs', `nightly-dreaming-${localDateString(now)}.log`);

/**
 * Entry point of the nightly run. With `gate` on (the Scheduled Task entry point turns
 * it on) a start first takes the run lock and checks that the run is due, so a start
 * that has nothing to do logs one line and exits 0 before `claude` starts and costs no
 * tokens. With `gate` off (the default) it is the plain run, as before.
 *
 * The same rule serves the daily trigger, the logon trigger and the usage-limit retry;
 * see nightly-dreaming-gate.js for why no trigger name is needed. Any failure of the
 * gate itself lets the run go ahead: a missed night is worse than a rare second run.
 *
 * Takes everything `runNightlyDreamingCore` takes, plus:
 * @param {boolean} [opts.gate]       Apply the lock and the due check.
 * @param {boolean} [opts.force]      Skip the due check and the retry check (a manual
 *   run); the lock still applies.
 * @param {boolean} [opts.dryRun]     Take every decision and log it, but do not start the
 *   session (for checking the gate by hand).
 * @param {function} [opts.queryTaskXmlFn]  Injectable `({ taskName }) => xml|null`: reads this
 *   hub's live task definition for the daily trigger's time. Default: a read-only
 *   `schtasks /query` with a short timeout.
 * @param {object}  [opts.lockOptions] Injectable `uptimeFn`, `isPidAliveFn`, `pid`, `tokenFn`.
 * @returns {Promise<{ ok: boolean, exitCode: number, logPath: string, gateSkipped?: string }>}
 */
export async function runNightlyDreamingWithLogging(opts = {}) {
	if (!opts.gate) return runNightlyDreamingCore(opts);
	const {
		hubRoot = process.cwd(),
		fsMod = fs,
		now = () => new Date(),
		force = false,
		dryRun = false,
		queryTaskXmlFn = ({ taskName }) =>
			queryNightlyDreamingTaskXml({
				taskName,
				timeoutMs: GATE_QUERY_TIMEOUT_MS,
			}),
		lockOptions = {},
	} = opts;
	const logPath = gateLogName(hubRoot, now());
	const note = (text) => {
		try {
			fsMod.mkdirSync(path.dirname(logPath), { recursive: true });
			fsMod.appendFileSync(
				logPath,
				`\n[start-gate ${now().toISOString()}] ${text}\n`,
			);
		} catch {
			// The log is a courtesy here; never fail a start over it.
		}
	};
	const skipped = (gateSkipped, text) => {
		note(text);
		return { ok: true, exitCode: 0, logPath, gateSkipped };
	};

	let lock = { acquired: true, token: null, reclaimed: false };
	try {
		lock = acquireNightlyLock({
			hubRoot,
			fsMod,
			nowFn: () => now().getTime(),
			...lockOptions,
		});
	} catch {
		// Run unclaimed.
	}
	if (!lock.acquired) {
		return skipped('already-running', 'already running, skipping');
	}
	try {
		if (lock.reclaimed) note('removed a stale run lock');
		if (!force) {
			const at = now();
			try {
				const retry = pendingUsageLimitRetry(
					readSkipRecord({ hubRoot, fsMod }),
					at,
				);
				if (retry.pending) {
					return skipped(
						'retry-pending',
						`usage-limit retry pending until ${retry.until.toISOString()}, skipping`,
					);
				}
				const last = readLastSuccessfulRun({ hubRoot, fsMod });
				const daily = readDailyTime({ hubRoot, fsMod, queryTaskXmlFn });
				const due = evaluateNightlyDue({
					now: at,
					lastGoodAt: last,
					slotTime: daily.time,
				});
				const ruleText = daily.time
					? `the daily trigger is at ${daily.time}, read from task ${daily.taskName}`
					: `the daily time could not be read (${daily.reason}), so a start is skipped only when a good run began within the last ${NIGHTLY_SLOT_GRACE_MS / 3_600_000} hours`;
				if (!due.due) {
					return skipped(
						'already-ran',
						`already ran, skipping: last good run ${last.toISOString()} is after ${due.cutoff.toISOString()}; ${ruleText}. Run with --force to run anyway`,
					);
				}
				if (due.catchUp) {
					note(
						`catch-up run: last good run ${last ? last.toISOString() : 'none recorded'}` +
							`${due.lateMs === null ? '' : `, started ${Math.round(due.lateMs / 60_000)} min after the ${daily.time} slot`}; ${ruleText}`,
					);
				} else if (!daily.time) {
					note(`due: ${ruleText}`);
				}
			} catch (err) {
				note(`due check failed — ${err.message}; running`);
			}
		}
		if (dryRun) return skipped('dry-run', 'dry run: would start the session');
		return await runNightlyDreamingCore(opts);
	} finally {
		releaseNightlyLock({ hubRoot, fsMod, token: lock.token });
	}
}

// The core of the run; see runNightlyDreamingWithLogging for the gate around it.
/**
 * Runs the exact same `cmd.exe /c claude ...` invocation the Scheduled Task used to
 * call directly, but captures real stdout/stderr to a dated log file first. This
 * closes a real production gap: the Scheduled Task could report exit 0 with
 * `NumberOfMissedRuns: 0` on a real overnight run, yet no consolidation work would
 * happen and there was zero way to see why from outside the process. This function
 * is the Exec action's actual entry point now (see the `isMain` CLI block below) —
 * every future run leaves a real, inspectable artifact under `logs/`, unconditionally,
 * whether the run succeeds, fails, runs past its own limit (the wrapper stops the session
 * and logs `TIMEOUT:`), or is ended where this code cannot write (the task's own limit, a
 * shutdown): that leaves a start line with no finish line, which the next run, the effect
 * check and doctor check 19 report as "previous run did not finish".
 *
 * @param {object} [opts]
 * @param {string} [opts.hubRoot]         Defaults to process.cwd() — correct because the
 *   Scheduled Task's <WorkingDirectory> already sets cwd to the hub root before this
 *   script runs, so no separate argument needs to travel through cmd.exe/XML quoting.
 * @param {string} [opts.prompt]
 * @param {string} [opts.model]
 * @param {string} [opts.permissionMode]
 * @param {number} [opts.childTimeoutMs]  How long the session may run before it is stopped.
 * @param {function} [opts.execFn]  Injectable `spawnSync`-shaped function (it may return a
 *   promise; the default is `runChildWithTimeout`) for testing —
 *   must return `{ stdout, stderr, status, error?, timedOut? }`. Like `spawnSync`, it reports a
 *   non-zero exit or a failed spawn in the result and never throws, so stdout and stderr are
 *   captured identically on every path.
 * @param {object}   [opts.fsMod]   Injectable fs module for testing.
 * @param {function} [opts.now]     Injectable clock (returns a Date) for testing.
 * @param {function} [opts.buildVaultIndexFn]  Injectable `buildVaultIndex`-shaped function
 *   for testing. Defaults to a lazy `await import('./vault-index.js')` — see the file
 *   header comment above for why this is never a static top-level import.
 * @param {function} [opts.verifyFn]  Injectable memory-verify runner, `({ hubRoot, fsMod,
 *   ghRunner }) => verifyMemory-shaped result` (sync or async). Defaults to
 *   `runMemoryVerifyAll`, a lazy import of the memory verify for every agent
 *   (vault-backed tiers only). Runs before the sweep below.
 * @param {function} [opts.ghRunner]  Forwarded to the default verify runner's
 *   `gh` call when `verifyFn` is not given — lets a test or a scratch deploy
 *   supply a fake `gh` without needing the real binary on PATH.
 * @param {function} [opts.sweepFn]  Injectable sweep runner, `({ hubRoot, fsMod }) =>
 *   sweepMemory-shaped result` (sync or async). Defaults to `runForcedMemorySweep`, a lazy
 *   import of the memory sweep (vault-backed tiers only).
 * @param {function} [opts.reviewFn]  Injectable archive-review runner, `({ hubRoot, fsMod, now })
 *   => buildIfDue-shaped result` (sync or async). Defaults to `runArchiveReviewBuild`, a lazy
 *   import of the review module (vault-backed tiers only). Builds the report only when a
 *   review is due, so a session start never has to scan.
 * @param {function} [opts.verifyEffectFn]  Injectable `verifyDreamingEffect`-shaped function
 *   for testing. After a clean (exit 0) `claude -p` run it must confirm consolidation left
 *   evidence on disk; a run that exits 0 but changed nothing is reported as `NO-EFFECT`
 *   with a non-zero exit code.
 * @param {function} [opts.gitFn]  Injectable `git` runner for the activity check's commit
 *   signal, `(args, cwd) => { status, stdout }`.
 * @param {string} [opts.claudeHome]  Claude Code's home folder for the activity check;
 *   default `~/.claude`.
 * @returns {Promise<{ ok: boolean, exitCode: number, logPath: string, noEffect?: boolean, quiet?: boolean }>}
 */
async function runNightlyDreamingCore({
	hubRoot = process.cwd(),
	prompt = NIGHTLY_DREAMING_PROMPT,
	model = NIGHTLY_DREAMING_MODEL,
	permissionMode = NIGHTLY_DREAMING_PERMISSION_MODE,
	execFn = runChildWithTimeout,
	childTimeoutMs = NIGHTLY_DREAMING_CHILD_TIMEOUT_MS,
	fsMod = fs,
	now = () => new Date(),
	buildVaultIndexFn = null,
	verifyFn = null,
	ghRunner = undefined,
	sweepFn = null,
	reviewFn = null,
	verifyEffectFn = verifyDreamingEffect,
	gitFn = undefined,
	claudeHome,
	interruptProc = process,
	scheduleRetryFn = scheduleUsageLimitRetry,
} = {}) {
	const runStartedAt = now();
	const hubType = readHubTypeSafe(hubRoot, fsMod);
	const watched = { hubRoot, hubType, fsMod, claudeHome };
	// Files this run writes itself (the session, sweep, archive review and index). They are
	// recorded with their mtimes so the next night does not read them as new activity.
	// memory-verify is left out on purpose: what it resolves is news for the next session.
	// Only the run's own writes are recorded: a file another process changes while a step
	// runs is still activity next night.
	//   - In-process steps get a file module that records each path they write.
	//   - The session is a separate process, so its writes cannot be seen one by one. It
	//     owns the memory tree (where the dreaming skill writes) and nothing else: a task
	//     file or a Claude Code memory note it is not meant to touch stays activity.
	const runWrites = {};
	const memoryRootForRun = path.resolve(resolveMemoryRootSafe(hubRoot, fsMod));
	const inMemoryTree = (file) =>
		path.resolve(file).startsWith(memoryRootForRun + path.sep);
	const attributeWrites = async (step, owns = null) => {
		const before = snapshotWatched(watched);
		const written = new Set();
		try {
			return await step(recordingFs(fsMod, written));
		} finally {
			const isOwn = owns ?? ((file) => written.has(path.resolve(file)));
			for (const [file, mtimeMs] of Object.entries(snapshotWatched(watched))) {
				if (before[file] !== mtimeMs && isOwn(file)) runWrites[file] = mtimeMs;
			}
		}
	};
	const logDir = path.join(hubRoot, 'logs');
	fsMod.mkdirSync(logDir, { recursive: true });
	const logPath = path.join(
		logDir,
		`nightly-dreaming-${localDateString(now())}.log`,
	);
	const append = (text) => fsMod.appendFileSync(logPath, text);

	// Read before this run's own start line goes in: a newest run with no finish line is a
	// night that was ended where nothing could be written.
	let previousUnfinished = null;
	try {
		previousUnfinished = findUnfinishedRun({ hubRoot, fsMod, now: now() });
	} catch {
		// an unreadable log is no reason to skip the night
	}
	append(`\n=== nightly-dreaming run started ${now().toISOString()} ===\n`);
	append(
		`cwd: ${hubRoot}\nmodel: ${model}\npermission-mode: ${permissionMode}\n\n`,
	);
	const previousUnfinishedText = previousUnfinished
		? `${PREVIOUS_RUN_UNFINISHED_MARKER}: the run started ${previousUnfinished.startedAt} (${previousUnfinished.logFile}) has no finish line, so it was ended outside this script (the task's time limit, a shutdown, a logoff or a crash)`
		: null;
	if (previousUnfinishedText) append(`${previousUnfinishedText}\n\n`);

	// Activity check. A night with nothing new since the last clean run starts no Claude
	// session: the sweep and index below still run (script-only), and the run exits 0. No
	// recorded last run, or a check that fails, means the session runs as before.
	let quiet = false;
	const last = readNightlyState({ hubRoot, fsMod });
	const lastRun = last?.at;
	if (lastRun) {
		try {
			const activity =
				last.verifyResolved > 0
					? {
							active: true,
							reason: `memory-verify resolved ${last.verifyResolved} entries in the last run`,
						}
					: await detectActivitySince({
							hubRoot,
							since: lastRun,
							ignore: last.runWrites,
							claudeHome,
							now: now(),
							fsMod,
							...(gitFn ? { gitFn } : {}),
						});
			if (activity.active) {
				append(`activity-check: ${activity.reason}\n\n`);
			} else {
				quiet = true;
			}
		} catch (err) {
			append(
				`activity-check: failed — ${err.message}; running the session\n\n`,
			);
		}
	} else {
		append(
			'activity-check: no earlier successful run recorded; running the session\n\n',
		);
	}

	let result;
	if (quiet) {
		append(
			`${QUIET_NIGHT_MARKER} no activity since ${lastRun.toISOString()}, nothing to consolidate\n`,
		);
		result = { status: 0, stdout: '', stderr: '' };
	} else {
		let child = null;
		const stopInterruptLog = installInterruptLog({
			append,
			now,
			getChild: () => child,
			proc: interruptProc,
		});
		try {
			result = await attributeWrites(
				() =>
					execFn(
						'cmd.exe',
						[
							'/c',
							'claude',
							'-p',
							prompt,
							'--model',
							model,
							'--permission-mode',
							permissionMode,
						],
						{
							cwd: hubRoot,
							encoding: 'utf-8',
							maxBuffer: 10 * 1024 * 1024,
							timeout: childTimeoutMs,
							onSpawn: (c) => {
								child = c;
							},
						},
					),
				inMemoryTree,
			);
		} finally {
			stopInterruptLog();
		}
	}
	// Append stdout and stderr unconditionally — both are captured on every outcome,
	// not only when the process exits non-zero. This is the real fix: the prior
	// execFileSync-based implementation only appended stderr inside the catch block
	// reached on a thrown/non-zero exit, silently discarding it on a clean exit 0.
	append(result.stdout ?? '');
	append(result.stderr ?? '');
	// A session that ran past its limit was stopped by this wrapper (real spawnSync reports
	// the same stop as an ETIMEDOUT error). Say so in a line the doctor reads.
	const timedOut =
		result.timedOut === true || result.error?.code === 'ETIMEDOUT';
	if (timedOut) {
		append(
			`\n${TIMEOUT_MARKER} claude did not finish within ${Math.round(childTimeoutMs / 60_000)} minutes and was stopped by the run; the Scheduled Task's own limit is ${NIGHTLY_DREAMING_TASK_TIME_LIMIT}\n`,
		);
	} else if (result.error) {
		append(`[nightly-dreaming-runner] error: ${result.error.message}\n`);
	}

	// Memory verify, for every agent, in code and before the sweep below. Resolves an
	// open entry whose `pr:`/`issue:` refs are all merged or closed, so closed work does
	// not sit open until someone notices it in the stale pile. A failing or offline `gh`
	// is reported by verifyMemory itself (ghAvailable: false) rather than thrown, and
	// either way a verify failure is logged and never fails the dreaming run.
	let verifyResolved = 0;
	try {
		const runVerify = verifyFn ?? runMemoryVerifyAll;
		const verify = await runVerify({ hubRoot, fsMod, ghRunner });
		verifyResolved = verify?.resolved?.length ?? 0;
		if (verify?.skipped === 'not-vault-tier') {
			append(`
memory-verify: skipped (${verify.reason})
`);
		} else if (verify?.ok) {
			const keyLines = formatResolvedKeyLines(
				(verify.resolved ?? []).map(
					(r) => `${r.agent}/${r.key}: ${(r.refs ?? []).join(', ')}`,
				),
			);
			append(`
memory-verify: ${verify.summary}${keyLines}
`);
		} else {
			append(
				`
memory-verify: failed — ${verify?.error ?? 'unknown error'}${verify?.summary ? ` (${verify.summary})` : ''}
`,
			);
		}
	} catch (err) {
		append(`
memory-verify: failed — ${err.message}
`);
	}

	// Final forced memory sweep, in code. The dreaming skill asks the cold session to run
	// it as a prose step; that session consolidates first and sweeps while entries it just
	// resolved are still younger than hotToWarmHours, so nothing ages out. Running it here,
	// after the session has exited, is the guaranteed run. It runs before the vault index
	// refresh so the index sees the moved files. A sweep failure is logged and never
	// fails the dreaming run.
	try {
		const runSweep = sweepFn ?? runForcedMemorySweep;
		const sweep = await attributeWrites((ownFs) =>
			runSweep({ hubRoot, fsMod: ownFs }),
		);
		if (sweep?.skipped === 'not-vault-tier') {
			append(`
memory-sweep: skipped (${sweep.reason})
`);
		} else if (sweep?.ok) {
			const keyLines = formatResolvedKeyLines(
				(sweep.expired ?? []).map(
					(e) => `${e.agent}/${e.key}: valid_until ${e.valid_until} expired`,
				),
			);
			append(`
memory-sweep: ${sweep.summary}${keyLines}
`);
		} else {
			append(
				`
memory-sweep: failed — ${sweep?.error ?? 'unknown error'}${sweep?.summary ? ` (${sweep.summary})` : ''}
`,
			);
		}
	} catch (err) {
		append(`
memory-sweep: failed — ${err.message}
`);
	}

	// Monthly archive review: build the candidate report when a review is due, so a
	// session start only reads it. A failure is logged and never fails the run.
	try {
		const runReview = reviewFn ?? runArchiveReviewBuild;
		const review = await attributeWrites((ownFs) =>
			runReview({ hubRoot, fsMod: ownFs, now: now() }),
		);
		if (review?.skipped === 'not-vault-tier') {
			append(`
archive-review: skipped (${review.reason})
`);
		} else if (review?.skipped) {
			append(`
archive-review: skipped (${review.skipped})
`);
		} else if (review?.ok) {
			append(`
archive-review: built ${review.reportFile} (${review.items.length} item(s), ${review.open} open)
`);
		} else {
			append(`
archive-review: failed — ${review?.error ?? 'unknown error'}
`);
		}
	} catch (err) {
		append(`
archive-review: failed — ${err.message}
`);
	}

	// Guaranteed post-session vault index refresh — runs unconditionally after the
	// `claude -p` subprocess above has fully exited (spawnSync blocks until then), so
	// every memory/archive write from the whole session — including any subagent
	// dispatches the cold session made internally — is already on disk before this
	// scans the vault. This closes two real gaps found via direct log evidence (see
	// the PR description): the dreaming skill's own step 10 is a prose instruction to
	// a cold session with no code-level enforcement, and real nightly logs show it is
	// unreliable both in ordering (a run can report a stale zero-change scan despite
	// claiming fresh archives moments earlier) and in occurrence (it can be silently
	// dropped entirely once the session runs low on time/token budget). Invoking the
	// scan directly from code, after the entire external process has exited, removes
	// both failure modes — it no longer depends on the cold session choosing to run
	// it, or on when within its own turn it chose to.
	const vaultDir = path.join(hubRoot, 'vault');
	if (fsMod.existsSync(vaultDir)) {
		try {
			const resolveBuildVaultIndex =
				buildVaultIndexFn ?? (await import('./vault-index.js')).buildVaultIndex;
			const stats = await attributeWrites((ownFs) =>
				resolveBuildVaultIndex({ vaultRoot: vaultDir, fsMod: ownFs }),
			);
			append(
				`\nvault-index: created ${stats.created}, updated ${stats.updated}, unchanged ${stats.unchanged}` +
					(stats.errors?.length
						? `, errors ${stats.errors.length}:\n  ${stats.errors.join('\n  ')}`
						: '') +
					'\n',
			);
		} catch (err) {
			append(`\nvault-index: failed — ${err.message}\n`);
		}
		// Obsidian is usually closed at night: let the tier's plugins do the
		// housekeeping that was skipped while it was open.
		try {
			const plugins = await import('./cli-plugins.js');
			const lines = await attributeWrites(async (ownFs) =>
				plugins.runAfterNightlyHooks(await plugins.loadCliPlugins(), {
					hubRoot,
					fsMod: ownFs,
				}),
			);
			for (const line of lines) append(`\n${line}\n`);
		} catch {
			// No plugin support in this hub: nothing to do.
		}
	} else {
		append(
			'\nvault-index: skipped (no vault/ directory found — free-tier hub)\n',
		);
	}

	let exitCode =
		typeof result.status === 'number' && !timedOut ? result.status : 1;
	let noEffect = false;
	// A usage or rate limit stop is a recorded skip, exit 0. Before this the
	// stop surfaced as claude's own non-zero status (line above) or as NO-EFFECT, and the
	// Scheduled Task showed an unexplained failure.
	const limit =
		quiet || timedOut
			? null
			: detectUsageLimit({
					stdout: result.stdout,
					stderr: result.stderr,
					status: result.status,
					now: now(),
				});
	if (limit) {
		exitCode = 0;
		append(
			`\n${USAGE_LIMIT_SKIP_MARKER}${limit.resetAt ? ` until ${limit.resetAt.toISOString()}` : ''}` +
				`${limit.message ? ` (${limit.message})` : ''}\n`,
		);
		try {
			append(
				`${recordUsageLimitSkip({ hubRoot, fsMod, now: now(), limit, scheduleRetryFn })}\n`,
			);
		} catch (err) {
			append(`retry: not scheduled — ${err.message}\n`);
		}
		append('effect-check: skipped (usage limit)\n');
	} else if (exitCode === 0) {
		// Exit 0 only says the `claude` process ended cleanly, not that it consolidated
		// anything (a conversational reply exits 0 too). Confirm the archive snapshot the
		// dreaming skill writes before compacting actually landed on disk.
		const effect = verifyEffectFn({
			hubRoot,
			runStartedAt,
			runFinishedAt: now(),
			fsMod,
			quietNight: quiet,
			sessionOutput: result.stdout ?? '',
		});
		if (effect.ok) {
			append(`\neffect-check: ok — ${effect.detail}\n`);
		} else {
			noEffect = true;
			exitCode = NIGHTLY_DREAMING_NO_EFFECT_EXIT_CODE;
			append(
				`\nNO-EFFECT: claude exited 0 but consolidation left no evidence — ${effect.detail}` +
					`${previousUnfinishedText ? `; ${previousUnfinishedText}` : ''}\n`,
			);
		}
	} else {
		append('\neffect-check: skipped (claude did not exit 0)\n');
	}
	const finishedAt = now();
	append(
		`\n=== nightly-dreaming run finished ${finishedAt.toISOString()} (exit ${exitCode}) ===\n`,
	);
	if (exitCode === 0 && !limit) {
		clearSkipRecord({ hubRoot, fsMod });
		// Recorded last. The stamp is the run's start: an edit made while the run worked
		// is newer than it, so the next night sees it. The run's own writes are listed.
		try {
			writeNightlyState({
				hubRoot,
				state: {
					at: runStartedAt,
					outcome: quiet ? 'quiet' : 'consolidated',
					runWrites,
					verifyResolved,
				},
				fsMod,
			});
		} catch (err) {
			append(`last-run record: failed — ${err.message}\n`);
		}
	}
	return {
		ok: exitCode === 0,
		exitCode,
		logPath,
		...(noEffect ? { noEffect } : {}),
		...(quiet ? { quiet } : {}),
		...(limit
			? {
					skipped: 'usage limit',
					...(limit.resetAt ? { resetAt: limit.resetAt } : {}),
				}
			: {}),
	};
}

/**
 * Register the one retry after a usage-limit skip: a self-removing one-shot Scheduled
 * Task (`<task name>-retry`) running this same module once, just after the reset.
 * Stands in for a logon catch-up path, which does not exist yet.
 *
 * @returns {{ ok: boolean, error?: string }}
 */
export function scheduleUsageLimitRetry({ hubRoot, at, execFn, fsMod }) {
	const end = new Date(at.getTime() + RETRY_WINDOW_MS);
	const hhmm = (d) =>
		`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	return registerNightlyDreamingTask({
		hubRoot,
		taskName: `${computeNightlyDreamingTaskName(hubRoot)}-retry`,
		time: hhmm(at),
		startDate: localDateString(at),
		oneShot: true,
		endBoundary: `${localDateString(end)}T${hhmm(end)}:00`,
		...(execFn ? { execFn } : {}),
		...(fsMod ? { fsMod } : {}),
	});
}

/**
 * Record a usage-limit skip and schedule the single retry. Never more than one retry
 * per night: a skip that is itself the retry (or a later run inside the same 24 hours
 * of an earlier skip) records and stops. Returns the log line.
 */
function recordUsageLimitSkip({ hubRoot, fsMod, now, limit, scheduleRetryFn }) {
	const prior = readSkipRecord({ hubRoot, fsMod });
	const isRetry =
		prior?.retryScheduled === true &&
		now.getTime() - Date.parse(prior.firstSkipAt) < RETRY_WINDOW_MS;
	let retryAt = null;
	let line;
	if (isRetry) {
		line = 'retry: not scheduled — this run was already the retry for tonight';
	} else {
		const base =
			limit.resetAt ?? new Date(now.getTime() + UNKNOWN_RESET_WAIT_MS);
		retryAt = new Date(
			Math.max(base.getTime(), now.getTime()) + RETRY_SLACK_MS,
		);
		const res = scheduleRetryFn({ hubRoot, at: retryAt, fsMod });
		if (res?.ok) {
			line = `retry: scheduled once for ${retryAt.toISOString()}`;
		} else {
			retryAt = null;
			line = `retry: not scheduled — ${res?.error ?? 'unknown error'}; the next scheduled slot runs as normal`;
		}
	}
	fsMod.writeFileSync(
		nightlyDreamingSkipPath(hubRoot),
		`${JSON.stringify(
			{
				firstSkipAt: isRetry ? prior.firstSkipAt : now.toISOString(),
				skippedAt: now.toISOString(),
				resetAt: limit.resetAt ? limit.resetAt.toISOString() : null,
				retryScheduled: isRetry ? true : retryAt !== null,
				retryAt: retryAt ? retryAt.toISOString() : (prior?.retryAt ?? null),
			},
			null,
			2,
		)}\n`,
	);
	return line;
}

/**
 * Run the memory sweep with `force`, as `memory sweep --force` does. The memory modules
 * ship to vault-backed tiers only, so they are imported lazily (see the header comment).
 */
async function runForcedMemorySweep({ hubRoot, fsMod }) {
	const [
		{ resolveMemoryPaths },
		{
			resolveArchiveLifecycleConfig,
			resolveRetirementConfig,
			resolveSweepConfig,
		},
		{ sweepMemory },
	] = await Promise.all([
		import('./memory-paths.js'),
		import('./memory-config.js'),
		import('./memory-sweep.js'),
	]);
	const paths = resolveMemoryPaths({ hubRoot, fsMod });
	if (!paths.ok) return { skipped: 'not-vault-tier', reason: paths.error };
	const settings = resolveSweepConfig({ hubRoot, fsMod });
	if (!settings.ok) return settings;
	const archive = resolveArchiveLifecycleConfig({ hubRoot, fsMod });
	if (!archive.ok) return archive;
	const cold = resolveRetirementConfig({ hubRoot, fsMod });
	if (!cold.ok) return cold;
	return sweepMemory({
		paths,
		config: settings.config,
		retirement: { ...cold.retirement, archiveConfig: archive.config },
		force: true,
		fsMod,
	});
}

/**
 * Build the archive review report when a review is due. The memory modules ship to
 * vault-backed tiers only, so they are imported lazily (see the header comment).
 */
async function runArchiveReviewBuild({ hubRoot, fsMod, now }) {
	const [{ resolveMemoryPaths }, { resolveArchiveLifecycleConfig }, review] =
		await Promise.all([
			import('./memory-paths.js'),
			import('./memory-config.js'),
			import('./memory-review.js'),
		]);
	const paths = resolveMemoryPaths({ hubRoot, fsMod });
	if (!paths.ok) return { skipped: 'not-vault-tier', reason: paths.error };
	const settings = resolveArchiveLifecycleConfig({ hubRoot, fsMod });
	if (!settings.ok) return settings;
	return review.buildIfDue({ paths, now, config: settings.config, fsMod });
}

/**
 * Run memory verify for every agent, as `memory verify` (no agent argument) does. The
 * memory modules ship to vault-backed tiers only, so they are imported lazily (see the
 * header comment). `ghRunner`, when given, is forwarded to `verifyMemory` in place of
 * the real `gh` binary — a failing or offline `gh` is reported by `verifyMemory` itself
 * rather than thrown.
 */
async function runMemoryVerifyAll({ hubRoot, fsMod, ghRunner }) {
	const [{ resolveMemoryPaths }, { verifyMemory }] = await Promise.all([
		import('./memory-paths.js'),
		import('./memory-verify.js'),
	]);
	const paths = resolveMemoryPaths({ hubRoot, fsMod });
	if (!paths.ok) return { skipped: 'not-vault-tier', reason: paths.error };
	return verifyMemory({ paths, fsMod, ...(ghRunner ? { ghRunner } : {}) });
}

function resolveMemoryRootSafe(hubRoot, fsMod) {
	try {
		return resolveMemoryRootForHub(hubRoot, { fsMod });
	} catch {
		// Unreadable/absent workspace.config.json (or a minimal fs stub): fall back to the
		// free-tier default, matching resolveMemoryRoot()'s behaviour for an unset hubType.
		return resolveMemoryRoot(hubRoot, undefined);
	}
}

/**
 * Confirm a nightly dreaming run actually consolidated memory, or correctly found
 * nothing to consolidate.
 *
 * Success is any of:
 *   - a dated archive snapshot `<agent>-YYYY-MM-DD.md` dated the run's start date, its
 *     finish date (a run crossing midnight), or the day before the start (the day the
 *     run covers, as the dreaming skill dates it) at the tier-correct archive
 *     path, written at or after the run started -- a snapshot left by an earlier manual
 *     run the same day does not count;
 *   - a quiet night (`quietNight`): the run saw no activity and started no session;
 *   - every agent in `agents` either wrote such a snapshot or has the line
 *     `<agent>: nothing to consolidate` in the session output.
 * A run with activity that wrote no snapshot and gave no acknowledgement fails.
 * The dreaming skill does not define a `lastConsolidation` field, so it is not
 * required as evidence.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {Date}   opts.runStartedAt
 * @param {Date}   [opts.runFinishedAt]
 * @param {string} [opts.agent]
 * @param {string[]} [opts.agents]  Agents that must be accounted for when the primary
 *   agent wrote no snapshot. Defaults to the agents with a memory folder and a profile, else `[agent]`.
 * @param {boolean} [opts.quietNight]
 * @param {string} [opts.sessionOutput]  stdout of the Claude session.
 * @param {object} [opts.fsMod]
 * @returns {{ ok: boolean, detail: string, archivePath?: string, quiet?: boolean }}
 */
export function verifyDreamingEffect({
	hubRoot,
	runStartedAt,
	runFinishedAt = runStartedAt,
	agent = 'architect',
	agents,
	quietNight = false,
	sessionOutput = '',
	fsMod = fs,
}) {
	if (quietNight) {
		return {
			ok: true,
			quiet: true,
			detail: 'quiet night: no activity, no session started',
		};
	}
	const memoryRoot = resolveMemoryRootSafe(hubRoot, fsMod);
	// The dreaming skill dates a snapshot for the day it covers, so a run just after
	// midnight writes the day before. The mtime check below still rejects any file
	// written before this run started, so an older snapshot never counts.
	const dayBeforeStart = new Date(
		runStartedAt.getFullYear(),
		runStartedAt.getMonth(),
		runStartedAt.getDate() - 1,
	);
	const dates = [
		...new Set([
			localDateString(runStartedAt),
			localDateString(runFinishedAt),
			localDateString(dayBeforeStart),
		]),
	];
	const startMs = runStartedAt.getTime();

	const snapshotThisRun = (who) => {
		const problems = [];
		for (const date of dates) {
			// Per-agent folder first, then the flat archive of a hub not yet migrated.
			const candidates = archiveSnapshotDirs(memoryRoot, who).map((dir) =>
				path.join(dir, `${who}-${date}.md`),
			);
			let archivePath;
			let mtimeMs;
			for (const candidate of candidates) {
				try {
					mtimeMs = fsMod.statSync(candidate).mtimeMs;
					archivePath = candidate;
					break;
				} catch {
					// try the next layout
				}
			}
			if (archivePath === undefined) {
				problems.push(`${candidates.join(' or ')} does not exist`);
				continue;
			}
			if (typeof mtimeMs !== 'number' || mtimeMs < startMs) {
				problems.push(`${archivePath} predates this run (not written by it)`);
				continue;
			}
			return { archivePath, problems };
		}
		return { archivePath: undefined, problems };
	};

	const primary = snapshotThisRun(agent);
	if (primary.archivePath) {
		return {
			ok: true,
			detail: `archive snapshot ${primary.archivePath} written this run`,
			archivePath: primary.archivePath,
		};
	}

	const everyone = agents ?? discoverMemoryAgents(hubRoot, memoryRoot, fsMod);
	const unaccounted = [];
	for (const who of new Set([agent, ...everyone])) {
		if (snapshotThisRun(who).archivePath) continue;
		if (hasQuietAck(String(sessionOutput), who)) continue;
		unaccounted.push(who);
	}
	if (unaccounted.length === 0) {
		return {
			ok: true,
			quiet: true,
			detail: `${QUIET_NIGHT_MARKER} no snapshot needed: every agent wrote one or acknowledged nothing to consolidate`,
		};
	}
	return {
		ok: false,
		detail:
			`${primary.problems.join('; ')}; no "<agent>: ${QUIET_ACK_SUFFIX}" ` +
			`acknowledgement from: ${unaccounted.join(', ')}`,
	};
}

/**
 * Queries the live registered task's last-run outcome directly from `schtasks`, so a
 * monitoring/doctor check can compare "task reports success" against "memory archive
 * actually advanced" without trusting either signal alone.
 *
 * @param {object} [opts]
 * @param {string} [opts.taskName]
 * @param {function} [opts.execFn]
 * @returns {{ lastRunTime: string|null, lastResult: number|null }}
 */
export function getNightlyDreamingTaskRuntimeInfo({
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	execFn = execFileSync,
} = {}) {
	try {
		const raw = execFn(
			'schtasks',
			['/query', '/tn', taskName, '/fo', 'LIST', '/v'],
			{
				stdio: 'pipe',
				encoding: 'utf-8',
				timeout: PROBE_TIMEOUT_MS,
			},
		).toString();
		const lastRunMatch = /Last Run Time:\s*(.+)/i.exec(raw);
		const lastResultMatch = /Last Result:\s*(\d+)/i.exec(raw);
		return {
			lastRunTime: lastRunMatch ? lastRunMatch[1].trim() : null,
			lastResult: lastResultMatch ? Number(lastResultMatch[1]) : null,
		};
	} catch {
		return { lastRunTime: null, lastResult: null };
	}
}

/**
 * Finds the most recent dated archive snapshot for an agent under the tier-correct
 * archive directory (`memory/archive/` on free tiers, `vault/Memory/archive/` on
 * vault-backed tiers — resolved by memory-root.js), e.g. `architect-2026-07-30.md`, in `archive/<agent>/` or the older flat `archive/`. Returns the YYYY-MM-DD date string of the newest
 * one found, or null if none exist. Used to detect a known regression pattern: the
 * Scheduled Task reporting success while the dreaming skill's own archive-before-
 * compact step never actually ran.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {string} [opts.agent]
 * @param {string} [opts.hubType]  When omitted, read from the hub's workspace.config.json.
 * @param {object} [opts.fsMod]
 * @returns {string|null}
 */
export function findMostRecentArchiveDate({
	hubRoot,
	agent = 'architect',
	hubType,
	fsMod = fs,
}) {
	const memoryRoot =
		hubType === undefined
			? resolveMemoryRootSafe(hubRoot, fsMod)
			: resolveMemoryRoot(hubRoot, hubType);
	const pattern = new RegExp(`^${agent}-(\\d{4}-\\d{2}-\\d{2})\\.md$`);
	const dates = [];
	for (const archiveDir of archiveSnapshotDirs(memoryRoot, agent)) {
		let files;
		try {
			files = fsMod.readdirSync(archiveDir);
		} catch {
			continue;
		}
		for (const f of files) {
			const m = pattern.exec(f);
			if (m) dates.push(m[1]);
		}
	}
	dates.sort();
	return dates.length ? dates[dates.length - 1] : null;
}

// ── CLI entry point ──────────────────────────────────────────────────────────────
// Invoked by the registered Scheduled Task (see buildNightlyDreamingTaskXml above) as:
//   node <hubRoot>\pipelines\deploy\lib\nightly-dreaming.js "<prompt>" <model> <permissionMode>
// Also runnable manually for a real, faithful repro of the exact registered command
// without needing to reconstruct the cmd.exe invocation by hand.
const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
	// `--force` (a manual run) skips the due check; `--dry-run` takes the decisions and
	// starts nothing. Both may sit anywhere in the arguments.
	const cliArgs = process.argv
		.slice(2)
		.filter((a) => a !== '--force' && a !== '--dry-run');
	const [promptArg, modelArg, permissionModeArg] = cliArgs;
	const result = await runNightlyDreamingWithLogging({
		hubRoot: process.cwd(),
		gate: true,
		force: process.argv.includes('--force'),
		dryRun: process.argv.includes('--dry-run'),
		prompt: promptArg || NIGHTLY_DREAMING_PROMPT,
		model: modelArg || NIGHTLY_DREAMING_MODEL,
		permissionMode: permissionModeArg || NIGHTLY_DREAMING_PERMISSION_MODE,
	});
	process.stdout.write(
		`nightly-dreaming: exit ${result.exitCode}${result.gateSkipped ? ` (${result.gateSkipped})` : ''}, log: ${result.logPath}\n`,
	);
	process.exit(result.exitCode);
}
