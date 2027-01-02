/**
 * tracker-github.js: the GitHub module behind the tracker interface
 * (see tracker.js and tracker.README.md). Every `gh` command the hub runs for
 * ticket or pull request work is built here, with the same arguments the
 * call sites used before they moved behind the interface.
 *
 * Each operation takes the runner its call site already injects, so tests
 * keep stubbing GitHub the way they did:
 *
 *   execFn(cmd, args, opts) -> stdout        (execFileSync shape; throws on failure)
 *   ghRunner(args, { cwd }) -> spawnSync result
 *   run(args, cwd) -> { ok, stdout, stderr }
 *   ghFn(args) -> Promise<stdout>
 *
 * When the caller passes no runner, the real `gh` is used.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';

export const NAME = 'github';

const GH = 'gh';
const UTF8 = { encoding: 'utf-8' };

// ── runners ─────────────────────────────────────────────────────────────────

const REF_LOOKUP_TIMEOUT_MS = 20000;
const STATUS_TIMEOUT_MS = 45_000;

/** `gh` through spawnSync, for memory verify's ref lookups. */
export function runGhSync(args, { cwd } = {}) {
	return spawnSync(GH, args, {
		cwd,
		encoding: 'utf-8',
		timeout: REF_LOOKUP_TIMEOUT_MS,
		windowsHide: true,
	});
}

/** `gh` in `cwd`, as `{ ok, stdout, stderr }`, for the working-copy commands. */
export function runGhProcess(args, cwd) {
	const r = spawnSync(GH, args, {
		cwd,
		encoding: 'utf-8',
		windowsHide: true,
		maxBuffer: 32 * 1024 * 1024,
	});
	return {
		ok: r.status === 0 && !r.error,
		stdout: (r.stdout ?? '').trim(),
		stderr: ((r.stderr ?? '') + (r.error ? String(r.error) : '')).trim(),
	};
}

/** `gh` resolving with its stdout, for `npm run status`. `signal` ends the call. */
export function runGhAsync(args, { signal } = {}) {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted(); // no process for a call already ended
		execFile(
			GH,
			args,
			{
				encoding: 'utf-8',
				timeout: STATUS_TIMEOUT_MS,
				maxBuffer: 128 * 1024 * 1024,
				windowsHide: true,
				signal,
			},
			(err, stdout, stderr) => {
				if (err) {
					if (stderr) err.stderr = stderr;
					if (stdout) err.stdout = stdout;
					reject(err);
				} else resolve(stdout);
			},
		);
	});
}

const repoOf = (ref) => `${ref.owner}/${ref.repo}`;

function errorText(err) {
	if (!err) return 'unknown error';
	if (typeof err.message === 'string' && err.message.trim())
		return err.message.trim();
	return String(err);
}

function clip(text, max) {
	const flat = String(text).replace(/\s+/g, ' ').trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

// ── detect ──────────────────────────────────────────────────────────────────

/**
 * Is the GitHub CLI installed and signed in? Never throws.
 *
 * @returns {{ installed: boolean, authenticated: boolean }}
 */
export function detect({ execFn = execFileSync, timeout } = {}) {
	let installed = false;
	let authenticated = false;
	try {
		execFn(GH, ['--version'], { stdio: 'pipe', timeout });
		installed = true;
	} catch {
		// gh not on PATH — installed stays false
	}
	if (installed) {
		try {
			execFn(GH, ['auth', 'status'], { stdio: 'pipe', timeout });
			authenticated = true;
		} catch {
			// gh installed but not authenticated — authenticated stays false
		}
	}
	return { installed, authenticated };
}

// ── work items (issues) ─────────────────────────────────────────────────────

/**
 * Create an issue. No call site runs this yet: agents create issues by hand
 * from the GitHub tracker contract, with this same command.
 *
 * @returns {string} the new issue's URL
 */
export function createItem(
	{ repo, title, body, labels = [] },
	{ execFn = execFileSync } = {},
) {
	const args = ['issue', 'create', '--repo', repo, '--title', title];
	args.push('--body', body);
	for (const label of labels) args.push('--label', label);
	return String(execFn(GH, args, UTF8)).trim();
}

/** Add one label. Throws on failure. */
export function addTag(ref, label, { execFn = execFileSync } = {}) {
	execFn(
		GH,
		[
			'issue',
			'edit',
			String(ref.number),
			'--repo',
			repoOf(ref),
			'--add-label',
			label,
		],
		UTF8,
	);
}

/** Remove one label. Throws on failure. */
export function removeTag(ref, label, { execFn = execFileSync } = {}) {
	execFn(
		GH,
		[
			'issue',
			'edit',
			String(ref.number),
			'--repo',
			repoOf(ref),
			'--remove-label',
			label,
		],
		UTF8,
	);
}

/** Close the issue. Throws on failure. */
export function closeItem(ref, { execFn = execFileSync } = {}) {
	execFn(
		GH,
		['issue', 'close', String(ref.number), '--repo', repoOf(ref)],
		UTF8,
	);
}

/**
 * An issue's live state and labels.
 *
 * @returns {{ state: 'OPEN'|'CLOSED', stateReason: string|null, labels: string[] }}
 */
export function readItemState(ref, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		[
			'issue',
			'view',
			String(ref.number),
			'--repo',
			repoOf(ref),
			'--json',
			'labels,state,stateReason',
		],
		UTF8,
	);
	const data = JSON.parse(out);
	return {
		state: data.state,
		stateReason: data.stateReason ?? null,
		labels: (data.labels || []).map((l) => l.name),
	};
}

/**
 * The pull requests GitHub links to an issue as closing references. Optional
 * operation: a tracker without it has no linked pull requests to report.
 * Never throws.
 *
 * @returns {{ numbers: number[] } | { error: string }}
 */
export function readLinkedPrs(ref, { execFn = execFileSync } = {}) {
	try {
		const data = JSON.parse(
			execFn(
				GH,
				[
					'issue',
					'view',
					String(ref.number),
					'--repo',
					repoOf(ref),
					'--json',
					'closedByPullRequestsReferences',
				],
				UTF8,
			),
		);
		const refs = data?.closedByPullRequestsReferences;
		return {
			numbers: (Array.isArray(refs) ? refs : [])
				.map((r) => Number(r?.number))
				.filter((n) => Number.isInteger(n) && n > 0),
		};
	} catch (err) {
		return { error: `gh issue view failed: ${errorText(err)}` };
	}
}

/**
 * Every issue in a repository, open or closed, in one call.
 *
 * @param {string} repo  `owner/repo`
 * @returns {{ number: number, state: string, stateReason: string|null, labels: string[] }[]}
 */
export function listItems(repo, { execFn = execFileSync, state = 'all' } = {}) {
	const out = execFn(
		GH,
		[
			'issue',
			'list',
			'--repo',
			repo,
			'--state',
			state,
			'--limit',
			'5000',
			'--json',
			'number,labels,state,stateReason',
		],
		{ encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 },
	);
	return JSON.parse(out).map((i) => ({
		number: i.number,
		state: i.state,
		stateReason: i.stateReason ?? null,
		labels: (i.labels || []).map((l) => l.name),
	}));
}

/**
 * Move an issue to a lifecycle state: swap the `state:*` label (or close the
 * issue for `closed`) and read it back. The old label's removal is
 * best-effort; adding the new label, closing and the read-back are not.
 *
 * @returns {{ ok: boolean, steps: object[], error?: string }}
 */
export function changeState(
	ref,
	{ oldState, newState },
	{ execFn = execFileSync } = {},
) {
	const steps = [];
	const fail = (error) => ({ ok: false, steps, error });

	if (
		oldState &&
		(oldState.startsWith('state:') || oldState === 'dropped') &&
		oldState !== newState
	) {
		try {
			removeTag(ref, oldState, { execFn });
			steps.push({ step: 'label-remove', ok: true });
		} catch (err) {
			steps.push({
				step: 'label-remove',
				ok: true,
				note: `old label not present or removal failed (non-fatal): ${err.message}`,
			});
		}
	}

	// `closed` is not a `state:*` label: GitHub keeps it in the issue's own state.
	if (newState === 'closed') {
		try {
			closeItem(ref, { execFn });
			steps.push({ step: 'issue-close', ok: true });
		} catch (err) {
			steps.push({ step: 'issue-close', ok: false, error: err.message });
			return fail(`issue close failed: ${err.message}`);
		}
		try {
			const issueState = readItemState(ref, { execFn });
			if (issueState.state !== 'CLOSED') {
				const msg = `issue state is "${issueState.state}" after close (expected CLOSED)`;
				steps.push({ step: 'verify', ok: false, error: msg });
				return fail(`verification failed: ${msg}`);
			}
			steps.push({ step: 'verify', ok: true });
		} catch (err) {
			steps.push({ step: 'verify', ok: false, error: err.message });
			return fail(`verification failed: ${err.message}`);
		}
		return { ok: true, steps };
	}

	try {
		addTag(ref, newState, { execFn });
		steps.push({ step: 'label-add', ok: true });
	} catch (err) {
		steps.push({ step: 'label-add', ok: false, error: err.message });
		return fail(`label sync failed: ${err.message}`);
	}

	try {
		const issueState = readItemState(ref, { execFn });
		if (!issueState.labels.includes(newState)) {
			const msg = `label "${newState}" not found on issue after sync (found: ${issueState.labels.join(', ') || 'none'})`;
			steps.push({ step: 'verify', ok: false, error: msg });
			return fail(`verification failed: ${msg}`);
		}
		steps.push({ step: 'verify', ok: true });
	} catch (err) {
		steps.push({ step: 'verify', ok: false, error: err.message });
		return fail(`verification failed: ${err.message}`);
	}
	return { ok: true, steps };
}

// ── comments ────────────────────────────────────────────────────────────────

function postComment(kind, ref, body, execFn) {
	execFn(
		GH,
		[
			kind === 'issue' ? 'issue' : 'pr',
			'comment',
			String(ref.number),
			'--repo',
			repoOf(ref),
			'--body',
			body,
		],
		UTF8,
	);
}

/** Comment on an issue. Throws on failure. */
export function comment(ref, body, { execFn = execFileSync } = {}) {
	postComment('issue', ref, body, execFn);
}

/** Comment on a pull request. Throws on failure. */
export function commentOnPr(ref, body, { execFn = execFileSync } = {}) {
	postComment('pr', ref, body, execFn);
}

/**
 * The comment bodies on an issue (`kind` 'issue') or a pull request ('pr').
 *
 * @returns {string[]}
 */
export function readComments(kind, ref, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		[
			kind === 'issue' ? 'issue' : 'pr',
			'view',
			String(ref.number),
			'--repo',
			repoOf(ref),
			'--json',
			'comments',
		],
		UTF8,
	);
	const data = JSON.parse(out);
	return (data.comments || []).map((c) => c.body);
}

/** The read readComments makes, as a command line for an evidence record. */
export function describeCommentRead(kind, ref) {
	return `gh ${kind} view ${ref.number} --repo ${repoOf(ref)} --json comments`;
}

// ── pull requests ───────────────────────────────────────────────────────────

/**
 * The open pull request for `branch` on the issue's repository.
 *
 * @returns {{ number: number } | null}  null when there is none; throws when `gh` fails
 */
export function findBranchPr(ref, branch, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		[
			'pr',
			'list',
			'--head',
			branch,
			'--repo',
			repoOf(ref),
			'--state',
			'open',
			'--json',
			'number',
		],
		UTF8,
	);
	const arr = JSON.parse(out);
	return Array.isArray(arr) && arr.length > 0
		? { number: arr[0].number }
		: null;
}

/**
 * The newest pull request for `branch`, in any state, in the repository `cwd`
 * belongs to. Never throws.
 *
 * @returns {{ state: string, number?: number, url?: string }}  state 'none'
 *   when there is no pull request, 'unknown' when it could not be read
 */
export function latestBranchPr(
	{ branch, cwd },
	{ run = runGhProcess, onError } = {},
) {
	const r = run(
		[
			'pr',
			'list',
			'--head',
			branch,
			'--state',
			'all',
			'--json',
			'number,state,url',
			'--limit',
			'1',
		],
		cwd,
	);
	if (!r.ok) {
		onError?.(String(r.stderr ?? '').split('\n')[0] || 'gh could not be run');
		return { state: 'unknown' };
	}
	try {
		const [pr] = JSON.parse(r.stdout || '[]');
		return pr
			? { state: pr.state, number: pr.number, url: pr.url }
			: { state: 'none' };
	} catch {
		onError?.('gh returned output that is not JSON');
		return { state: 'unknown' };
	}
}

/** Open pull requests on `repo` (`owner/repo`). Throws when `gh` fails. */
export function listOpenPrs(repo, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		[
			'pr',
			'list',
			'--repo',
			repo,
			'--state',
			'open',
			'--json',
			'number,title,state',
		],
		UTF8,
	);
	return JSON.parse(out);
}

/**
 * A pull request's state in the current repository. Never throws.
 *
 * @returns {object}  `{ number, state, mergedAt, baseRefName, headRefName, title, url }` or `{ error }`
 */
export function readPrState(prNumber, { execFn = execFileSync } = {}) {
	try {
		return JSON.parse(
			execFn(
				GH,
				[
					'pr',
					'view',
					String(prNumber),
					'--json',
					'number,state,mergedAt,baseRefName,headRefName,title,url',
				],
				UTF8,
			),
		);
	} catch (err) {
		const message = errorText(err);
		if (
			/no pull requests found|could not resolve to a pull request|not found/i.test(
				message,
			)
		) {
			return { error: `PR not found: ${prNumber}` };
		}
		return { error: `gh pr view failed: ${message}` };
	}
}

/** The current repository's default branch, or null. Throws when `gh` fails. */
export function readDefaultBranch({ execFn = execFileSync } = {}) {
	const repo = JSON.parse(
		execFn(GH, ['repo', 'view', '--json', 'defaultBranchRef'], UTF8),
	);
	return repo?.defaultBranchRef?.name ?? null;
}

/**
 * Open a pull request. No call site runs this yet: agents open pull requests
 * by hand with this same command.
 *
 * @returns {string} the new pull request's URL
 */
export function createPr(
	{ repo, base, head, title, body },
	{ execFn = execFileSync } = {},
) {
	return String(
		execFn(
			GH,
			[
				'pr',
				'create',
				'--repo',
				repo,
				'--base',
				base,
				'--head',
				head,
				'--title',
				title,
				'--body',
				body,
			],
			UTF8,
		),
	).trim();
}

// ── memory verify ───────────────────────────────────────────────────────────

const UNAVAILABLE_PATTERN =
	/could not resolve host|error connecting|network is unreachable|timed out|timeout|dial tcp|connection (?:refused|reset)|gh auth login|not logged in|authentication|bad credentials|rate limit/i;
const NO_REPOSITORY_PATTERN = /not a git repository/i;

function refArgs(parsed) {
	const args =
		parsed.kind === 'pr'
			? ['pr', 'view', parsed.number, '--json', 'state,mergedAt']
			: ['issue', 'view', parsed.number, '--json', 'state'];
	if (parsed.repo) args.push('--repo', parsed.repo);
	return args;
}

/**
 * Is a `pr:` or `issue:` ref done? A bare number is looked up in the
 * repository `cwd` belongs to.
 *
 * @param {{ kind: 'pr'|'issue', number: string, repo: string|null }} parsed
 * @returns {{ state: 'done'|'open'|'closed-unmerged'|'error'|'unavailable'|'no-repo', detail: string }}
 */
export function readRefState(parsed, { ghRunner = runGhSync, cwd } = {}) {
	let result;
	try {
		result = ghRunner(refArgs(parsed), { cwd });
	} catch (err) {
		return {
			state: 'unavailable',
			detail: `gh could not be run: ${err.message}`,
		};
	}
	if (result?.error) {
		const missing = result.error.code === 'ENOENT';
		return {
			state: 'unavailable',
			detail: missing
				? 'gh is not installed or not on PATH'
				: `gh failed: ${result.error.message}`,
		};
	}
	if (result?.status !== 0) {
		const stderr = String(result?.stderr ?? '').trim();
		if (UNAVAILABLE_PATTERN.test(stderr))
			return {
				state: 'unavailable',
				detail: `gh is offline or not logged in: ${clip(stderr, 100)}`,
			};
		if (parsed.repo === null && NO_REPOSITORY_PATTERN.test(stderr))
			return { state: 'no-repo', detail: 'no git repository to resolve it in' };
		return {
			state: 'error',
			detail: `gh could not look it up: ${clip(stderr || `exit status ${result?.status}`, 100)}`,
		};
	}
	let data;
	try {
		data = JSON.parse(result.stdout);
	} catch {
		return { state: 'error', detail: 'gh returned output that is not JSON' };
	}
	const state = String(data?.state ?? '').toUpperCase();
	if (parsed.kind === 'pr') {
		if (state === 'MERGED') return { state: 'done', detail: 'merged' };
		if (state === 'OPEN') return { state: 'open', detail: 'still open' };
		if (state === 'CLOSED')
			return { state: 'closed-unmerged', detail: 'closed without merging' };
	} else {
		if (state === 'CLOSED') return { state: 'done', detail: 'closed' };
		if (state === 'OPEN') return { state: 'open', detail: 'still open' };
	}
	return {
		state: 'error',
		detail: `unexpected state ${JSON.stringify(data?.state ?? null)}`,
	};
}

// ── npm run status ──────────────────────────────────────────────────────────

/**
 * Issues, pull requests and CI runs for `npm run status` (see
 * status-github.js, which builds the queries). Loaded on first use so the
 * modules that only need the commands above do not load it.
 */
export async function readStatus({ ghFn = runGhAsync, ...opts }) {
	const { readGithub } = await import('./status-github.js');
	return readGithub({ ...opts, ghFn });
}

// ── status labels (optional operations) ─────────────────────────────────────

const LABEL_EXEC_OPTS = { encoding: 'utf-8', stdio: 'pipe', timeout: 30000 };
const WRITE_ACCESS = new Set(['WRITE', 'MAINTAIN', 'ADMIN']);

/**
 * Can the signed-in user create labels in `repo` ("owner/repo")?
 * Throws when the repository cannot be reached.
 *
 * @returns {{ canWrite: boolean, access: string }} `access` is the tracker's
 *   own word for the level (empty when unknown), for messages
 */
export function readRepoAccess(repo, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		['repo', 'view', repo, '--json', 'viewerPermission'],
		LABEL_EXEC_OPTS,
	);
	const access = String(JSON.parse(String(out)).viewerPermission ?? '');
	return { canWrite: WRITE_ACCESS.has(access), access };
}

/**
 * The names of the labels `repo` has, lower-cased. Throws when they cannot be
 * read (no access, no `gh`, an unexpected answer).
 *
 * @returns {string[]}
 */
export function listLabels(repo, { execFn = execFileSync } = {}) {
	const out = execFn(
		GH,
		['label', 'list', '--repo', repo, '--limit', '1000', '--json', 'name'],
		LABEL_EXEC_OPTS,
	);
	const parsed = JSON.parse(String(out));
	if (!Array.isArray(parsed)) throw new Error('unexpected label list');
	return parsed.map((l) => String(l?.name ?? '').toLowerCase());
}

/** Create one label `{ name, color, description }`. Throws on failure. */
export function createLabel(repo, label, { execFn = execFileSync } = {}) {
	execFn(
		GH,
		[
			'label',
			'create',
			label.name,
			'--repo',
			repo,
			'--color',
			label.color,
			'--description',
			label.description,
		],
		LABEL_EXEC_OPTS,
	);
}
