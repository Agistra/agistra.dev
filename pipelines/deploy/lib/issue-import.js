/**
 * issue-import.js - bring open GitHub issues that have no local task into a
 * project's task folder.
 *
 * The task CLI and the drift check keep a local task and its linked issue in
 * step. This covers the other direction: an issue nobody wrote a local task
 * for. It is read-only on GitHub (GET requests only) and never edits an
 * existing local task.
 *
 * Used by `npm run task -- import-issues <project>` and, as an offer at the end
 * of `npm run scan -- <project>`.
 *
 * Rules the code enforces:
 *   - An issue any local task already links (`github:` or `github-issue:`, in any
 *     task folder including done/ and dropped/) is skipped.
 *   - An issue whose title equals an unlinked local task's title (case and
 *     whitespace insensitive) is skipped and reported as a possible match.
 *   - The issue text is copied only when the author has write access or above.
 *     Otherwise the task carries the title, link and author, and a reminder to
 *     review the issue before dispatch.
 *   - The GitHub token is only ever sent as an Authorization header to the
 *     GitHub API host. It is never printed, logged or stored.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';

import { resolveGithubToken } from './skill-sources.js';
import { activeTracker } from './tracker.js';
import { cleanLine } from './tracker-contract.js';
import {
	parseFrontmatter,
	stateToToken,
	taskNumberOf,
	nextFreeTaskNumber,
} from './tasks.js';
import {
	parseGithubIssueRef,
	trackerField,
	readWorkspaceConfig,
} from './ticket-drift.js';
import { resolveTasksRoot, isVaultBackedHubType } from './memory-root.js';
import { effectiveHubType, isHubRoot, HubConfigError } from './hub-type.js';
import { resolveProject } from './bootstrap.js';
import { trackerProjectName } from './project-aliases.js';
import { projectTaskDir, refreshVaultIndex } from './vault-layout.js';
import { createTask } from './task-create.js';
import { readJsonSafe } from '../wizard.js';
import { npmCommand } from './npm-command.js';

const API_ROOT = 'https://api.github.com';
const PAGE_SIZE = 100;
/** Safety stop on pagination: 100 per page, so this is 100,000 issues. */
const MAX_PAGES = 1000;
const WRITE_ROLES = ['admin', 'maintain', 'write'];
/** Author associations that can possibly hold write access. */
const MAYBE_WRITE_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

// ── Repository and token ────────────────────────────────────────────────────

/**
 * `owner/repo` from a git remote URL (https, scp-style or ssh), or null when
 * the remote is not on github.com.
 */
export function parseGithubRemote(url) {
	const text = String(url ?? '').trim();
	const match = text.match(
		/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
	);
	return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * The GitHub repository behind a project folder's git remotes: `origin`
 * first, then any other GitHub remote. Null when there is none.
 */
export function repoFromGitRemote(projectRoot, execFn = execFileSync) {
	let out;
	try {
		out = execFn('git', ['-C', projectRoot, 'remote', '-v'], {
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 10000,
			windowsHide: true,
		});
	} catch {
		return null;
	}
	const remotes = [];
	for (const line of String(out).split(/\r?\n/)) {
		const [name, url] = line.split(/\s+/);
		if (name && url) remotes.push({ name, repo: parseGithubRemote(url) });
	}
	const github = remotes.filter((r) => r.repo);
	return (github.find((r) => r.name === 'origin') ?? github[0])?.repo ?? null;
}

// ── GitHub reads ────────────────────────────────────────────────────────────

async function apiGet(url, { token, fetchFn, signal }) {
	if (!url.startsWith(`${API_ROOT}/`)) {
		throw new Error('refusing a request to a host other than the GitHub API');
	}
	const res = await fetchFn(url, {
		...(signal ? { signal } : {}),
		headers: {
			Accept: 'application/vnd.github+json',
			'User-Agent': 'agistra-issue-import',
			'X-GitHub-Api-Version': '2022-11-28',
			Authorization: `Bearer ${token}`,
		},
	});
	return res;
}

function nextLink(res) {
	const link = res.headers?.get?.('link');
	const match = link && String(link).match(/<([^>]+)>;\s*rel="next"/);
	return match ? match[1] : null;
}

/** One issue as listed; null for a pull request. */
function toIssue(item) {
	if (item.pull_request) return null;
	return {
		number: item.number,
		title: cleanLine(item.title),
		body: typeof item.body === 'string' ? item.body : '',
		url: item.html_url,
		state: item.state,
		author: item.user?.login ?? 'unknown',
		association: item.author_association ?? 'NONE',
		labels: (item.labels ?? [])
			.map((l) => (typeof l === 'string' ? l : l?.name))
			.filter(Boolean),
	};
}

function listError(res, repo) {
	return new Error(
		res.status === 403 || res.status === 429
			? `GitHub refused the request (${res.status}): rate limit or missing access`
			: `GitHub returned ${res.status} listing issues for ${repo}`,
	);
}

/**
 * The newest open issues of a repository, one request. `more` says that older
 * ones were not read.
 */
export async function listOpenIssuePage({
	repo,
	token,
	fetchFn = fetch,
	signal,
}) {
	const url = `${API_ROOT}/repos/${repo}/issues?state=open&per_page=${PAGE_SIZE}`;
	const res = await apiGet(url, { token, fetchFn, signal });
	if (!res.ok) throw listError(res, repo);
	const items = await res.json();
	if (!Array.isArray(items)) throw new Error('GitHub sent no list of issues');
	return {
		issues: items.map(toIssue).filter(Boolean),
		more: nextLink(res) !== null,
	};
}

/**
 * Every issue of a repository, following pagination to the end. Pull requests
 * (which the issues endpoint also returns) are left out. Open issues only
 * unless `includeClosed`.
 *
 * @returns {Promise<{number:number,title:string,body:string,url:string,state:string,author:string,association:string,labels:string[]}[]>}
 */
export async function listIssues({
	repo,
	token,
	fetchFn = fetch,
	includeClosed = false,
}) {
	const state = includeClosed ? 'all' : 'open';
	let url = `${API_ROOT}/repos/${repo}/issues?state=${state}&per_page=${PAGE_SIZE}&sort=created&direction=asc`;
	const issues = [];
	for (let page = 0; url && page < MAX_PAGES; page++) {
		const res = await apiGet(url, { token, fetchFn });
		if (!res.ok) throw listError(res, repo);
		const items = await res.json();
		for (const item of Array.isArray(items) ? items : []) {
			const issue = toIssue(item);
			if (issue) issues.push(issue);
		}
		url = nextLink(res);
	}
	return issues;
}

/**
 * Whether an issue author has write access or above on the repository.
 * The issue's own author association rules out most authors without a call;
 * for owners it settles the answer; for members and collaborators the
 * repository permission is read. Any failure (no access to read permissions,
 * network) counts as "not a collaborator": the safe answer.
 */
export async function isCollaborator({
	repo,
	login,
	association,
	token,
	fetchFn = fetch,
	cache = new Map(),
}) {
	if (association === 'OWNER') return true;
	if (!MAYBE_WRITE_ASSOCIATIONS.includes(association)) return false;
	if (cache.has(login)) return cache.get(login);
	let answer = false;
	try {
		const res = await apiGet(
			`${API_ROOT}/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
			{ token, fetchFn },
		);
		if (res.ok) {
			const data = await res.json();
			answer = WRITE_ROLES.includes(data.role_name ?? data.permission);
		}
	} catch {
		answer = false;
	}
	cache.set(login, answer);
	return answer;
}

// ── Local tasks ─────────────────────────────────────────────────────────────

function normalizeTitle(text) {
	return (
		String(text ?? '')
			.toLowerCase()
			.replace(/\s+/g, ' ')
			.trim()
			// A leading "task_<n> - " or "task_<n>: " is an id, not part of the title.
			.replace(/^task_?\d+\s*[-:–—]\s*/, '')
	);
}

function localTitle(body) {
	const heading = String(body).match(/^#\s+(.+)$/m)?.[1];
	if (!heading) return null;
	return heading;
}

/** Task files in a project's task folder and every folder below it. */
export function collectLocalTasks(projectDir, fsMod = fs) {
	const tasks = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = fsMod.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (
				entry.isFile() &&
				/^task_(?:ado-)?\d+.*\.md$/.test(entry.name)
			) {
				let raw;
				try {
					raw = fsMod.readFileSync(full, 'utf-8');
				} catch {
					continue;
				}
				const { meta, body } = parseFrontmatter(raw);
				const tracker = trackerField(meta);
				tasks.push({
					file: entry.name,
					path: full,
					number: taskNumberOf(entry.name),
					ref: parseGithubIssueRef(tracker),
					hasTracker: Boolean(tracker ?? meta['azure-devops']),
					azureDevOps: meta['azure-devops'] ?? null,
					title: localTitle(body),
				});
			}
		}
	};
	walk(projectDir);
	return tasks;
}

/**
 * Sort issues into linked (a local task links them), possible matches (an
 * unlinked local task has the same title) and unmatched.
 */
export function classifyIssues({ issues, localTasks, repo }) {
	const repoKey = repo.toLowerCase();
	const linkedNumbers = new Set(
		localTasks
			.filter(
				(t) =>
					t.ref && `${t.ref.owner}/${t.ref.repo}`.toLowerCase() === repoKey,
			)
			.map((t) => t.ref.number),
	);
	const unlinkedByTitle = new Map();
	for (const t of localTasks) {
		if (t.hasTracker || !t.title) continue;
		const key = normalizeTitle(t.title);
		if (key && !unlinkedByTitle.has(key)) unlinkedByTitle.set(key, t);
	}
	const linked = [];
	const possible = [];
	const unmatched = [];
	for (const issue of issues) {
		if (linkedNumbers.has(issue.number)) {
			linked.push(issue);
			continue;
		}
		const match = unlinkedByTitle.get(normalizeTitle(issue.title));
		if (match) possible.push({ issue, task: match.file });
		else unmatched.push(issue);
	}
	return { linked, possible, unmatched };
}

// ── Creating tasks ──────────────────────────────────────────────────────────

export function slugFromTitle(title, fallback) {
	const slug = String(title)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 50)
		.replace(/-+$/g, '');
	return slug || fallback;
}

/** `status` for an imported task: its `state:*` label when valid, else todo. */
export function statusForIssue(issue) {
	for (const label of issue.labels) {
		if (!/^state:/.test(label)) continue;
		try {
			stateToToken(label);
			return label;
		} catch {
			// not a state the lifecycle knows: keep looking
		}
	}
	return issue.state === 'closed' ? 'closed' : 'todo';
}

/** Body text of an imported task. */
export function taskBodyForIssue(issue, { collaborator }) {
	const lines = ['', `# ${cleanLine(issue.title)}`, ''];
	lines.push(`Imported from GitHub issue #${issue.number}: ${issue.url}`, '');
	if (collaborator && issue.body.trim()) {
		lines.push(
			`## Copied from GitHub (author: @${issue.author})`,
			'',
			issue.body.replace(/\r\n/g, '\n').trim(),
			'',
		);
	} else if (collaborator) {
		lines.push('The issue has no description.', '');
	} else {
		lines.push(
			`Review the issue before dispatch. Its author (@${issue.author}) is not a repository collaborator, so the issue text was not copied.`,
			'',
		);
	}
	return lines.join('\n');
}

/**
 * Create a local task for each issue. Never edits an existing task.
 *
 * @returns {Promise<{created:{number:number,id:string,path:string,bodyCopied:boolean}[], failed:{number:number,error:string}[]}>}
 */
export async function createTasksFromIssues({
	issues,
	repo,
	projectName,
	projectsRoot,
	projectDir,
	isVaultShaped,
	token,
	fetchFn = fetch,
	createTaskFn,
	fsMod = fs,
}) {
	createTaskFn ??= createTask;
	const created = [];
	const failed = [];
	const cache = new Map();
	let next = nextFreeTaskNumber(projectDir, fsMod);
	for (const issue of issues) {
		const collaborator = await isCollaborator({
			repo,
			login: issue.author,
			association: issue.association,
			token,
			fetchFn,
			cache,
		});
		const id = String(next);
		const result = createTaskFn(
			projectName,
			id,
			slugFromTitle(
				issue.title.replace(/^task_?\d+\s*[-:–—]?\s*/i, ''),
				`issue-${issue.number}`,
			),
			{
				fields: {
					status: statusForIssue(issue),
					verifier: 'Tester',
					'github-issue': issue.url,
					source: 'github',
					author: issue.author,
				},
				body: taskBodyForIssue(issue, { collaborator }),
				projectsRoot,
				isVaultShaped,
				fsMod,
			},
		);
		if (result.ok) {
			next += 1;
			created.push({
				number: issue.number,
				id,
				path: result.path,
				bodyCopied: collaborator && issue.body.trim() !== '',
			});
		} else {
			failed.push({ number: issue.number, error: result.error });
		}
	}
	return { created, failed };
}

// ── Orchestration ───────────────────────────────────────────────────────────

/** Where a hub keeps a project's tasks, and which file shape it uses. */
export function hubTaskLayout(hubRoot, projectName, fsMod = fs) {
	const config = readJsonSafe(
		path.join(hubRoot, 'workspace.config.json'),
		fsMod,
	);
	const hubType = effectiveHubType(hubRoot, config, fsMod);
	const projectsRoot = resolveTasksRoot(hubRoot, hubType);
	return {
		projectsRoot,
		projectDir: projectTaskDir(projectsRoot, projectName),
		isVaultShaped: isVaultBackedHubType(hubType),
	};
}

/**
 * Find the open issues of a project's repository and sort them against the
 * project's local tasks. Read-only.
 */
export async function findUnmatchedIssues({
	repo,
	projectDir,
	token,
	fetchFn = fetch,
	includeClosed = false,
	fsMod = fs,
}) {
	const issues = await listIssues({ repo, token, fetchFn, includeClosed });
	const localTasks = collectLocalTasks(projectDir, fsMod);
	return { issues, ...classifyIssues({ issues, localTasks, repo }) };
}

export function formatIssueList(issues) {
	return issues.map((i) => `  #${i.number}  ${i.title}`).join('\n');
}

/**
 * Ask a question on the terminal and return the trimmed answer ('' on end of
 * input). Streams are injectable for tests.
 */
export function askOnTerminal(
	question,
	{ input = process.stdin, output = process.stderr } = {},
) {
	const rl = readline.createInterface({ input, output });
	return new Promise((resolve) => {
		let settled = false;
		const settle = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		// Closing the interface fires 'close' at once, so the answer must be
		// settled first or the empty end-of-input answer would win.
		rl.on('close', () => settle(''));
		rl.question(question, (answer) => {
			settle(String(answer).trim());
			rl.close();
		});
	});
}

export function isInteractive() {
	return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/**
 * The scan's end-of-run offer. Never throws and never fails the scan.
 *
 * Applies only to a project whose repository is on GitHub, in a hub with GitHub
 * workflows enabled. With no token, an unreachable API or nothing unmatched it
 * prints one line.
 *
 * @param {object} o
 * @param {string} o.hubRoot
 * @param {string} o.projectRoot
 * @param {string} o.projectName
 * @param {boolean} [o.importFlag]  `--import-issues`: import without asking
 * @param {boolean} [o.includeClosed]
 * @returns {Promise<{ran:boolean, created:number}>}
 */
export async function offerIssueImport({
	hubRoot,
	projectRoot,
	projectName,
	importFlag = false,
	includeClosed = false,
	fsMod = fs,
	fetchFn = fetch,
	tokenFn = () => resolveGithubToken(),
	execFn = execFileSync,
	askFn = askOnTerminal,
	interactive = isInteractive(),
	log = (line) => process.stderr.write(`${line}\n`),
}) {
	try {
		const config = readWorkspaceConfig(hubRoot, fsMod);
		if (config?.githubWorkflows?.enabled !== true)
			return { ran: false, created: 0 };
		// A project with a tracker of its own takes issues from GitHub only if
		// that is its tracker.
		const own = config?.projects?.[projectName]?.tracker?.plugin;
		if (own && own !== 'github') return { ran: false, created: 0 };
		const repo =
			(projectRoot && repoFromGitRemote(projectRoot, execFn)) ??
			config?.projects?.[projectName]?.githubRepo ??
			null;
		if (!repo) return { ran: false, created: 0 };
		const token = tokenFn();
		if (!token) {
			log('[scan] GitHub issues: no GitHub access (no token found), skipped.');
			return { ran: false, created: 0 };
		}
		const layout = hubTaskLayout(hubRoot, projectName, fsMod);
		const found = await findUnmatchedIssues({
			repo,
			projectDir: layout.projectDir,
			token,
			fetchFn,
			includeClosed,
			fsMod,
		});
		if (found.possible.length > 0) {
			log(
				`[scan] GitHub issues: ${found.possible.length} possible match(es), not linked (same title as a local task):`,
			);
			for (const p of found.possible) {
				log(`  #${p.issue.number}  ${p.issue.title}  (local: ${p.task})`);
			}
		}
		if (found.unmatched.length === 0) {
			log('[scan] GitHub issues: every open issue already has a local task.');
			return { ran: true, created: 0 };
		}
		const n = found.unmatched.length;
		log(`[scan] GitHub issues with no local task (${n}):`);
		log(formatIssueList(found.unmatched));
		let go = importFlag;
		if (!go && interactive) {
			const answer = await askFn(
				`Create local tasks for these ${n} issue${n === 1 ? '' : 's'}? [y/N] `,
			);
			go = /^y(es)?$/i.test(answer);
		} else if (!go) {
			log(
				'  Run the scan with --import-issues to create local tasks for them.',
			);
		}
		if (!go) return { ran: true, created: 0 };
		const result = await createTasksFromIssues({
			issues: found.unmatched,
			repo,
			projectName,
			projectsRoot: layout.projectsRoot,
			projectDir: layout.projectDir,
			isVaultShaped: layout.isVaultShaped,
			token,
			fetchFn,
			fsMod,
		});
		log(
			`[scan] GitHub issues: created ${result.created.length} local task(s).`,
		);
		for (const f of result.failed)
			log(`  #${f.number} not imported: ${f.error}`);
		return { ran: true, created: result.created.length };
	} catch (err) {
		log(
			`[scan] GitHub issues: not checked (${String(err?.message ?? err).split('\n')[0]}).`,
		);
		return { ran: false, created: 0 };
	}
}

// ── Azure DevOps Boards ─────────────────────────────────────────────────────

/** `status` for a task imported from a work item, by its state category. */
export function statusForWorkItem(item) {
	if (item.category === 'Completed' || item.category === 'Removed')
		return 'closed';
	if (item.category === 'InProgress') return 'state:in-progress';
	return 'todo';
}

/**
 * `import-issues <project> --parent <work item id>` on an Azure DevOps hub:
 * the children of that work item that carry the `agistra` tag and have no
 * local task become `task_ado-<id>` tasks. Same choosing rules as GitHub
 * (`--all`, `--issue <ids>`, a prompt on a terminal, else a list).
 */
async function runBoardsImport(
	tracker,
	{
		hubRoot,
		projectName,
		parent,
		all,
		picked,
		includeClosed,
		dry,
		trackerOpts,
		fsMod,
		askFn,
		interactive,
		refreshVaultIndexFn,
		createTaskFn,
		log,
	},
) {
	if (!parent) {
		return {
			ok: false,
			error:
				'usage: import-issues <project> --parent <work item id> [--all | --issue <ids>] [--include-closed] [--dry-run] [--hub-root <path>]',
		};
	}
	let layout;
	try {
		layout = hubTaskLayout(hubRoot, projectName, fsMod);
	} catch (err) {
		if (err instanceof HubConfigError) return { ok: false, error: err.message };
		throw err;
	}
	let children;
	try {
		children = tracker
			.listChildren(parent, {
				hubRoot,
				...(trackerOpts ?? {}),
			})
			.map((c) => ({
				...c,
				title: cleanLine(c.title),
				state: cleanLine(c.state),
			}));
	} catch (err) {
		return { ok: false, error: String(err?.message ?? err) };
	}
	const local = collectLocalTasks(layout.projectDir, fsMod);
	const linkedIds = new Set(
		local
			.map((t) => tracker.parseRef(String(t.azureDevOps ?? ''))?.number)
			.filter(Boolean),
	);
	const isDone = (c) => c.category === 'Completed' || c.category === 'Removed';
	const linked = children.filter((c) => linkedIds.has(c.id));
	const unmatched = children.filter(
		(c) => !linkedIds.has(c.id) && (includeClosed || !isDone(c)),
	);
	const summary = {
		parent,
		children: children.length,
		linked: linked.length,
		unmatched: unmatched.map((c) => ({ id: c.id, title: c.title })),
	};
	log(
		`work item ${parent}: ${children.length} child(ren), ${linked.length} linked, ${unmatched.length} without a local task.`,
	);
	for (const c of unmatched) log(`  ${c.id}  ${c.title}  (${c.state})`);
	if (unmatched.length === 0 || dry)
		return { ok: true, ...summary, created: [] };

	let chosen;
	if (all) {
		chosen = unmatched;
	} else if (picked !== undefined) {
		const wanted = new Set(
			String(picked)
				.split(',')
				.map((x) => x.trim()),
		);
		chosen = unmatched.filter((c) => wanted.has(c.id));
		const missing = [...wanted].filter(
			(id) => !chosen.some((c) => c.id === id),
		);
		if (missing.length > 0) {
			return {
				ok: false,
				error: `not importable (linked, closed, or not a child of ${parent}): ${missing.join(', ')}`,
			};
		}
	} else if (interactive) {
		const answer = await askFn(
			'Import which? (all, none, or ids like 12,15) [none] ',
		);
		const wanted = new Set(answer.split(/[,\s]+/).filter(Boolean));
		chosen = /^all$/i.test(answer)
			? unmatched
			: unmatched.filter((c) => wanted.has(c.id));
	} else {
		log(
			'Nothing imported. Pass --all or --issue <ids> to choose without a terminal.',
		);
		return { ok: true, ...summary, created: [] };
	}
	if (chosen.length === 0) return { ok: true, ...summary, created: [] };

	createTaskFn ??= createTask;
	const created = [];
	const failed = [];
	for (const item of chosen) {
		const result = createTaskFn(
			projectName,
			`ado-${item.id}`,
			slugFromTitle(item.title, `item-${item.id}`),
			{
				fields: {
					status: statusForWorkItem(item),
					verifier: 'Tester',
					'azure-devops': item.url,
					source: 'azure-devops',
				},
				body: `\n# ${item.title}\n\nImported from Azure DevOps work item ${item.id}: ${item.url}\n`,
				projectsRoot: layout.projectsRoot,
				isVaultShaped: layout.isVaultShaped,
				fsMod,
			},
		);
		if (result.ok) created.push({ workItem: item.id, path: result.path });
		else failed.push({ workItem: item.id, error: result.error });
	}
	if (created.length > 0) {
		const indexed = await refreshVaultIndexFn({ hubRoot, fsMod });
		if (indexed.ran && !indexed.ok) {
			log(
				`WARNING: vault index build failed: ${indexed.error}. Run "${npmCommand()} run vault:index" to link the new tasks.`,
			);
		}
	}
	return {
		ok: failed.length === 0,
		...summary,
		created,
		...(failed.length > 0 ? { failed } : {}),
	};
}

// ── `task import-issues` ────────────────────────────────────────────────────

function takeFlag(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return { present: false, rest: args };
	return { present: true, rest: [...args.slice(0, i), ...args.slice(i + 1)] };
}

function takeValue(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return { value: undefined, rest: args };
	return {
		value: args[i + 1],
		rest: [...args.slice(0, i), ...args.slice(i + 2)],
	};
}

/**
 * `import-issues <project> [--all | --issue <numbers>] [--include-closed] [--dry-run]
 * [--hub-root <path>]`. Lists the project repository's issues with no local
 * task and creates tasks for the chosen ones. With no `--all` or `--issue` it
 * asks which on a terminal; without a terminal it only lists.
 *
 * @returns {Promise<{ok:boolean, [key:string]:any}>}
 */
export async function runImportIssues(
	argv,
	{
		cwd = process.cwd(),
		fsMod = fs,
		fetchFn = fetch,
		tokenFn = () => resolveGithubToken(),
		execFn = execFileSync,
		askFn = askOnTerminal,
		interactive = isInteractive(),
		refreshVaultIndexFn = refreshVaultIndex,
		createTaskFn,
		trackerOpts,
		log = (line) => process.stderr.write(`${line}\n`),
	} = {},
) {
	const hubFlagged = takeValue(argv, '--hub-root');
	const hubFlag = hubFlagged.value;
	const a0 = hubFlagged.rest;
	const all = takeFlag(a0, '--all');
	const closed = takeFlag(all.rest, '--include-closed');
	const dry = takeFlag(closed.rest, '--dry-run');
	const picked = takeValue(dry.rest, '--issue');
	const parentFlag = takeValue(picked.rest, '--parent');
	const positional = parentFlag.rest;
	const projectArg = positional[0];
	if (!projectArg) {
		return {
			ok: false,
			error:
				'usage: import-issues <project> [--all | --issue <numbers>] [--include-closed] [--dry-run] [--hub-root <path>]',
		};
	}
	const hubRoot = hubFlag ?? (isHubRoot(cwd, fsMod) ? cwd : null);
	if (!hubRoot || !isHubRoot(hubRoot, fsMod)) {
		return {
			ok: false,
			error:
				'import-issues needs a hub: run it from the hub root or pass --hub-root',
		};
	}
	const resolved = resolveProject({
		arg: trackerProjectName(readWorkspaceConfig(hubRoot, fsMod), projectArg)
			.name,
		hubRoot,
		fsMod,
	});
	if (!resolved.ok) return { ok: false, error: resolved.message };
	let boards = null;
	try {
		const selected = activeTracker({ hubRoot, project: resolved.name });
		if (selected.NAME === 'azure-devops') boards = selected;
	} catch (err) {
		// An unusable tracker.plugin: nothing is imported from the wrong tracker.
		return { ok: false, error: `${err.message}. Nothing was imported.` };
	}
	if (boards) {
		return runBoardsImport(boards, {
			hubRoot,
			projectName: resolved.name,
			parent: parentFlag.value,
			all: all.present,
			picked: picked.value,
			includeClosed: closed.present,
			dry: dry.present,
			trackerOpts,
			fsMod,
			askFn,
			interactive,
			refreshVaultIndexFn,
			createTaskFn,
			log,
		});
	}
	const config = readWorkspaceConfig(hubRoot, fsMod);
	const repo =
		repoFromGitRemote(resolved.root, execFn) ??
		config?.projects?.[resolved.name]?.githubRepo ??
		null;
	if (!repo) {
		return {
			ok: false,
			error: `${resolved.name}: no GitHub remote found in ${resolved.root}`,
		};
	}
	const token = tokenFn();
	if (!token) {
		return {
			ok: false,
			error:
				'no GitHub access: set GITHUB_TOKEN or GH_TOKEN, or sign in with `gh auth login`',
		};
	}
	let layout;
	try {
		layout = hubTaskLayout(hubRoot, resolved.name, fsMod);
	} catch (err) {
		// A damaged tier file stops the import before any task is written.
		if (err instanceof HubConfigError) return { ok: false, error: err.message };
		throw err;
	}
	let found;
	try {
		found = await findUnmatchedIssues({
			repo,
			projectDir: layout.projectDir,
			token,
			fetchFn,
			includeClosed: closed.present,
			fsMod,
		});
	} catch (err) {
		return { ok: false, error: String(err?.message ?? err) };
	}
	const summary = {
		repo,
		open: found.issues.length,
		linked: found.linked.length,
		possibleMatch: found.possible.map((p) => ({
			number: p.issue.number,
			title: p.issue.title,
			localTask: p.task,
		})),
		unmatched: found.unmatched.map((i) => ({
			number: i.number,
			title: i.title,
		})),
	};
	log(
		`${repo}: ${found.issues.length} issue(s), ${found.linked.length} linked, ${found.possible.length} possible match(es), ${found.unmatched.length} without a local task.`,
	);
	for (const p of found.possible) {
		log(
			`  possible match, not linked: #${p.issue.number}  ${p.issue.title}  (local: ${p.task})`,
		);
	}
	if (found.unmatched.length > 0) log(formatIssueList(found.unmatched));
	if (found.unmatched.length === 0 || dry.present) {
		return { ok: true, ...summary, created: [] };
	}

	let chosen;
	if (all.present) {
		chosen = found.unmatched;
	} else if (picked.value !== undefined) {
		const wanted = new Set(
			String(picked.value)
				.split(',')
				.map((s) => parseInt(s.replace('#', ''), 10))
				.filter(Number.isInteger),
		);
		chosen = found.unmatched.filter((i) => wanted.has(i.number));
		const missing = [...wanted].filter(
			(n) => !chosen.some((i) => i.number === n),
		);
		if (missing.length > 0) {
			return {
				ok: false,
				error: `not importable (linked, a possible match, or not found): ${missing.map((n) => `#${n}`).join(', ')}`,
			};
		}
	} else if (interactive) {
		const answer = await askFn(
			'Import which? (all, none, or numbers like 12,15) [none] ',
		);
		if (/^all$/i.test(answer)) {
			chosen = found.unmatched;
		} else {
			const wanted = new Set(
				answer
					.split(/[,\s]+/)
					.map((s) => parseInt(s.replace('#', ''), 10))
					.filter(Number.isInteger),
			);
			chosen = found.unmatched.filter((i) => wanted.has(i.number));
		}
	} else {
		log(
			'Nothing imported. Pass --all or --issue <numbers> to choose without a terminal.',
		);
		return { ok: true, ...summary, created: [] };
	}
	if (chosen.length === 0) return { ok: true, ...summary, created: [] };

	const result = await createTasksFromIssues({
		issues: chosen,
		repo,
		projectName: resolved.name,
		projectsRoot: layout.projectsRoot,
		projectDir: layout.projectDir,
		isVaultShaped: layout.isVaultShaped,
		token,
		fetchFn,
		createTaskFn,
		fsMod,
	});
	if (result.created.length > 0) {
		const indexed = await refreshVaultIndexFn({ hubRoot, fsMod });
		if (indexed.ran && !indexed.ok) {
			log(
				`WARNING: vault index build failed: ${indexed.error}. Run "${npmCommand()} run vault:index" to link the new tasks.`,
			);
		}
	}
	return {
		ok: result.failed.length === 0,
		...summary,
		created: result.created.map((c) => ({
			issue: c.number,
			path: c.path,
			bodyCopied: c.bodyCopied,
		})),
		...(result.failed.length > 0 ? { failed: result.failed } : {}),
	};
}
