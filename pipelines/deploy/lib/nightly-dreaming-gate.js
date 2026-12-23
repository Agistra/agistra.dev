/**
 * Start gate for the nightly dreaming run: decides, before `claude` starts and at no
 * token cost, whether a start should run, and keeps two starts from overlapping.
 *
 * Task Scheduler passes no trigger name, so the run cannot ask "was I the daily
 * trigger or the logon trigger?". It does not need to. One rule serves every start (the
 * daily trigger, the logon trigger and the usage-limit retry): the nightly run is due
 * unless a good run already started since the cut-off of the latest daily slot. The
 * cut-off is the slot time minus a grace period, so a run that began a little before
 * the slot (a logon at 01:30 for a 02:00 task) still counts for it.
 *
 * The slot time is the daily trigger's own time, read from the hub's registered task
 * when the run starts (the user can move it in Task Scheduler at any time, so it is
 * never stored). When it cannot be read, a fallback that cannot skip a daily start
 * applies: skip only when a good run started within the grace period.
 *
 * Why not "skip when the last good run is under 20 hours old": a logon catch-up that
 * ran at 09:00 would make the 02:00 trigger 17 hours later skip, and a catch-up every
 * morning would then make it skip every night.
 *
 * The lock follows the pattern of the qmd re-check marker (qmd-lifecycle.js): created
 * with the exclusive flag, so of two starts at the same moment exactly one wins, and a
 * stale one never blocks for good.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/** Time before the nightly slot during which a good run still counts for that slot. */
export const NIGHTLY_SLOT_GRACE_MS = 4 * 3_600_000;
/** A run that starts this long after the slot is labelled a catch-up run in the log. */
export const NIGHTLY_CATCH_UP_AFTER_MS = 30 * 60_000;
/** A stamp this far ahead of the clock is not trusted as a recent run. */
const STAMP_FUTURE_SLACK_MS = 5 * 60_000;

export const NIGHTLY_LOCK_FILE = 'nightly-dreaming.lock';
/**
 * The run limits live here, not in nightly-dreaming.js, because that file imports this
 * one and the lock's stale age is derived from them.
 *
 * How long the claude session may run before the wrapper stops it.
 */
export const NIGHTLY_DREAMING_CHILD_TIMEOUT_MS = 2 * 3_600_000;
/** What the wrapper still does after the session: the final memory sweep and the index. */
export const NIGHTLY_DREAMING_POST_RUN_ALLOWANCE_MS = 30 * 60_000;
/** The Scheduled Task's own limit, above the session limit plus the post-run steps. */
export const NIGHTLY_DREAMING_TASK_TIME_LIMIT_MS = 3 * 3_600_000;
/** Slack past the task limit before a lock held by a live process counts as stale. */
export const NIGHTLY_LOCK_STALE_MARGIN_MS = 5 * 60_000;
/**
 * A lock older than the longest a run can last (the task's hard kill) plus a margin is
 * stale, even when its pid is alive: that pid was reused by another program. A live run
 * keeps its lock for its whole run.
 */
export const NIGHTLY_LOCK_MAX_AGE_MS =
	NIGHTLY_DREAMING_TASK_TIME_LIMIT_MS + NIGHTLY_LOCK_STALE_MARGIN_MS;
/** A lock that cannot be read counts as stale once it is older than this. */
export const NIGHTLY_LOCK_UNREADABLE_GRACE_MS = 10_000;
const BOOT_TOLERANCE_MS = 2 * 60_000;

/** Absolute path of the run lock. */
export function nightlyDreamingLockPath(hubRoot) {
	return path.join(hubRoot, 'logs', NIGHTLY_LOCK_FILE);
}

/**
 * How far past `now` a slot may lie and still count as the current one. The local-time
 * arithmetic can put a slot an hour out on a daylight-saving day (a repeated hour picks
 * the later occurrence). Taking the later slot only moves the cut-off later, which makes
 * the run more likely, never less, so this errs towards running.
 */
export const NIGHTLY_SLOT_TOLERANCE_MS = 90 * 60_000;

/**
 * The latest slot of a daily trigger at `slotTime` that is not more than the tolerance
 * after `now`, as a Date in local time.
 *
 * @param {Date} now
 * @param {string} slotTime  Local HH:MM.
 */
export function mostRecentSlot(
	now,
	slotTime,
	toleranceMs = NIGHTLY_SLOT_TOLERANCE_MS,
) {
	const [h, m] = String(slotTime).split(':').map(Number);
	let best = null;
	for (const offset of [-1, 0, 1]) {
		const slot = new Date(now);
		slot.setDate(slot.getDate() + offset);
		slot.setHours(h, m, 0, 0);
		if (slot.getTime() > now.getTime() + toleranceMs) continue;
		if (!best || slot.getTime() > best.getTime()) best = slot;
	}
	return best;
}

/**
 * Whether the nightly run is due now.
 *
 * With a `slotTime` the run is due unless the last good run started at or after the
 * latest slot's cut-off. With `slotTime` null (the daily time could not be read) it is
 * due unless the last good run started within the grace period. The second rule can
 * never skip a daily start: the previous daily start is a day earlier.
 *
 * @param {object} opts
 * @param {Date} opts.now
 * @param {Date|null} opts.lastGoodAt  Start of the last good run (the stamp), or null.
 * @param {string|null} opts.slotTime  Local HH:MM of the daily trigger, or null.
 * @param {number} [opts.graceMs]
 * @returns {{ due: boolean, catchUp: boolean, rule: 'slot'|'recent', cutoff: Date, slot: Date|null, lateMs: number|null }}
 */
export function evaluateNightlyDue({
	now,
	lastGoodAt,
	slotTime,
	graceMs = NIGHTLY_SLOT_GRACE_MS,
}) {
	const usable =
		lastGoodAt instanceof Date &&
		!Number.isNaN(lastGoodAt.getTime()) &&
		lastGoodAt.getTime() <= now.getTime() + STAMP_FUTURE_SLACK_MS;
	const slot = slotTime ? mostRecentSlot(now, slotTime) : null;
	const cutoff = new Date((slot ?? now).getTime() - graceMs);
	const fresh = usable && lastGoodAt.getTime() >= cutoff.getTime();
	const lateMs = slot ? now.getTime() - slot.getTime() : null;
	// Without the slot, "a catch-up" is a start more than a day after the last good run.
	const catchUp = fresh
		? false
		: slot
			? lateMs >= NIGHTLY_CATCH_UP_AFTER_MS
			: !usable || now.getTime() - lastGoodAt.getTime() > 26 * 3_600_000;
	return {
		due: !fresh,
		catchUp,
		rule: slot ? 'slot' : 'recent',
		slot,
		cutoff,
		lateMs,
	};
}

const unxml = (v) =>
	String(v)
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&');

/**
 * Read the daily trigger of a registered task definition (the XML `schtasks /query /xml`
 * prints). Readable only with exactly one calendar trigger whose start is a plain local
 * time (no offset), so a definition it does not understand never yields a wrong time.
 *
 * @param {string|null} xml
 * @returns {{ ok: true, time: string, hasLogonTrigger: boolean, workingDirectory: string|null }
 *   | { ok: false, reason: string }}
 */
export function parseDailyTrigger(xml) {
	if (typeof xml !== 'string' || xml.trim() === '') {
		return { ok: false, reason: 'no task definition' };
	}
	const triggers =
		xml.match(/<CalendarTrigger>[\s\S]*?<\/CalendarTrigger>/g) ?? [];
	if (triggers.length === 0) return { ok: false, reason: 'no daily trigger' };
	if (triggers.length > 1) {
		return { ok: false, reason: 'several daily triggers' };
	}
	const start = /<StartBoundary>([^<]*)<\/StartBoundary>/.exec(triggers[0]);
	const m = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}):\d{2}$/.exec(
		start?.[1]?.trim() ?? '',
	);
	if (!m) return { ok: false, reason: 'unexpected trigger start time' };
	const [h, min] = m[1].split(':').map(Number);
	if (h > 23 || min > 59)
		return { ok: false, reason: 'unexpected trigger start time' };
	const wd = /<WorkingDirectory>([^<]*)<\/WorkingDirectory>/.exec(xml);
	return {
		ok: true,
		time: m[1],
		hasLogonTrigger: xml.includes('<LogonTrigger>'),
		workingDirectory: wd ? unxml(wd[1]).trim() : null,
	};
}

/** Whether two Windows folder paths name the same folder (case and slash style aside). */
export function sameWindowsFolder(a, b) {
	const norm = (p) =>
		path.win32
			.normalize(String(p))
			.replace(/[\\/]+$/, '')
			.toLowerCase();
	return norm(a) === norm(b);
}

/**
 * Whether a usage-limit retry is still ahead: the limit is known to last until a future
 * time, or the one scheduled retry has not come due yet. A start before then does not
 * run, so a catch-up and the retry never both start a session. A retry that came due and
 * never ran (the machine was off, the task expired) no longer holds anything back.
 *
 * @param {{ retryAt?: string|null, resetAt?: string|null, retryScheduled?: boolean }|null} skipRecord
 * @param {Date} now
 * @returns {{ pending: boolean, until?: Date }}
 */
export function pendingUsageLimitRetry(skipRecord, now) {
	if (!skipRecord) return { pending: false };
	const times = [
		skipRecord.retryScheduled === true ? skipRecord.retryAt : null,
		skipRecord.resetAt,
	]
		.map((v) => (v ? Date.parse(v) : NaN))
		.filter((t) => !Number.isNaN(t) && t > now.getTime());
	if (times.length === 0) return { pending: false };
	return { pending: true, until: new Date(Math.max(...times)) };
}

function defaultIsPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === 'EPERM';
	}
}

function bootTimeMs(nowMs, uptimeFn) {
	return nowMs - uptimeFn() * 1000;
}

function readLock(lockPath, fsMod) {
	try {
		return JSON.parse(fsMod.readFileSync(lockPath, 'utf-8'));
	} catch {
		return null;
	}
}

/**
 * Whether the lock on disk belongs to a run that is still going. Stale when it names a
 * pid that is gone, was written before the last boot, is older than a run can last (this
 * also catches a pid another program reused), comes from a clock ahead of ours, or
 * cannot be read and is not brand new.
 */
function lockIsLive({
	lockPath,
	fsMod,
	nowMs,
	uptimeFn,
	isPidAliveFn,
	maxAgeMs,
}) {
	const lock = readLock(lockPath, fsMod);
	if (
		!lock ||
		!Number.isInteger(lock.pid) ||
		!Number.isFinite(lock.startedAt)
	) {
		let mtimeMs;
		try {
			mtimeMs = fsMod.statSync(lockPath).mtimeMs;
		} catch {
			return false;
		}
		// A lock being written right now is briefly empty.
		return Math.abs(nowMs - mtimeMs) < NIGHTLY_LOCK_UNREADABLE_GRACE_MS;
	}
	const age = nowMs - lock.startedAt;
	if (age > maxAgeMs) return false;
	if (age < -STAMP_FUTURE_SLACK_MS) return false;
	if (
		Number.isFinite(lock.bootAt) &&
		Math.abs(lock.bootAt - bootTimeMs(nowMs, uptimeFn)) > BOOT_TOLERANCE_MS
	) {
		return false;
	}
	return isPidAliveFn(lock.pid);
}

/**
 * Take the one run slot for this hub.
 *
 * A failure to use the lock at all (a read-only folder, say) lets the run go ahead
 * unclaimed: a missed night is worse than a rare second run.
 *
 * @returns {{ acquired: boolean, token: string|null, reclaimed: boolean }}
 */
export function acquireNightlyLock({
	hubRoot,
	fsMod = fs,
	nowFn = Date.now,
	uptimeFn = os.uptime,
	isPidAliveFn = defaultIsPidAlive,
	tokenFn = () => crypto.randomBytes(8).toString('hex'),
	pid = process.pid,
	maxAgeMs = NIGHTLY_LOCK_MAX_AGE_MS,
}) {
	const lockPath = nightlyDreamingLockPath(hubRoot);
	try {
		fsMod.mkdirSync(path.dirname(lockPath), { recursive: true });
		const token = tokenFn();
		const body = JSON.stringify({
			pid,
			startedAt: nowFn(),
			bootAt: bootTimeMs(nowFn(), uptimeFn),
			token,
		});
		let reclaimed = false;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const fd = fsMod.openSync(lockPath, 'wx');
				try {
					fsMod.writeSync(fd, body);
				} finally {
					fsMod.closeSync(fd);
				}
				return { acquired: true, token, reclaimed };
			} catch (error) {
				if (error?.code !== 'EEXIST') throw error;
			}
			if (
				lockIsLive({
					lockPath,
					fsMod,
					nowMs: nowFn(),
					uptimeFn,
					isPidAliveFn,
					maxAgeMs,
				})
			) {
				return { acquired: false, token: null, reclaimed: false };
			}
			fsMod.rmSync(lockPath, { force: true });
			reclaimed = true;
		}
		return { acquired: false, token: null, reclaimed: false };
	} catch {
		return { acquired: true, token: null, reclaimed: false };
	}
}

/** Remove the lock, but only when it is still ours. */
export function releaseNightlyLock({ hubRoot, fsMod = fs, token }) {
	if (!token) return;
	try {
		const lockPath = nightlyDreamingLockPath(hubRoot);
		if (readLock(lockPath, fsMod)?.token === token) {
			fsMod.rmSync(lockPath, { force: true });
		}
	} catch {
		// Nothing to release; a stale lock expires by itself.
	}
}
