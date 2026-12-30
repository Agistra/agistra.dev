/**
 * issue-mentions.js - which open issues name a file a finding points at.
 *
 * Read only: one GET for the newest open issues of the project's repository,
 * within a time limit. It never hides a finding and never touches the tracker;
 * the scan's own issue offer (issue-import.js) is separate.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

import { listOpenIssuePage, repoFromGitRemote } from './issue-import.js';
import { resolveGithubToken } from './skill-sources.js';
import { readRemoteTracker } from './project-remote.js';
import { activeTracker } from './tracker.js';
import { readWorkspaceConfig } from './ticket-drift.js';

const TIME_LIMIT_MS = 10000;

/** A project scan has not registered yet will get its remote's tracker. */
const newProjectTracker = (config, { hubRoot, projectRoot, projectName }) =>
	config?.projects?.[projectName]
		? undefined
		: readRemoteTracker(projectRoot, { hubRoot }).tracker?.plugin;

/**
 * The open issues to compare with. Null when the hub does not read this
 * project's issues at all; `{ skipped }` with the reason when it should but
 * cannot. Never throws.
 *
 * @returns {Promise<null | {skipped: string} | {issues: object[], more: boolean}>}
 */
export async function readOpenIssues({
	hubRoot,
	projectRoot,
	projectName,
	fsMod = fs,
	fetchFn = fetch,
	tokenFn = () => resolveGithubToken(),
	execFn = execFileSync,
	timeoutMs = TIME_LIMIT_MS,
}) {
	try {
		const config = readWorkspaceConfig(hubRoot, fsMod);
		const tracker =
			newProjectTracker(config, { hubRoot, projectRoot, projectName }) ??
			activeTracker({ hubRoot, fsMod, project: projectName }).NAME;
		if (tracker !== 'github') {
			return { skipped: 'only GitHub issues can be compared' };
		}
		if (config?.githubWorkflows?.enabled !== true) return null;
		const repo =
			repoFromGitRemote(projectRoot, execFn) ??
			config?.projects?.[projectName]?.githubRepo;
		if (!repo) return null;
		const token = tokenFn();
		if (!token) return { skipped: 'no GitHub access: no token found' };
		return await listOpenIssuePage({
			repo,
			token,
			fetchFn,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { skipped: String(err?.message ?? err).split('\n')[0] };
	}
}

/**
 * The ways `file` can be named: its path, or an ending of it that no other
 * file in the project has.
 */
function namesOf(file, files) {
	const parts = file.split('/');
	return parts
		.map((_, i) => parts.slice(i).join('/'))
		.filter(
			(name) =>
				name === file ||
				files.filter((f) => f === name || f.endsWith(`/${name}`)).length === 1,
		);
}

/** The characters a path or link is made of, before the name in it. */
const PATH_BEFORE_RE = /[\w.\-/@:~+%]*$/;
const ABSOLUTE_RE = /^(file:\/\/|[A-Za-z]:\/|~\/|\/)/;
const BLOB_RE = /\/(?:blob|blame|tree)\/([^/]+)\/(.*)$/;
/** A branch that is one path segment, or a commit, has nothing after it. */
const ONE_SEGMENT_REF_RE = /^(main|master|develop|[0-9a-f]{7,40})$/;

/**
 * Whether what stands before the name still makes it this file: nothing,
 * `./` or `../`; or, before the whole path, a root: `/`, an absolute path or
 * a link to the file, on a branch whose name may hold slashes.
 */
function leadsTo(before, file, isWholePath, files) {
	if (/^$|:$|^(\.\.?\/)+$/.test(before)) return true;
	if (!isWholePath || !before.endsWith('/')) return false;
	// The text names a longer file that the project has.
	const full = `${before}${file}`;
	if (files.some((f) => f.endsWith(`/${file}`) && full.endsWith(`/${f}`)))
		return false;
	const link = before.match(BLOB_RE);
	if (link) {
		// What follows the first part of the branch must not be a project folder.
		const [, ref, rest] = link;
		if (ONE_SEGMENT_REF_RE.test(ref)) return rest === '';
		return rest
			.split('/')
			.filter(Boolean)
			.every((part) => !files.some((f) => `/${f}`.includes(`/${part}/`)));
	}
	return ABSOLUTE_RE.test(before) && !before.includes('node_modules/');
}

/** Whether `text` holds `name` as this file, not as part of another path. */
function mentions(text, { name, file }, files) {
	for (
		let at = text.indexOf(name);
		at !== -1;
		at = text.indexOf(name, at + 1)
	) {
		const after = text.slice(at + name.length, at + name.length + 2);
		if (/^([\w-]|\.\w|\/)/.test(after)) continue;
		const before = text.slice(Math.max(0, at - 300), at).match(PATH_BEFORE_RE);
		if (leadsTo(before[0], file, name === file, files)) return true;
	}
	return false;
}

/**
 * Put `coveredBy` (issue numbers) on each finding whose file an open issue
 * names. `files` are the project's files.
 */
export function markCovered(findings, issues, files) {
	const texts = issues.map((i) => ({
		number: i.number,
		text: `${i.title}\n${i.body}`.replaceAll('\\', '/'),
	}));
	return findings.map((finding) => {
		const named = [
			...new Set((finding.places ?? []).map((p) => p.replace(/:\d+$/, ''))),
		].flatMap((file) => namesOf(file, files).map((name) => ({ name, file })));
		const coveredBy = texts
			.filter((t) => named.some((n) => mentions(t.text, n, files)))
			.map((t) => t.number)
			.sort((a, b) => a - b);
		return coveredBy.length > 0 ? { ...finding, coveredBy } : finding;
	});
}
