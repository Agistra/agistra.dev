/**
 * work-cli.js — one root folder for Builder worktrees and Tester clones.
 *
 * Builder and Tester used to put their working copies wherever the dispatch
 * text said, so they ended up in unrelated folders. This command computes the
 * path instead of anyone typing it:
 *
 *   <root>/<project>/b-<ticket>   Builder worktree (git worktree)
 *   <root>/<project>/q-<ticket>   Tester clone (git clone --local)
 *
 * Commands (`npm run work -- ...`):
 *   new <project> <ticket> builder|tester [--branch <b>] [--base <ref>] [--ref <r>]
 *   list [--json] [--no-pr]      also shows the repo's worktrees this hub does not know
 *   clean --merged [--yes]       dry run unless --yes; --yes is the team lead's approval
 *   clean --leftover [--yes]     same, for the unregistered worktrees `list` marks "safe to remove"
 *   repair [--yes]               re-home entries left by a moved hub; dry run unless --yes
 *   root                         print the resolved root
 *
 * Configuration lives in the hub's local workspace.config.json:
 *   workspaces.root          folder, absolute or relative to the hub; default is `Agistra.dev-worktrees`
 *                            next to the hub's parent folder
 *   workspaces.maxSizeMb     optional; doctor notes it when the root is bigger
 *   workspaces.staleDays     optional; doctor notes entries idle this long (default 14)
 *   projects.<name>.repoPath the source repository (already used by scan and graph)
 *   projects.<name>.defaultBranch  optional; detected from origin/HEAD otherwise
 *   projects.<name>.aliases  optional; earlier names of the project (`npm run
 *                            project -- rename`), accepted wherever a project is named
 *
 * One registry file (`work-registry.json`) sits at the root, so two hubs that
 * share a root cannot claim the same path. Entries store `path` and `hub`
 * relative to the root, so moving the hub's parent folder changes nothing; old
 * absolute entries are still read and are converted when next written. An entry
 * whose hub folder is gone is stale: `moved` when its folder sits under the
 * current root, `abandoned` when its recorded folder still exists elsewhere
 * (it may hold unsaved work, so it is only listed), `orphaned` when the folder
 * is gone too (`clean --merged --yes` drops the entry). Agents run `new` and
 * `list`. Only the team lead runs `clean --yes`: agents never remove worktrees.
 *
 * Output is JSON on stdout for `new` and `root`, a table for `list` and
 * `clean`. Exit 0 on success, 1 on a refusal or error.
 */
import { installCrashReporter } from './error-sources.js';
import { isSameOrInside, relativeInside } from './path-inside.js';
import {
	canonicalProjectName,
	hubConfigPath,
	projectRepoPath,
} from './project-aliases.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeTracker } from './tracker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HUB_ROOT = path.resolve(__dirname, '..', '..', '..');

export const ROOT_FOLDER_NAME = 'Agistra.dev-worktrees';
export const SCRATCH_FOLDER_NAME = 'tmp';
export const REGISTRY_FILE = 'work-registry.json';
export const ROLE_PREFIX = { builder: 'b', tester: 'q' };
export const DEFAULT_STALE_DAYS = 14;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PATH_LENGTH_WARN = 240;
const LONGEST_RELATIVE_PATH_ALLOWANCE = 120;

// ── small helpers ───────────────────────────────────────────────────────────

function foldCase(p) {
	return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Real path of `p`: links, junctions, `subst` drives and Windows 8.3 short
 * names resolved. A path that is gone from disk (a prunable worktree) keeps
 * its missing tail and has its nearest existing ancestor resolved, so it
 * still compares correctly against paths git reports.
 */
function realPathOf(p) {
	const resolved = path.resolve(p);
	const missing = [];
	let existing = resolved;
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(existing), ...missing);
		} catch {
			const parent = path.dirname(existing);
			if (parent === existing) return resolved;
			missing.unshift(path.basename(existing));
			existing = parent;
		}
	}
}

/**
 * Normalise a path for equality and containment checks: real path, then
 * case-blind on Windows. Git reports real paths, so a root reached through a
 * short name, junction or symlink must be resolved before comparing.
 */
export function normalisePath(p) {
	return foldCase(realPathOf(p));
}

/** True when `child` is `parent` or sits somewhere below it. */
export function isInside(parent, child) {
	return isSameOrInside(normalisePath(parent), normalisePath(child));
}

function sameVolume(a, b) {
	if (process.platform === 'win32') {
		return foldCase(path.parse(path.resolve(a)).root) ===
			foldCase(path.parse(path.resolve(b)).root)
			? true
			: false;
	}
	const nearest = (p) => {
		let dir = path.resolve(p);
		while (!fs.existsSync(dir)) dir = path.dirname(dir);
		return fs.statSync(dir).dev;
	};
	return nearest(a) === nearest(b);
}

function validateName(value, label) {
	if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
		throw new WorkError(
			`${label} "${value ?? ''}" is not usable as a folder name: use letters, digits, ".", "_" or "-", starting with a letter or digit`,
		);
	}
}

export class WorkError extends Error {}

// ── git and gh, replaceable in tests ────────────────────────────────────────

function runProcess(cmd, args, cwd) {
	const r = spawnSync(cmd, args, {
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

export const defaultDeps = {
	git: (args, cwd) => runProcess('git', args, cwd),
	// No `gh` entry: the tracker module runs its own CLI unless a test injects
	// `gh(args, cwd) -> { ok, stdout, stderr }` here (`az(cmd, args, opts)` for Azure Repos).
	now: () => new Date(),
};

// ── configuration and paths ─────────────────────────────────────────────────

export function readConfig(hubRoot) {
	const file = path.join(hubRoot, 'workspace.config.json');
	if (!fs.existsSync(file)) return {};
	try {
		return JSON.parse(fs.readFileSync(file, 'utf-8'));
	} catch (err) {
		throw new WorkError(`could not read ${file}: ${err.message}`);
	}
}

/**
 * The root folder. `workspaces.root` wins (a relative value is relative to
 * the hub folder, not the current folder); otherwise a folder next to the
 * hub's parent folder (a hub at `<dev>/<hub>` gives `<dev>/Agistra.dev-worktrees`).
 * Hubs live in different places, so set `workspaces.root` once per machine
 * when the default is not what you want.
 */
export function resolveRoot(hubRoot, config) {
	const configured = config?.workspaces?.root;
	let root;
	let source;
	if (typeof configured === 'string' && configured.trim() !== '') {
		// `D:foo` (a drive and no slash) is neither absolute nor hub-relative:
		// which folder it names depends on the drive's own current folder.
		if (
			process.platform === 'win32' &&
			/^[a-zA-Z]:(?![\\/])/.test(configured.trim())
		) {
			throw new WorkError(
				`workspaces.root "${configured}" has a drive but no folder separator; use a full path such as D:\\work or a path relative to the hub`,
			);
		}
		root = hubConfigPath(hubRoot, configured);
		source = 'workspaces.root';
	} else {
		root = path.join(path.dirname(path.resolve(hubRoot)), ROOT_FOLDER_NAME);
		source = 'default (next to the hub folder)';
	}
	if (isInside(hubRoot, root)) {
		throw new WorkError(
			`the workspaces root ${root} is inside the hub folder ${hubRoot}; hub tools would scan it. Set workspaces.root to a folder outside the hub`,
		);
	}
	return { root, source };
}

/**
 * The workspaces root, or null when it cannot be worked out (no config, or a
 * root inside the hub). For callers that only want to shorten or resolve a
 * stored path and must not fail because of it.
 */
export function workspacesRootOrNull(hubRoot, config) {
	try {
		return resolveRoot(hubRoot, config ?? readConfig(hubRoot)).root;
	} catch {
		return null;
	}
}

/**
 * When the hub itself sits inside a scratch folder (`<root>/tmp/...`, such as a
 * scratch hub made for a test), the root that scratch folder belongs to.
 * Without this, the default root (next to the hub's parent) would be built a
 * second time inside the scratch folder and the scratch path would read
 * `tmp/Agistra.dev-worktrees/tmp`. Null when the hub is not inside one.
 */
export function enclosingScratchRoot(hubRoot) {
	let dir = path.resolve(hubRoot);
	for (;;) {
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		if (
			foldCase(path.basename(parent)) === foldCase(ROOT_FOLDER_NAME) &&
			foldCase(path.basename(dir)) === SCRATCH_FOLDER_NAME
		)
			return parent;
		dir = parent;
	}
}

/**
 * The shared scratch folder `<root>/tmp[/<name>]`, created if missing. Never
 * falls back to the system temp: when no usable root can be worked out it
 * fails and names the setting. A hub inside a scratch folder uses that
 * folder, unless `workspaces.root` is set.
 */
export function workScratch({ hubRoot, name }) {
	if (name !== undefined) validateName(name, 'scratch name');
	let root;
	try {
		const config = readConfig(hubRoot);
		const configured = config?.workspaces?.root;
		const hasConfigured =
			typeof configured === 'string' && configured.trim() !== '';
		root =
			(!hasConfigured && enclosingScratchRoot(hubRoot)) ||
			resolveRoot(hubRoot, config).root;
	} catch (err) {
		if (!(err instanceof WorkError)) throw err;
		throw new WorkError(
			`no usable workspaces root, so there is no scratch folder (the system temp is not a fallback): ${err.message}. Set workspaces.root in workspace.config.json`,
		);
	}
	const dir =
		name === undefined
			? path.join(root, SCRATCH_FOLDER_NAME)
			: path.join(root, SCRATCH_FOLDER_NAME, name);
	fs.mkdirSync(dir, { recursive: true });
	return { root, path: dir };
}

/** `<root>/<project>/<b|q>-<ticket>` */
export function computePath(root, project, ticket, role) {
	validateName(project, 'project');
	validateName(String(ticket), 'ticket');
	const prefix = ROLE_PREFIX[role];
	if (!prefix) {
		throw new WorkError(`role must be builder or tester, got "${role}"`);
	}
	return path.join(root, project, `${prefix}-${ticket}`);
}

export function entryKey(project, role, ticket) {
	return `${project}/${ROLE_PREFIX[role]}-${ticket}`;
}

function projectInfo(hubRoot, config, project, git) {
	const info = config?.projects?.[project];
	if (!info?.repoPath) {
		const known = Object.entries(config?.projects ?? {})
			.filter(([, v]) => v?.repoPath)
			.map(([k]) => k);
		throw new WorkError(
			`unknown project "${project}": projects.${project}.repoPath is not set in workspace.config.json` +
				(known.length ? ` (known: ${known.join(', ')})` : ''),
		);
	}
	const repoPath = projectRepoPath(hubRoot, info.repoPath);
	if (
		!fs.existsSync(repoPath) ||
		!git(['rev-parse', '--git-dir'], repoPath).ok
	) {
		throw new WorkError(
			`projects.${project}.repoPath is not a git repository: ${repoPath}`,
		);
	}
	return { repoPath, defaultBranch: info.defaultBranch };
}

function detectDefaultBranch(git, repoPath) {
	const head = git(
		['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
		repoPath,
	);
	if (head.ok && head.stdout.startsWith('origin/')) {
		return head.stdout.slice('origin/'.length);
	}
	for (const name of ['develop', 'main', 'master']) {
		if (
			git(
				['show-ref', '--verify', '--quiet', `refs/remotes/origin/${name}`],
				repoPath,
			).ok ||
			git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], repoPath)
				.ok
		) {
			return name;
		}
	}
	throw new WorkError(
		`could not detect the default branch of ${repoPath}; set projects.<name>.defaultBranch in workspace.config.json`,
	);
}

// ── registry ────────────────────────────────────────────────────────────────

const RAW = Symbol('raw registry entry');

function slashed(p) {
	return p.split(path.sep).join('/');
}

/** A stored path (relative to `root`, or absolute) as an absolute path. */
export function resolveStoredPath(root, stored) {
	if (typeof stored !== 'string' || stored === '') return stored;
	return path.isAbsolute(stored) ? stored : path.resolve(root, stored);
}

/** `p` relative to `root` with `/` separators; unchanged when it is outside the root. */
export function toStoredPath(root, p) {
	const rel = relativeInside(path.resolve(root), path.resolve(p));
	return rel === null || rel === '' ? p : slashed(rel);
}

/** A hub path relative to `root` (for example `../hub`); unchanged on another drive. */
function toStoredHub(root, hub) {
	const rel = path.relative(path.resolve(root), path.resolve(hub));
	return path.isAbsolute(rel) ? hub : slashed(rel);
}

/**
 * The entry as it is written to disk: `path` and `hub` relative to the root.
 * An entry read from disk and not copied keeps the text it was read with, so
 * a write converts only the entries it touches.
 */
function storedEntry(root, entry) {
	if (entry[RAW]) return entry[RAW];
	return {
		...entry,
		path: toStoredPath(root, entry.path),
		hub: toStoredHub(root, entry.hub),
	};
}

/**
 * Entries come back with absolute `path` and `hub`, whether the file holds
 * relative or absolute text. Copy an entry (spread) to mark it as changed.
 */
export function readRegistry(root) {
	const file = path.join(root, REGISTRY_FILE);
	if (!fs.existsSync(file)) return { version: 1, entries: [] };
	try {
		const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
		if (!Array.isArray(parsed.entries))
			throw new Error('entries is not a list');
		parsed.entries = parsed.entries.map((raw) => {
			const entry = {
				...raw,
				path: resolveStoredPath(root, raw.path),
				hub: resolveStoredPath(root, raw.hub),
			};
			Object.defineProperty(entry, RAW, { value: raw });
			return entry;
		});
		return parsed;
	} catch (err) {
		throw new WorkError(`could not read the registry ${file}: ${err.message}`);
	}
}

/** The registry as `writeRegistry` writes it to disk. */
export function registryText(root, registry) {
	const out = {
		...registry,
		entries: registry.entries.map((e) => storedEntry(root, e)),
	};
	return JSON.stringify(out, null, 2) + '\n';
}

const REGISTRY_LOCK_ATTEMPTS = 200;
const REGISTRY_LOCK_STALE_MS = 30 * 1000;
const RENAME_ATTEMPTS = 8;

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write the registry atomically: temp file, then rename (a Windows EPERM/EBUSY rename is retried). */
export function writeRegistry(root, registry, fsMod = fs) {
	fsMod.mkdirSync(root, { recursive: true });
	const file = path.join(root, REGISTRY_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		fsMod.writeFileSync(tmp, registryText(root, registry), 'utf-8');
		for (let attempt = 1; ; attempt++) {
			try {
				fsMod.renameSync(tmp, file);
				return;
			} catch (err) {
				const transient = err.code === 'EPERM' || err.code === 'EBUSY';
				if (!transient || attempt >= RENAME_ATTEMPTS) throw err;
				sleepSync(10 * attempt);
			}
		}
	} catch (err) {
		try {
			fsMod.unlinkSync(tmp);
		} catch {
			// no temp file left
		}
		throw err;
	}
}

/**
 * Change the registry under its lock: `change(registry)` gets the registry as
 * it is on disk now (re-read inside the lock), mutates it, and the result is
 * written atomically. A lock older than REGISTRY_LOCK_STALE_MS belonged to a
 * writer that died and is taken over.
 */
export function updateRegistry(root, change, fsMod = fs) {
	return withFileLock(
		path.join(root, `${REGISTRY_FILE}.lock`),
		() => {
			const registry = readRegistry(root);
			const result = change(registry);
			writeRegistry(root, registry, fsMod);
			return result;
		},
		fsMod,
	);
}

/** Run `fn` holding the lock file `lockPath` (created with `wx`; a stale one is taken over). */
export function withFileLock(lockPath, fn, fsMod = fs) {
	fsMod.mkdirSync(path.dirname(lockPath), { recursive: true });
	let fd = null;
	for (let i = 0; i < REGISTRY_LOCK_ATTEMPTS && fd === null; i++) {
		try {
			fd = fsMod.openSync(lockPath, 'wx');
		} catch (err) {
			if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
			try {
				const age = Date.now() - fsMod.statSync(lockPath).mtimeMs;
				if (age > REGISTRY_LOCK_STALE_MS) fsMod.unlinkSync(lockPath);
			} catch {
				// released between the attempt and the check
			}
			sleepSync(5 + Math.floor(Math.random() * 20));
		}
	}
	if (fd === null) {
		throw new WorkError(`${lockPath} is held by another process; try again`);
	}
	try {
		return fn();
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

// ── stale entries (hub folder gone) ─────────────────────────────────────────

const RELATIVE_WORKTREES_MIN_GIT = [2, 48];

/** True when the installed git is 2.48 or newer (`git worktree add --relative-paths`). */
export function gitSupportsRelativePaths(git) {
	const v = git(['--version']);
	if (!v.ok) return false;
	const m = /(\d+)\.(\d+)/.exec(v.stdout);
	if (!m) return false;
	const [maj, min] = [Number(m[1]), Number(m[2])];
	const [needMaj, needMin] = RELATIVE_WORKTREES_MIN_GIT;
	return maj > needMaj || (maj === needMaj && min >= needMin);
}

function hubExists(hub) {
	return fs.existsSync(path.join(hub, 'workspace.config.json'));
}

function gitCommonDir(git, dir) {
	const r = git(
		['rev-parse', '--path-format=absolute', '--git-common-dir'],
		dir,
	);
	return r.ok ? normalisePath(r.stdout) : null;
}

/** Is `dir` a working copy of `entry`'s project, of the entry's role? */
function isWorkingCopyOf(entry, dir, git) {
	const dotGit = path.join(dir, '.git');
	let stat;
	try {
		stat = fs.statSync(dotGit);
	} catch {
		return false;
	}
	if (entry.role === 'tester') return stat.isDirectory();
	if (!stat.isFile()) return false;
	if (!/^gitdir:.*worktrees/m.test(fs.readFileSync(dotGit, 'utf-8')))
		return false;
	// When git can still follow the link, it must lead to this project's repo.
	const there = gitCommonDir(git, dir);
	const here = entry.repoPath ? gitCommonDir(git, entry.repoPath) : null;
	return !there || !here || there === here;
}

/**
 * Where an entry stands relative to this hub:
 *   { kind: 'mine' }               the entry names this hub
 *   { kind: 'other' }              another hub that exists owns it
 *   { kind: 'moved', found }       its hub is gone; the folder sits under this root
 *   { kind: 'abandoned' }          its hub is gone; its recorded folder still exists
 *   { kind: 'orphaned' }           its hub and its folder are both gone
 */
export function classifyEntry(entry, { hubRoot, root, git }) {
	if (normalisePath(entry.hub) === normalisePath(hubRoot))
		return { kind: 'mine' };
	if (hubExists(entry.hub)) return { kind: 'other' };
	let found = null;
	try {
		found = computePath(root, entry.project, entry.ticket, entry.role);
	} catch {
		// a name this command would not create: nothing to find
	}
	if (found && fs.existsSync(found) && isWorkingCopyOf(entry, found, git)) {
		return { kind: 'moved', found };
	}
	if (fs.existsSync(entry.path)) return { kind: 'abandoned' };
	return { kind: 'orphaned' };
}

/**
 * Re-home a moved entry: point it at this hub and the folder found under this
 * root, and have git repair its own link. Never touches the folder's contents.
 */
function rehome(entry, found, { hubRoot, root, git }) {
	if (entry.role === 'builder') {
		const repaired = git(['worktree', 'repair', found], entry.repoPath);
		if (!repaired.ok) {
			throw new WorkError(
				`git worktree repair ${found} failed: ${repaired.stderr}`,
			);
		}
	}
	const next = { ...entry, hub: path.resolve(hubRoot), path: found };
	updateRegistry(root, (fresh) => {
		fresh.entries = fresh.entries.map((e) => (e.key === entry.key ? next : e));
	});
	return next;
}

/**
 * `work repair`: re-home every moved entry; list orphaned ones. Without
 * `confirm` nothing is written. It never removes anything.
 */
export function workRepair(opts, deps = defaultDeps) {
	const { hubRoot, confirm } = opts;
	const config = opts.config ?? readConfig(hubRoot);
	const { root } = resolveRoot(hubRoot, config);
	const registry = readRegistry(root);
	const moved = [];
	const orphaned = [];
	const repaired = [];
	const failed = [];
	for (const entry of [...registry.entries]) {
		const c = classifyEntry(entry, { hubRoot, root, git: deps.git });
		if (c.kind === 'orphaned' || c.kind === 'abandoned') orphaned.push(entry);
		if (c.kind !== 'moved') continue;
		moved.push({ ...entry, found: c.found });
		if (!confirm) continue;
		try {
			repaired.push(rehome(entry, c.found, { hubRoot, root, git: deps.git }));
		} catch (err) {
			failed.push({ ...entry, error: err.message });
		}
	}
	return {
		root,
		moved,
		orphaned,
		repaired,
		failed,
		confirmed: Boolean(confirm),
	};
}

// ── work new ────────────────────────────────────────────────────────────────

function defaultBuilderBranch(ticket) {
	return /^\d+$/.test(String(ticket))
		? `feat/issue-${ticket}`
		: `feat/${ticket}`;
}

/**
 * Turn a --base value into a commit. Accepts a local branch, a remote branch
 * (`origin/x`, or a plain `x` that exists only on origin), a tag or a commit,
 * fetching from origin when the name is not known locally. Throws when it is
 * none of these: it never falls back to another start point.
 */
function resolveBase(deps, repoPath, base, hasOrigin, warnings) {
	const commitOf = (ref) => {
		const r = deps.git(
			['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
			repoPath,
		);
		return r.ok && r.stdout ? r.stdout.split('\n')[0].trim() : undefined;
	};
	const fetchName = (name) => {
		const f = deps.git(['fetch', 'origin', name], repoPath);
		if (!f.ok) return undefined;
		return commitOf('FETCH_HEAD');
	};
	const value = String(base);
	if (!value.trim() || value.startsWith('-')) {
		throw new WorkError(`--base "${value}" is not a branch, tag or commit`);
	}
	// An explicit remote name is refreshed first: a stale tracking branch would
	// otherwise start the copy on an old commit.
	if (hasOrigin && value.startsWith('origin/')) {
		const name = value.slice('origin/'.length);
		const fresh = name ? fetchName(name) : undefined;
		if (fresh) return commitOf(value) ?? fresh;
		const known = commitOf(value);
		if (known) {
			warnings.push(
				`git fetch origin ${name} failed; using the local copy of ${value}`,
			);
			return known;
		}
	}
	const local = commitOf(value);
	const isLocalBranch = deps.git(
		['show-ref', '--verify', '--quiet', `refs/heads/${value}`],
		repoPath,
	).ok;
	if (local && isLocalBranch && hasOrigin) {
		// A copy starts from what is on origin, not from a stale local branch.
		const f = deps.git(['fetch', 'origin', `refs/heads/${value}`], repoPath);
		const remote = f.ok ? commitOf('FETCH_HEAD') : undefined;
		if (remote) {
			if (remote !== local) {
				warnings.push(
					`local branch ${value} is at ${local} but origin/${value} is at ${remote}; using origin's ${remote}`,
				);
			}
			return remote;
		}
		warnings.push(
			`origin has no branch ${value} (or the fetch failed); using the local branch at ${local}`,
		);
		return local;
	}
	if (local) return local;
	if (hasOrigin) {
		const tracked = commitOf(`origin/${value}`);
		if (tracked) return tracked;
		const fetched = fetchName(value);
		if (fetched) return fetched;
	}
	throw new WorkError(
		`--base "${value}" is not a local branch, a remote branch, a tag or a commit${hasOrigin ? ' (also tried fetching it from origin)' : ' (this repository has no origin to fetch from)'}; nothing was created`,
	);
}

/**
 * Create (or find) the working copy for one ticket and role.
 * Idempotent: a second call for the same hub, project, ticket and role reports
 * the existing entry and creates nothing.
 */
export function workNew(opts, deps = defaultDeps) {
	const { hubRoot, ticket, role } = opts;
	const config = opts.config ?? readConfig(hubRoot);
	// A renamed project's old name (projects.<name>.aliases) works here too.
	const project = canonicalProjectName(config, opts.project);
	const { root } = resolveRoot(hubRoot, config);
	const target = computePath(root, project, ticket, role);
	const key = entryKey(project, role, ticket);
	const hub = path.resolve(hubRoot);
	const warnings = [];

	const registry = readRegistry(root);
	let owned = registry.entries.find((e) => e.key === key);
	if (owned) {
		const standing = classifyEntry(owned, {
			hubRoot: hub,
			root,
			git: deps.git,
		});
		if (standing.kind === 'other') {
			throw new WorkError(
				`${target} is owned by another hub (${owned.hub}); refusing to touch it. Pick a different ticket id, or ask the team lead to remove the entry from ${path.join(root, REGISTRY_FILE)}`,
			);
		}
		if (standing.kind === 'moved') {
			owned = rehome(owned, standing.found, {
				hubRoot: hub,
				root,
				git: deps.git,
			});
		} else if (standing.kind === 'orphaned' || standing.kind === 'abandoned') {
			// Its hub is gone: take the name over.
			owned = undefined;
		}
	}
	if (owned && fs.existsSync(target)) {
		return { status: 'existing', ...owned, warnings };
	}
	if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
		throw new WorkError(
			`${target} exists but is not in the registry; refusing to use a folder this command did not create`,
		);
	}

	const { repoPath, defaultBranch: configuredDefault } = projectInfo(
		opts.hubRoot,
		config,
		project,
		deps.git,
	);
	const defaultBranch =
		configuredDefault ?? detectDefaultBranch(deps.git, repoPath);

	if (target.length + LONGEST_RELATIVE_PATH_ALLOWANCE > PATH_LENGTH_WARN) {
		warnings.push(
			`path is long (${target.length} characters); a deep node_modules path could pass the Windows limit. Use a shorter workspaces.root`,
		);
	}

	const hasOrigin = deps.git(['remote', 'get-url', 'origin'], repoPath);
	if (hasOrigin.ok) {
		const fetched = deps.git(['fetch', 'origin', defaultBranch], repoPath);
		if (!fetched.ok) {
			warnings.push(
				`git fetch origin ${defaultBranch} failed (${fetched.stderr.split('\n')[0]}); using the local copy of the branch`,
			);
		}
	}
	const remoteRef = `origin/${defaultBranch}`;
	if (
		opts.base !== undefined &&
		opts.base !== null &&
		role === 'tester' &&
		(opts.ref || opts.branch)
	) {
		throw new WorkError(
			'--base cannot be combined with --ref or --branch for a tester copy: --base starts it detached at that commit, --ref and --branch check out a branch',
		);
	}
	// Resolved before anything is created, so an unknown base leaves nothing behind.
	const baseCommit =
		opts.base !== undefined && opts.base !== null
			? resolveBase(deps, repoPath, opts.base, hasOrigin.ok, warnings)
			: undefined;
	const startPoint =
		baseCommit ??
		(deps.git(['rev-parse', '--verify', '--quiet', remoteRef], repoPath).ok
			? remoteRef
			: defaultBranch);

	fs.mkdirSync(path.dirname(target), { recursive: true });
	let branch;

	if (role === 'builder') {
		branch = opts.branch ?? defaultBuilderBranch(ticket);
		deps.git(['worktree', 'prune'], repoPath);
		const exists = deps.git(
			['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
			repoPath,
		).ok;
		const rel = gitSupportsRelativePaths(deps.git) ? ['--relative-paths'] : [];
		if (exists && baseCommit) {
			warnings.push(
				`branch ${branch} already exists, so --base ${opts.base} was not used; the copy is on ${branch} as it is`,
			);
		}
		const args = exists
			? ['worktree', 'add', ...rel, target, branch]
			: [
					'worktree',
					'add',
					...rel,
					'--no-track',
					'-b',
					branch,
					target,
					startPoint,
				];
		// git edits the repo's .git/config while adding a worktree, so two adds
		// at once can fail on its lock: one add at a time.
		const added = withFileLock(
			path.join(root, 'work-new-git.lock'),
			() => deps.git(args, repoPath),
			deps.fs ?? fs,
		);
		if (!added.ok) {
			throw new WorkError(`git worktree add failed: ${added.stderr}`);
		}
	} else {
		branch = baseCommit ? null : (opts.ref ?? opts.branch ?? defaultBranch);
		const cloneArgs = ['clone', '--local'];
		if (!sameVolume(repoPath, target)) cloneArgs.push('--no-hardlinks');
		cloneArgs.push(repoPath, target);
		const cloned = deps.git(cloneArgs, undefined);
		if (!cloned.ok) {
			throw new WorkError(`git clone failed: ${cloned.stderr}`);
		}
		// Point the clone at the real remote so the PR branch can be fetched.
		if (hasOrigin.ok) {
			deps.git(['remote', 'set-url', 'origin', hasOrigin.stdout], target);
			const f = deps.git(['fetch', 'origin'], target);
			if (!f.ok) {
				warnings.push(
					`git fetch origin in the clone failed (${f.stderr.split('\n')[0]}); the branch may only exist locally`,
				);
			}
		}
		let checked = baseCommit
			? deps.git(['checkout', '--detach', baseCommit], target)
			: deps.git(['checkout', branch], target);
		if (!checked.ok && !baseCommit) {
			checked = deps.git(
				['checkout', '-B', branch, `origin/${branch}`],
				target,
			);
		}
		if (!checked.ok) {
			// The clone is ours (the path was absent or empty); remove it so a retry is not blocked.
			fs.rmSync(target, { recursive: true, force: true });
			throw new WorkError(
				`${baseCommit ? `base "${opts.base}"` : `branch "${branch}"`} was not found on origin or in ${repoPath}, so no tester copy was created (${checked.stderr.split('\n')[0]})`,
			);
		}
	}

	const entry = {
		key,
		project,
		ticket: String(ticket),
		role,
		branch,
		path: target,
		repoPath,
		hub,
		createdAt: deps.now().toISOString(),
	};
	try {
		updateRegistry(
			root,
			(fresh) => {
				fresh.entries = fresh.entries.filter((e) => e.key !== key);
				fresh.entries.push(entry);
			},
			deps.fs ?? fs,
		);
	} catch (err) {
		// The registry write failed after this run created the copy: remove only
		// that copy, so the retry is not blocked by an unregistered folder.
		if (role === 'builder') {
			deps.git(['worktree', 'remove', '--force', target], repoPath);
			deps.git(['worktree', 'prune'], repoPath);
		}
		fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
		throw new WorkError(
			`could not record ${target} in the registry (${err.message}); the copy this run created was removed, so run the command again`,
		);
	}
	return { status: 'created', ...entry, warnings };
}

// ── work list ───────────────────────────────────────────────────────────────

function prState(deps, entry, cwd = entry.path, hubRoot) {
	if (!entry.branch) return { state: 'none' };
	return activeTracker(hubRoot ? { hubRoot } : {}).latestBranchPr(
		{ branch: entry.branch, cwd },
		{
			run: deps.gh,
			// Azure Repos: its own runner (a test injects one) and the git remote of `cwd`.
			azRun: deps.az,
			git: (args) => deps.git(args, cwd),
			...(hubRoot ? { hubRoot } : {}),
		},
	);
}

/** Newest of the folder's own mtime and its git bookkeeping files. */
export function lastTouched(entryPath) {
	const times = [];
	for (const p of [
		entryPath,
		path.join(entryPath, '.git'),
		path.join(entryPath, '.git', 'index'),
		path.join(entryPath, '.git', 'HEAD'),
	]) {
		try {
			times.push(fs.statSync(p).mtimeMs);
		} catch {
			// not there
		}
	}
	return times.length ? new Date(Math.max(...times)) : null;
}

// ── leftover worktrees ──────────────────────────────────────────────────────

export const ACTION_OTHER_HUB = 'owned by another hub';
export const ACTION_SAFE = 'safe to remove';
export const ACTION_KEEP = 'keep: unmerged work';

/**
 * Worktrees git lists for `repoPath`, main checkout first. Empty when git
 * fails. `prunable` marks one whose folder is already gone.
 */
export function listWorktrees(git, repoPath) {
	const r = git(['worktree', 'list', '--porcelain'], repoPath);
	if (!r.ok) return [];
	return parseWorktreeList(r.stdout);
}

/**
 * The output of `git worktree list --porcelain` as { path, branch, head,
 * prunable }, main checkout first. For a caller that must tell a failed
 * query from an empty one, so it runs git itself.
 */
export function parseWorktreeList(stdout) {
	return stdout
		.split(/\r?\n\r?\n/)
		.map((block) => {
			const wt = /^worktree (.+)$/m.exec(block);
			if (!wt) return null;
			const branch = /^branch refs\/heads\/(.+)$/m.exec(block);
			const head = /^HEAD (\S+)$/m.exec(block);
			return {
				path: wt[1],
				branch: branch ? branch[1] : null,
				head: head ? head[1] : null,
				prunable: /^prunable/m.test(block),
			};
		})
		.filter(Boolean);
}

/**
 * The folder above `wtPath` whose registry lists `wtPath`, when that is not
 * this hub's root. A folder name alone is not proof: only a registry entry
 * for the exact path counts.
 */
function otherRootListing(wtPath, ownRoot) {
	const target = normalisePath(wtPath);
	const own = normalisePath(ownRoot);
	let dir = path.dirname(path.resolve(wtPath));
	for (;;) {
		if (
			normalisePath(dir) !== own &&
			fs.existsSync(path.join(dir, REGISTRY_FILE))
		) {
			try {
				const found = readRegistry(dir).entries.some(
					(e) => normalisePath(e.path) === target,
				);
				if (found) return dir;
			} catch {
				// unreadable registry: it proves nothing
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Each configured project's worktrees that this hub's registry does not
 * list (the main checkout, folders git already lost and the hub's own folder
 * excluded). `otherRoot` is set when another root's registry lists the path.
 */
export function listUnregisteredWorktrees({ hubRoot, config, root, git }) {
	let registered;
	try {
		registered = new Set(
			readRegistry(root).entries.map((e) => normalisePath(e.path)),
		);
	} catch {
		registered = new Set();
	}
	const out = [];
	for (const [project, info] of Object.entries(config?.projects ?? {})) {
		const repoPath = projectRepoPath(hubRoot, info?.repoPath);
		if (!repoPath || !fs.existsSync(repoPath)) continue;
		const [, ...others] = listWorktrees(git, repoPath);
		for (const w of others) {
			if (w.prunable) continue;
			if (registered.has(normalisePath(w.path))) continue;
			if (isInside(w.path, hubRoot)) continue;
			out.push({
				project,
				repoPath,
				defaultBranch: info.defaultBranch,
				path: path.resolve(w.path),
				branch: w.branch,
				head: w.head,
				otherRoot: otherRootListing(w.path, root),
			});
		}
	}
	return out;
}

function isMerged(git, repoPath, ref, defaultBranch) {
	if (!ref || !defaultBranch) return false;
	return [
		`refs/heads/${defaultBranch}`,
		`refs/remotes/origin/${defaultBranch}`,
	].some(
		(into) =>
			git(['show-ref', '--verify', '--quiet', into], repoPath).ok &&
			git(['merge-base', '--is-ancestor', ref, into], repoPath).ok,
	);
}

/** Unregistered worktrees with a suggested action each. */
export function listLeftovers({ hubRoot, config, root, pr }, deps) {
	const defaults = new Map();
	return listUnregisteredWorktrees({
		hubRoot,
		config,
		root,
		git: deps.git,
	}).map((w) => {
		if (w.otherRoot) {
			return {
				...w,
				dirty: null,
				pr: { state: 'not checked' },
				action: ACTION_OTHER_HUB,
				reason: `listed in the registry at ${w.otherRoot}`,
			};
		}
		if (!defaults.has(w.repoPath)) {
			let d = w.defaultBranch;
			if (!d) {
				try {
					d = detectDefaultBranch(deps.git, w.repoPath);
				} catch {
					d = null;
				}
			}
			defaults.set(w.repoPath, d);
		}
		const s = deps.git(['status', '--porcelain'], w.path);
		const dirty = s.ok ? s.stdout !== '' : null;
		const merged = isMerged(
			deps.git,
			w.repoPath,
			w.branch ?? w.head,
			defaults.get(w.repoPath),
		);
		let prInfo = { state: 'not checked' };
		if (!merged && pr !== false && w.branch) {
			prInfo = prState(deps, { branch: w.branch }, w.repoPath, hubRoot);
		}
		const done =
			merged || prInfo.state === 'MERGED' || prInfo.state === 'CLOSED';
		let action = ACTION_KEEP;
		let reason = 'branch not merged and no merged or closed pull request';
		if (dirty !== false) {
			reason = dirty ? 'uncommitted changes' : 'state could not be read';
		} else if (done) {
			action = ACTION_SAFE;
			reason = merged
				? 'branch merged'
				: `pull request ${prInfo.state.toLowerCase()}`;
		}
		return { ...w, dirty, pr: prInfo, action, reason };
	});
}

export function workList(opts, deps = defaultDeps) {
	const { hubRoot } = opts;
	const config = opts.config ?? readConfig(hubRoot);
	const { root } = resolveRoot(hubRoot, config);
	const registry = readRegistry(root);
	const rows = registry.entries.map((entry) => {
		const standing = classifyEntry(entry, {
			hubRoot,
			root,
			git: deps.git,
		});
		if (standing.kind !== 'mine' && standing.kind !== 'other') {
			// Its hub is gone; nothing under the recorded path is read.
			return {
				...entry,
				present: false,
				dirty: null,
				stale: standing.kind,
				found: standing.found ?? null,
				pr: { state: 'not checked' },
				lastTouched: null,
			};
		}
		const present = fs.existsSync(entry.path);
		let currentBranch = entry.branch;
		let dirty = null;
		if (present) {
			const b = deps.git(['rev-parse', '--abbrev-ref', 'HEAD'], entry.path);
			if (b.ok) currentBranch = b.stdout;
			const s = deps.git(['status', '--porcelain'], entry.path);
			dirty = s.ok ? s.stdout !== '' : null;
		}
		const pr =
			present && opts.pr !== false
				? prState(
						deps,
						{ ...entry, branch: currentBranch },
						entry.path,
						hubRoot,
					)
				: { state: present ? 'not checked' : 'none' };
		return {
			...entry,
			branch: currentBranch,
			present,
			dirty,
			pr,
			lastTouched: present
				? (lastTouched(entry.path)?.toISOString() ?? null)
				: null,
		};
	});
	const leftovers =
		opts.leftovers === false
			? []
			: listLeftovers({ hubRoot, config, root, pr: opts.pr }, deps);
	return { root, rows, leftovers };
}

function stateText(r) {
	if (r.stale === 'moved') return 'moved (run work repair)';
	if (r.stale === 'abandoned')
		return `hub ${r.hub} not found, folder still exists (may hold unsaved work; not removed)`;
	if (r.stale === 'orphaned')
		return `orphaned: hub and worktree gone (hub ${r.hub} not found; work clean --merged --yes drops the entry)`;
	return !r.present ? 'missing' : r.dirty ? 'uncommitted changes' : 'clean';
}

function formatLeftovers(leftovers) {
	if (leftovers.length === 0) return [];
	const header = ['PROJECT', 'BRANCH', 'ACTION', 'PATH'];
	const lines = leftovers.map((l) => [
		l.project,
		l.branch ?? '(detached)',
		l.action,
		l.path,
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...lines.map((l) => String(l[i]).length)),
	);
	const fmt = (cols) =>
		cols
			.map((c, i) => String(c).padEnd(widths[i]))
			.join('  ')
			.trimEnd();
	return [
		'',
		"Leftover working copies (not in this hub's registry):",
		fmt(header),
		...lines.map(fmt),
		'Remove the "safe to remove" ones with: npm run work -- clean --leftover (dry run; the team lead adds --yes).',
	];
}

function formatRows(rows) {
	if (rows.length === 0) return ['(no entries)'];
	const header = ['PROJECT', 'ROLE', 'TICKET', 'BRANCH', 'PR', 'STATE', 'PATH'];
	const lines = rows.map((r) => [
		r.project,
		r.role,
		r.ticket,
		r.branch ?? '',
		r.pr?.number ? `#${r.pr.number} ${r.pr.state}` : (r.pr?.state ?? ''),
		stateText(r),
		r.found ?? r.path,
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...lines.map((l) => String(l[i]).length)),
	);
	const fmt = (cols) =>
		cols
			.map((c, i) => String(c).padEnd(widths[i]))
			.join('  ')
			.trimEnd();
	return [fmt(header), ...lines.map(fmt)];
}

// ── work clean ──────────────────────────────────────────────────────────────

/**
 * `clean --leftover`: remove the unregistered worktrees marked "safe to
 * remove" (git worktree remove, then prune). Never forces, so a dirty or
 * locked worktree stays; unmerged and other-hub worktrees are only listed.
 */
function workCleanLeftover(opts, deps) {
	const { hubRoot, confirm } = opts;
	const config = opts.config ?? readConfig(hubRoot);
	const { root } = resolveRoot(hubRoot, config);
	const plan = listLeftovers({ hubRoot, config, root, pr: true }, deps).map(
		(l) => ({
			...l,
			action: l.action === ACTION_SAFE ? 'remove' : 'skip',
			reason: l.action === ACTION_SAFE ? l.reason : `${l.action}: ${l.reason}`,
		}),
	);
	const removed = [];
	const failed = [];
	if (confirm) {
		for (const item of plan.filter((p) => p.action === 'remove')) {
			const r = deps.git(['worktree', 'remove', item.path], item.repoPath);
			if (r.ok) removed.push(item);
			else failed.push({ ...item, error: r.stderr });
		}
		for (const repo of new Set(plan.map((p) => p.repoPath))) {
			deps.git(['worktree', 'prune'], repo);
		}
	}
	return { root, plan, removed, failed, confirmed: Boolean(confirm) };
}

export function workClean(opts, deps = defaultDeps) {
	if (opts.leftover) return workCleanLeftover(opts, deps);
	const { hubRoot, confirm } = opts;
	const config = opts.config ?? readConfig(hubRoot);
	const { root } = resolveRoot(hubRoot, config);
	const { rows } = workList(
		{ hubRoot, config, pr: true, leftovers: false },
		deps,
	);
	const mergedTickets = new Set(
		rows
			.filter((r) => r.pr?.state === 'MERGED')
			.map((r) => `${r.project}/${r.ticket}`),
	);
	const plan = [];
	for (const r of rows) {
		if (r.stale === 'moved') {
			plan.push({
				...r,
				action: 'skip',
				reason: 'moved with its hub folder; run work repair first',
			});
		} else if (r.stale === 'abandoned') {
			plan.push({
				...r,
				action: 'skip',
				reason: `hub ${r.hub} not found, but the worktree folder ${r.path} still exists and may hold unsaved work`,
			});
		} else if (r.stale === 'orphaned') {
			plan.push({
				...r,
				action: 'remove',
				reason: `orphaned: hub and worktree gone (hub ${r.hub} not found); drop the registry entry and prune git`,
			});
		} else if (normalisePath(r.hub) !== normalisePath(hubRoot)) {
			plan.push({
				...r,
				action: 'skip',
				reason: `owned by another hub (${r.hub})`,
			});
		} else if (!r.present) {
			plan.push({
				...r,
				action: 'remove',
				reason: 'folder is gone; drop the registry entry and prune git',
			});
		} else if (
			r.pr?.state === 'MERGED' ||
			mergedTickets.has(`${r.project}/${r.ticket}`)
		) {
			if (r.dirty !== false) {
				plan.push({
					...r,
					action: 'skip',
					reason: r.dirty
						? 'merged, but has uncommitted changes'
						: 'merged, but state could not be read',
				});
			} else if (!isInside(path.join(root, r.project), r.path)) {
				plan.push({ ...r, action: 'skip', reason: 'path is outside the root' });
			} else {
				plan.push({ ...r, action: 'remove', reason: 'pull request merged' });
			}
		}
	}

	const removed = [];
	const failed = [];
	if (confirm) {
		for (const item of plan.filter((p) => p.action === 'remove')) {
			let ok = true;
			let error = '';
			if (item.present) {
				if (item.role === 'builder') {
					const r = deps.git(['worktree', 'remove', item.path], item.repoPath);
					ok = r.ok;
					error = r.stderr;
				} else {
					try {
						fs.rmSync(item.path, {
							recursive: true,
							force: true,
							maxRetries: 3,
						});
					} catch (err) {
						ok = false;
						error = err.message;
					}
				}
			}
			if (ok) {
				removed.push(item);
			} else {
				failed.push({ ...item, error });
			}
		}
		const gone = new Set(removed.map((r) => r.key));
		updateRegistry(root, (fresh) => {
			fresh.entries = fresh.entries.filter((e) => !gone.has(e.key));
		});
		for (const repo of new Set(plan.map((p) => p.repoPath))) {
			if (repo && fs.existsSync(repo)) deps.git(['worktree', 'prune'], repo);
		}
	}
	return { root, plan, removed, failed, confirmed: Boolean(confirm) };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function takeFlag(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return undefined;
	const value = args[i + 1];
	args.splice(i, 2);
	if (value === undefined) throw new WorkError(`${name} needs a value`);
	return value;
}
function takeSwitch(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return false;
	args.splice(i, 1);
	return true;
}

const USAGE = `Usage:
  npm run work -- new <project> <ticket> builder|tester [--branch <b>] [--base <ref>] [--ref <r>]
  npm run work -- list [--json] [--no-pr]
  npm run work -- clean --merged [--yes]
  npm run work -- clean --leftover [--yes]
  npm run work -- repair [--yes]
  npm run work -- root
  npm run work -- scratch [<name>]
Add --hub <folder> to use another hub's workspace.config.json.`;

export function runCli(
	argv,
	deps = defaultDeps,
	out = (s) => process.stdout.write(s + '\n'),
) {
	const args = [...argv];
	try {
		const hubRoot = takeFlag(args, '--hub') ?? DEFAULT_HUB_ROOT;
		const command = args.shift();
		if (command === 'new') {
			const branch = takeFlag(args, '--branch');
			const base = takeFlag(args, '--base');
			const ref = takeFlag(args, '--ref');
			const [project, ticket, role] = args;
			if (!project || !ticket || !role || args.length > 3)
				throw new WorkError(USAGE);
			if (!ROLE_PREFIX[role])
				throw new WorkError(`role must be builder or tester, got "${role}"`);
			const result = workNew(
				{ hubRoot, project, ticket, role, branch, base, ref },
				deps,
			);
			out(JSON.stringify(result, null, 2));
			return 0;
		}
		if (command === 'root') {
			const config = readConfig(hubRoot);
			out(JSON.stringify(resolveRoot(hubRoot, config), null, 2));
			return 0;
		}
		if (command === 'scratch') {
			if (args.length > 1) throw new WorkError(USAGE);
			out(workScratch({ hubRoot, name: args[0] }).path);
			return 0;
		}
		if (command === 'list') {
			const json = takeSwitch(args, '--json');
			const pr = !takeSwitch(args, '--no-pr');
			const { root, rows, leftovers } = workList({ hubRoot, pr }, deps);
			if (json) out(JSON.stringify({ root, rows, leftovers }, null, 2));
			else {
				out(`Root: ${root}`);
				for (const l of formatRows(rows)) out(l);
				for (const l of formatLeftovers(leftovers)) out(l);
			}
			return 0;
		}
		if (command === 'clean') {
			const merged = takeSwitch(args, '--merged');
			const leftover = takeSwitch(args, '--leftover');
			const confirm = takeSwitch(args, '--yes');
			if (merged === leftover) {
				throw new WorkError(
					`clean needs exactly one of --merged or --leftover\n${USAGE}`,
				);
			}
			const res = workClean({ hubRoot, confirm, leftover }, deps);
			out(`Root: ${res.root}`);
			if (res.plan.length === 0) out('Nothing to clean.');
			for (const p of res.plan) {
				const verb =
					p.action === 'remove'
						? res.confirmed
							? 'REMOVE'
							: 'would remove'
						: 'skip';
				const name = leftover
					? `${p.project}/${p.branch ?? '(detached)'}`
					: `${p.project}/${p.role === 'builder' ? 'b' : 'q'}-${p.ticket}`;
				out(`${verb}  ${name}  ${p.path}  (${p.reason})`);
			}
			for (const f of res.failed) out(`FAILED  ${f.path}: ${f.error}`);
			const orphans = res.plan.filter((p) => p.stale === 'orphaned').length;
			if (orphans > 0) {
				out(
					`${orphans} orphaned ${orphans === 1 ? 'entry' : 'entries'} (hub and worktree gone)`,
				);
			}
			if (!res.confirmed) {
				out(
					'Dry run: nothing was removed. The team lead re-runs with --yes to remove the entries marked "would remove".',
				);
			} else {
				out(
					`Removed ${res.removed.length}, failed ${res.failed.length}. Branches are kept.`,
				);
			}
			return res.failed.length ? 1 : 0;
		}
		if (command === 'repair') {
			const confirm = takeSwitch(args, '--yes');
			const res = workRepair({ hubRoot, confirm }, deps);
			out(`Root: ${res.root}`);
			if (res.moved.length + res.orphaned.length === 0) {
				out('Nothing to repair.');
			}
			for (const m of res.moved) {
				out(
					`${res.confirmed ? 'RE-HOMED' : 'would re-home'}  ${m.key}  ${m.found}  (hub was ${m.hub})`,
				);
			}
			for (const o of res.orphaned) {
				out(
					`orphaned  ${o.key}  (hub ${o.hub} not found, no folder under the root; npm.cmd run work -- clean --merged removes it once its pull request is merged or closed)`,
				);
			}
			for (const f of res.failed) out(`FAILED  ${f.key}: ${f.error}`);
			if (!res.confirmed && res.moved.length > 0) {
				out(
					'Dry run: nothing was changed. Re-run with --yes to re-home the entries marked "would re-home".',
				);
			}
			return res.failed.length ? 1 : 0;
		}
		throw new WorkError(USAGE);
	} catch (err) {
		if (err instanceof WorkError) {
			process.stderr.write(err.message + '\n');
			return 1;
		}
		throw err;
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	installCrashReporter({ source: 'npm-run' });
	process.exitCode = runCli(process.argv.slice(2));
}
