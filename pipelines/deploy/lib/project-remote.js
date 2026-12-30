/**
 * The tracker a project's `origin` remote names: `scan` saves it for a new
 * project, setup shows it to confirm. Only `origin` of the project's own
 * checkout counts, read through git. A remote address can hold a user name or
 * a token, so it is never printed, logged or returned.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { parseGithubRemote } from './issue-import.js';
import { readHubConfig } from './project-aliases.js';
import { selectTracker } from './tracker.js';

/** Enough to tell an Azure Repos address where the module that reads it is absent. */
const AZURE_REPOS_HOST =
	/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/\s]*@)?(?:(?:ssh\.)?dev\.azure\.com|[\w-]+\.visualstudio\.com)[:/]/i;

function git(dir, args) {
	const env = { ...process.env };
	// Inside a git hook these would point every call at one repository.
	delete env.GIT_DIR;
	delete env.GIT_WORK_TREE;
	try {
		return execFileSync('git', ['-C', dir, ...args], {
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 10000,
			windowsHide: true,
			env,
		}).trim();
	} catch {
		return null;
	}
}

const real = (p) => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return p;
	}
};

/** `origin` of the checkout `folder` is in; never the hub's for a folder inside it. */
function originUrl(folder, hubRoot) {
	const top = git(folder, ['rev-parse', '--show-toplevel']);
	if (!top) return null;
	if (hubRoot && real(top) !== real(folder)) {
		const hubTop = git(hubRoot, ['rev-parse', '--show-toplevel']);
		if (hubTop && real(hubTop) === real(top)) return null;
	}
	return git(folder, ['remote', 'get-url', 'origin']);
}

/** Whether every command would accept `tracker` as a project's own setting. */
const accepted = (tracker, hubRoot) =>
	selectTracker({ projects: { it: { tracker } } }, { hubRoot, project: 'it' })
		.ok;

/**
 * @param {string|null} folder  the project's checkout
 * @returns {{ tracker?: object, repository?: string, notIncluded?: true }}
 *   empty when the remote says nothing, or this hub offers only GitHub
 */
export function readRemoteTracker(folder, { hubRoot } = {}) {
	const url = folder ? originUrl(folder, hubRoot) : null;
	if (!url) return {};
	const azure = selectTracker(
		{ tracker: { plugin: 'azure-devops' } },
		{ hubRoot },
	);
	const repo = parseGithubRemote(url);
	if (repo) {
		const tracker = { plugin: 'github' };
		return azure.ok && accepted(tracker, hubRoot)
			? { tracker, repository: repo }
			: {};
	}
	if (!azure.ok) {
		return AZURE_REPOS_HOST.test(url) ? { notIncluded: true } : {};
	}
	const found = azure.tracker.parseRemote(url);
	if (!found) return {};
	const { organization, project } = found;
	// Only shown: the address may end in .git, the repository's name does not.
	const repository = found.repository.replace(/\.git$/i, '');
	const tracker = {
		plugin: 'azure-devops',
		azureDevOps: azure.tracker.withHubSettings(
			{ organization, project },
			readHubConfig(hubRoot)?.tracker?.azureDevOps,
		),
	};
	return accepted(tracker, hubRoot) ? { tracker, repository } : {};
}

/** A tracker setting in words, with the repository when the remote named one. */
export function describeProjectTracker(tracker, repository) {
	const where = repository ? ` (repository ${repository})` : '';
	if (tracker?.plugin !== 'azure-devops') return `GitHub${where}`;
	const { organization, project, signIn } = tracker.azureDevOps ?? {};
	const as = signIn ? `, sign-in "${signIn}"` : '';
	return `Azure DevOps: ${organization}, project ${project}${as}${where}`;
}
