/**
 * status-nightly.js: the nightly test-matrix result, for `npm run status`.
 *
 * Follows the rules of the morning standup's "Nightly tests" section
 * (agents/skills/morning-standup/SKILL.md), which is prose and has no code
 * reader, so this module is the one reader and the skill text is its spec:
 *
 *   - runs only when `testing.reportsRoot` is a non-empty string;
 *   - takes the newest subfolder of reportsRoot that holds `report.json`
 *     (folder names are UTC timestamps, so they sort in time order);
 *   - a report that finished more than 36 hours ago means "did not run";
 *   - failed results and not-run entries are listed;
 *   - every folder and log path stays inside reportsRoot.
 *
 * Read-only. The report's text is data: it is trimmed and capped, never acted on.
 */
import fs from 'node:fs';
import path from 'node:path';

export const NIGHTLY_MAX_AGE_HOURS = 36;

const HOUR_MS = 60 * 60 * 1000;
const MAX_TEXT = 200;

/** The configured reports folder, resolved against the hub root, or null when unset. */
export function nightlyReportsRoot(config, hubRoot) {
	const raw = config?.testing?.reportsRoot;
	if (typeof raw !== 'string' || raw.trim() === '') return null;
	return path.resolve(hubRoot, raw.trim());
}

function clean(value) {
	if (value === undefined || value === null) return 'unknown';
	const text = Array.from(String(value), (ch) => {
		const code = ch.charCodeAt(0);
		return code < 32 || code === 127 ? ' ' : ch;
	})
		.join('')
		.trim();
	if (text === '') return 'unknown';
	return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 3)}...` : text;
}

/** True when `target` is `root` or sits under it. */
function inside(root, target) {
	const rel = path.relative(root, target);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** `2026-11-22T10-15-30Z` as a Date, or null. */
function dateFromFolderName(name) {
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/.exec(name);
	if (!m) return null;
	const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
	return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Read the newest nightly report.
 *
 * @param {object} opts
 * @param {string} opts.reportsRoot  absolute path
 * @param {Date} opts.now
 * @param {object} [opts.fsMod]
 * @returns {{
 *   state: 'no-report'|'did-not-run'|'unreadable'|'ok',
 *   reports_root: string, folder?: string, finished_at?: string,
 *   summary?: string, ok?: boolean,
 *   failures: Array<{tier:string, platform:string, shell:string, scenario:string, name:string, checks:string[], log:string|null, log_path:string|null}>,
 *   not_run: Array<{tier:string, platform:string, reason:string}>,
 *   detail?: string,
 * }}
 */
export function readNightly({ reportsRoot, now, fsMod = fs }) {
	const base = { reports_root: reportsRoot, failures: [], not_run: [] };
	let folders;
	try {
		folders = fsMod
			.readdirSync(reportsRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.isSymbolicLink())
			.map((d) => d.name)
			.sort()
			.reverse();
	} catch {
		return { ...base, state: 'no-report' };
	}
	const name = folders.find((n) =>
		fsMod.existsSync(path.join(reportsRoot, n, 'report.json')),
	);
	if (!name) return { ...base, state: 'no-report' };

	const folder = path.join(reportsRoot, name);
	let realRoot = reportsRoot;
	try {
		realRoot = fsMod.realpathSync(reportsRoot);
		if (!inside(realRoot, fsMod.realpathSync(folder))) {
			return { ...base, state: 'no-report' };
		}
	} catch {
		return { ...base, state: 'no-report' };
	}
	const unreadable = (detail) => ({
		...base,
		state: 'unreadable',
		folder: name,
		detail,
	});

	let report;
	try {
		report = JSON.parse(
			fsMod.readFileSync(path.join(folder, 'report.json'), 'utf-8'),
		);
	} catch {
		return unreadable('report.json does not parse');
	}
	if (!report || typeof report !== 'object' || Array.isArray(report)) {
		return unreadable('report.json is not an object');
	}
	const finishedText =
		typeof report.meta?.finishedAt === 'string' ? report.meta.finishedAt : null;
	const finished = finishedText
		? new Date(finishedText)
		: dateFromFolderName(name);
	if (!finished || Number.isNaN(finished.getTime())) {
		return unreadable('finishedAt is not a valid date');
	}
	if (finished.getTime() > now.getTime()) {
		return unreadable('finishedAt is in the future');
	}
	const finishedAt = finished.toISOString();
	if (now.getTime() - finished.getTime() > NIGHTLY_MAX_AGE_HOURS * HOUR_MS) {
		return {
			...base,
			state: 'did-not-run',
			folder: name,
			finished_at: finishedAt,
		};
	}

	const results = Array.isArray(report.results) ? report.results : [];
	const failures = results
		.filter((r) => r && r.status === 'fail')
		.map((r) => {
			let logPath = null;
			let log = null;
			if (typeof r.log === 'string' && r.log.trim() !== '') {
				const resolved = path.resolve(folder, r.log);
				if (inside(realRoot, resolved) || inside(reportsRoot, resolved)) {
					logPath = resolved;
					log = clean(r.log);
				}
			}
			return {
				tier: clean(r.tier),
				platform: clean(r.platform),
				shell: clean(r.shell),
				scenario: clean(r.scenario),
				name: clean(r.name),
				checks: (Array.isArray(r.checks) ? r.checks : [])
					.filter((c) => c && c.status === 'fail')
					.map((c) => clean(c.name)),
				log,
				log_path: logPath,
			};
		});
	const notRun = (Array.isArray(report.notRun) ? report.notRun : []).map(
		(n) => ({
			tier: clean(n?.tier),
			platform: clean(n?.platform),
			reason: clean(n?.reason),
		}),
	);
	return {
		...base,
		state: 'ok',
		folder: name,
		finished_at: finishedAt,
		summary: clean(report.summary?.line),
		ok: report.summary?.ok === true,
		failures,
		not_run: notRun,
	};
}

/** Text lines for the nightly block: one line when there is nothing to list, else one per failure or not-run entry. */
export function nightlyLines(n) {
	if (!n) return [];
	if (n.state === 'no-report') {
		return [`Nightly tests: no report found under ${n.reports_root}`];
	}
	if (n.state === 'did-not-run') {
		return [
			`Nightly tests: the nightly run did not run (newest report finished ${n.finished_at})`,
		];
	}
	if (n.state === 'unreadable') {
		return [`Nightly tests: report ${n.folder} is unreadable (${n.detail})`];
	}
	return [
		...n.failures.map(
			(f) =>
				`Nightly test failed: ${f.tier} / ${f.platform} / ${f.shell} / scenario ${f.scenario} ${f.name}${f.log_path ? `, log ${f.log_path}` : ''}`,
		),
		...n.not_run.map(
			(r) => `Nightly not run: ${r.tier} on ${r.platform}: ${r.reason}`,
		),
	];
}
