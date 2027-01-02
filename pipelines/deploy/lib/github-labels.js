/**
 * The GitHub labels a hub puts on a ticket's issue, and the code that checks
 * and creates them in a project's repository.
 *
 * One source: LABELS below. Setup's note, the repository check, the ticket
 * command's "label missing" message and the Architect profile's label list all
 * read from it (a test keeps the profile text in step).
 *
 * Nothing here changes or deletes an existing label, including one with the
 * same name but another colour or description. Reading and creating labels is
 * tracker work: it goes through the selected tracker module (lib/tracker.js),
 * and a tracker without labels makes every function here a no-op. The `execFn`
 * passed along is the runner the tracker module uses, so tests never touch a
 * real repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
	DEFAULT_TRACKER,
	activeTracker,
	hasProjectTrackers,
	labelTracker,
	selectTracker,
} from './tracker.js';

export const LABELS = Object.freeze([
	{
		name: 'state:ready-for-implementation',
		color: 'd4c5f9',
		description:
			'Ticket is scoped and ready for implementation handoff or start',
	},
	{
		name: 'state:in-progress',
		color: '0075ca',
		description: 'Ticket is being implemented',
	},
	{
		name: 'state:ready-for-review',
		color: '5319e7',
		description: 'Implementation complete, awaiting Architect review',
	},
	{
		name: 'state:ready-for-qa',
		color: '0075ca',
		description: 'Ready for QA verification',
	},
	{
		name: 'state:changes-requested',
		color: 'e99695',
		description: 'QA or review requested changes',
	},
	{
		name: 'state:qa-passed',
		color: '0e8a16',
		description: 'Review passed, ready for team lead to merge',
	},
	{
		name: 'qa-fail-1',
		color: 'd93f0b',
		description: 'First QA failure on this ticket',
	},
	{ name: 'qa-fail-2', color: 'b60205', description: 'QA failed twice' },
	{
		name: 'qa-fail-3',
		color: 'b60205',
		description: 'Third QA fail; ticket parked',
	},
	{
		name: 'dropped',
		color: '6a737d',
		description:
			'Task decided against as scoped: superseded or abandoned, not completed',
	},
]);

/** The selected tracker when it has labels, else null (no-op). */
function labelsOf(tracker) {
	return labelTracker(tracker ?? activeTracker());
}

/** `{ execFn }` for a tracker call: leave it out when the caller passed none. */
const runner = (execFn) => (execFn ? { execFn } : {});

/** The label record for a name (GitHub compares names without case), or null. */
export function findLabel(name) {
	const lower = String(name).toLowerCase();
	return LABELS.find((l) => l.name.toLowerCase() === lower) ?? null;
}

/** Lines for setup's note: what is about to be created, and why. */
export function describeLabels() {
	return LABELS.map((l) => `    ${l.name} - ${l.description}`);
}

/** The note shown before any status label is created. */
export function labelsNote() {
	return [
		"  Every project of yours that is on GitHub will get Agistra's status labels, so ticket moves can show on its issues.",
		'  Only labels that are missing are created; a label that already exists is never changed:',
		...describeLabels(),
		'',
	].join('\n');
}

/** `gh label create` command for one label, for the Architect profile text. */
export function createCommand(label, repo = '<owner>/<repo>') {
	return `gh label create "${label.name}" --repo ${repo} --color ${label.color} --description "${label.description}"`;
}

function reasonOf(err) {
	const text = String(err?.stderr || err?.message || err).trim();
	return text.split('\n')[0] || 'unknown error';
}

/**
 * Names of the labels a repository has, or null when they cannot be read
 * (no access, no CLI, an unexpected answer) or the tracker has no labels.
 */
export function listLabelNames(repo, execFn, tracker) {
	try {
		const t = labelsOf(tracker);
		return t ? t.listLabels(repo, runner(execFn)) : null;
	} catch {
		return null;
	}
}

/**
 * Which of `needed` (label names) are missing in `repo`. Returns null when the
 * repository's labels could not be read, or the tracker has none: the caller
 * then carries on as before.
 */
export function missingLabels(repo, needed, execFn, tracker) {
	const have = listLabelNames(repo, execFn, tracker);
	if (have === null) return null;
	return needed.filter((n) => !have.includes(String(n).toLowerCase()));
}

/** Text for a ticket move that stops because a label is missing. */
export function missingLabelMessage(label, repo) {
	return `label "${label}" does not exist in ${repo}. Nothing was changed. Architect asks the team lead whether to create it; this command never creates labels.`;
}

/**
 * Check that a repository can be reached and written to, then create the
 * labels it lacks.
 * @returns {{repo: string, ok: boolean, created: string[], present: string[],
 *   failed: {name: string, reason: string}[], reason?: string, fix?: string}}
 */
export function ensureRepoLabels(repo, { execFn, tracker } = {}) {
	const result = { repo, ok: false, created: [], present: [], failed: [] };
	const t = labelsOf(tracker);
	if (!t) {
		result.ok = true;
		result.skipped = true;
		return result;
	}
	try {
		const { canWrite, access } = t.readRepoAccess(repo, runner(execFn));
		if (!canWrite) {
			result.reason = `your access is ${access || 'unknown'}, and creating labels needs write access`;
			result.fix =
				'ask the repository owner for write access, then run setup again';
			return result;
		}
	} catch (err) {
		result.reason = `cannot reach the repository: ${reasonOf(err)}`;
		result.fix =
			'run `gh auth login`, check the repository name, or ask the owner for access, then run setup again';
		return result;
	}
	const have = listLabelNames(repo, execFn, t);
	if (have === null) {
		result.reason = 'cannot read the existing labels';
		result.fix = 'check `gh auth status`, then run setup again';
		return result;
	}
	for (const label of LABELS) {
		if (have.includes(label.name.toLowerCase())) {
			result.present.push(label.name);
			continue;
		}
		try {
			t.createLabel(repo, label, runner(execFn));
			result.created.push(label.name);
		} catch (err) {
			result.failed.push({ name: label.name, reason: reasonOf(err) });
		}
	}
	result.ok = result.failed.length === 0;
	if (!result.ok) {
		result.fix = 'check your access to the repository, then run setup again';
	}
	return result;
}

/** Report lines for one repository's result. */
export function describeRepoResult(r) {
	if (r.skipped) return [];
	if (r.reason) {
		return [
			`  WARNING ${r.repo}: no labels created. ${r.reason}.`,
			`    Fix: ${r.fix}.`,
		];
	}
	const lines = [
		`  ${r.repo}: ${r.created.length} created, ${r.present.length} already there${
			r.failed.length ? `, ${r.failed.length} failed` : ''
		}`,
	];
	for (const f of r.failed) lines.push(`    failed ${f.name}: ${f.reason}`);
	if (r.failed.length) lines.push(`    Fix: ${r.fix}.`);
	return lines;
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** `owner/repo` from a checkout's `.git/config` origin url, or null. */
function originRepo(repoPath, fsMod) {
	try {
		const text = fsMod.readFileSync(
			path.join(repoPath, '.git', 'config'),
			'utf-8',
		);
		const section = /\[remote "origin"\]([^[]*)/.exec(text);
		const url = section ? /url\s*=\s*(\S+)/.exec(section[1]) : null;
		const m = url
			? /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url[1])
			: null;
		return m ? `${m[1]}/${m[2]}` : null;
	} catch {
		return null;
	}
}

/** The GitHub repository of one registered project, or null. */
export function projectRepo(info, hubRoot, fsMod = fs) {
	if (
		typeof info?.githubRepo === 'string' &&
		REPO_NAME.test(info.githubRepo.trim())
	)
		return info.githubRepo.trim();
	if (typeof info?.repoPath === 'string')
		return originRepo(path.resolve(hubRoot, info.repoPath), fsMod);
	return null;
}

/**
 * Every distinct GitHub repository among the registered projects. A project
 * whose own tracker setting is not GitHub gets no labels.
 */
export function projectRepos(config, hubRoot, fsMod = fs) {
	const repos = new Set();
	const perProject = hasProjectTrackers(config);
	for (const [project, info] of Object.entries(config?.projects ?? {})) {
		if (perProject) {
			const picked = selectTracker(config, { hubRoot, fsMod, project });
			if (!picked.ok || picked.name !== DEFAULT_TRACKER) continue;
		}
		const repo = projectRepo(info, hubRoot, fsMod);
		if (repo) repos.add(repo);
	}
	return [...repos].sort();
}

/**
 * Check and create the labels in each repository, printing a report line set
 * per repository through `write`. Never throws: a repository that fails is a
 * warning and the rest go on.
 * @returns {object[]} one result per repository
 */
export function ensureLabelsInRepos(repos, { execFn, write, tracker }) {
	const results = [];
	for (const repo of repos) {
		let r;
		try {
			r = ensureRepoLabels(repo, { execFn, tracker });
		} catch (err) {
			r = {
				repo,
				ok: false,
				created: [],
				present: [],
				failed: [],
				reason: reasonOf(err),
				fix: 'run setup again',
			};
		}
		for (const line of describeRepoResult(r)) write(line + '\n');
		results.push(r);
	}
	return results;
}
