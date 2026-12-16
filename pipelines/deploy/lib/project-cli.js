/**
 * project-cli.js — rename a project everywhere the hub names it.
 *
 *   npm run project -- rename <old> <new> [--repo-path <new path>] [--yes] [--hub <folder>]
 *
 * Dry run by default: it prints every change it would make and changes
 * nothing. With `--yes` (the team lead's flag, as for `work clean`) it applies
 * them, in this order:
 *
 *   1. folder moves: `vault/Projects/<old>/` to `<new>/`, the workspaces
 *      folder `<root>/<old>/` to `<root>/<new>/` (then `git worktree repair`
 *      from the main checkout), and with `--repo-path` the main checkout
 *      itself (then `git worktree repair` again from its new place). Every
 *      clone directly under the moved folder is a repository of its own: the
 *      linked worktrees of each are repaired too, and with `--repo-path` a
 *      clone remote that was the old checkout path is set to the new one;
 *   2. inside the moved project folder, notes named `<old>` or `<old>-...`
 *      (the hub note, the drafts and other index notes) take the new name, and
 *      `[[<old>...]]`, `[[Projects/<old>/...]]` and `<old>#task_` refs in the
 *      project's notes and in `projects-index.md` are rewritten;
 *   3. the work registry entries of the project get the new key, path and
 *      (with `--repo-path`) repoPath;
 *   4. `workspace.config.json`: `projects.<old>` becomes `projects.<new>` with
 *      every field, plus `aliases: ["<old>"]` (and `repoPath` with
 *      `--repo-path`), so `task:<old>#task_N` refs keep resolving
 *      (lib/project-aliases.js) without rewriting generated memory files;
 *   5. the vault viewer settings: the colour registry, `graph.json` and the
 *      graph plugins' `data.json` files that name `Projects/<old>`.
 *
 * It refuses (exit 1, one line naming the cause) before changing anything
 * when a workspace of the project has uncommitted changes or a target name
 * already exists. Folder moves come first so that a move failing part way
 * leaves only moves behind; the error then lists what was moved and how to
 * roll back or finish. It never deletes anything.
 */
import { installCrashReporter } from './error-sources.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	WorkError,
	defaultDeps as workDeps,
	classifyEntry,
	isInside,
	listWorktrees,
	normalisePath,
	readConfig,
	readRegistry,
	resolveRoot,
	writeRegistry,
	REGISTRY_FILE,
} from './work-cli.js';
import {
	LAYOUT_PROJECTS,
	PROJECTS_ROOT_FOLDER,
	projectPaths,
	resolveVaultLayoutForHub,
	vaultRootFor,
} from './vault-layout.js';
import { canonicalProjectName } from './project-aliases.js';
import { VAULT_CONFIG_DIR as VIEWER_DIR } from './vault-plugin-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HUB_ROOT = path.resolve(__dirname, '..', '..', '..');
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_CHAR = 'A-Za-z0-9._-';
const PROJECTS_INDEX = 'projects-index.md';

export class ProjectError extends Error {}

export const defaultDeps = {
	git: workDeps.git,
	rename: (from, to) => fs.renameSync(from, to),
};

// ── text rewriting ──────────────────────────────────────────────────────────

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A note's name with `<old>` replaced, or null when the name is not the project's. */
export function renamedNoteName(fileName, oldName, newName) {
	const ext = path.extname(fileName);
	const base = fileName.slice(0, fileName.length - ext.length);
	if (base === oldName) return `${newName}${ext}`;
	if (base.startsWith(`${oldName}-`))
		return `${newName}${base.slice(oldName.length)}${ext}`;
	return null;
}

/**
 * Rewrite the project's refs in one note:
 *  - a wikilink to a renamed note (`[[<old>]]`, `[[<old>-docs-drafts|x]]`),
 *  - a wikilink by path (`[[Projects/<old>/...]]`, last segment renamed too),
 *  - a ticket ref `<old>#task_N` (also inside `task:<old>#task_N`).
 * Returns the new text and how many refs changed.
 */
export function rewriteProjectRefs(text, oldName, newName, renamedBases) {
	let count = 0;
	const prefix = `${PROJECTS_ROOT_FOLDER}/${oldName}/`;
	let out = text.replace(/\[\[([^\]|#\n]+)/g, (whole, target) => {
		let next = target;
		if (next.startsWith(prefix)) {
			next = `${PROJECTS_ROOT_FOLDER}/${newName}/${next.slice(prefix.length)}`;
		}
		const slash = next.lastIndexOf('/');
		const last = next.slice(slash + 1);
		if (renamedBases.has(last)) {
			next = `${next.slice(0, slash + 1)}${renamedNoteName(last, oldName, newName)}`;
		}
		if (next === target) return whole;
		count += 1;
		return `[[${next}`;
	});
	const taskRef = new RegExp(
		`(?<![${NAME_CHAR}])${escapeRegExp(oldName)}#task_`,
		'g',
	);
	out = out.replace(taskRef, () => {
		count += 1;
		return `${newName}#task_`;
	});
	return { text: out, count };
}

/** Every string (keys included) naming `Projects/<old>` in a JSON value, renamed. */
function renameInJson(value, oldName, newName) {
	const re = new RegExp(
		`(?<![${NAME_CHAR}])${escapeRegExp(`${PROJECTS_ROOT_FOLDER}/${oldName}`)}(?![${NAME_CHAR}])`,
		'g',
	);
	let count = 0;
	const fix = (s) =>
		s.replace(re, () => {
			count += 1;
			return `${PROJECTS_ROOT_FOLDER}/${newName}`;
		});
	const walk = (v) => {
		if (typeof v === 'string') return fix(v);
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === 'object') {
			const out = {};
			for (const [k, inner] of Object.entries(v)) out[fix(k)] = walk(inner);
			return out;
		}
		return v;
	};
	const next = walk(value);
	return { value: next, count };
}

function detectIndent(text) {
	const m = /^([ \t]+)"/m.exec(text);
	if (!m) return 0;
	return m[1].includes('\t') ? '\t' : m[1].length;
}

/** JSON text in the shape of `previous`: same indent, same final newline. */
function jsonLike(previous, value) {
	const indent = detectIndent(previous);
	const body = indent
		? JSON.stringify(value, null, indent)
		: JSON.stringify(value);
	return previous.endsWith('\n') ? `${body}\n` : body;
}

// ── planning ────────────────────────────────────────────────────────────────

function listFiles(dir) {
	const out = [];
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			if (e.name.startsWith('.')) continue;
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(p);
		}
	};
	walk(dir);
	return out;
}

function mapInto(p, fromDir, toDir) {
	if (!isInside(fromDir, p)) return path.resolve(p);
	return path.join(
		toDir,
		path.relative(path.resolve(fromDir), path.resolve(p)),
	);
}

function sameVolume(a, b) {
	if (process.platform === 'win32') {
		return (
			path.parse(path.resolve(a)).root.toLowerCase() ===
			path.parse(path.resolve(b)).root.toLowerCase()
		);
	}
	const nearest = (p) => {
		let dir = path.resolve(p);
		while (!fs.existsSync(dir)) dir = path.dirname(dir);
		return fs.statSync(dir).dev;
	};
	return nearest(a) === nearest(b);
}

function slashed(p) {
	return p.split(path.sep).join('/');
}

function isDirty(git, dir) {
	// --no-optional-locks: a dry run must not even refresh a worktree's index.
	const r = git(['--no-optional-locks', 'status', '--porcelain'], dir);
	return r.ok ? r.stdout !== '' : null;
}

function refuse(message) {
	throw new ProjectError(message);
}

/**
 * Every git repository directly under `dir`: a folder with a `.git` directory
 * (a registered clone or an unregistered one). A folder whose `.git` is a file
 * is a linked worktree and is reached through the repository that owns it.
 */
function findRepos(dir) {
	const out = [];
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!e.isDirectory()) continue;
		const p = path.join(dir, e.name);
		try {
			if (fs.statSync(path.join(p, '.git')).isDirectory()) out.push(p);
		} catch {
			// no .git here
		}
	}
	return out.sort();
}

/** Remotes of `repo` as { name, url }, read from its config. */
function listRemotes(git, repo) {
	const r = git(['config', '--get-regexp', '^remote\\..*\\.url$'], repo);
	if (!r.ok) return [];
	return r.stdout
		.split(/\r?\n/)
		.map((line) => /^remote\.(.+)\.url (.+)$/.exec(line))
		.filter(Boolean)
		.map((m) => ({ name: m[1], url: m[2] }));
}

/**
 * Work out every change `rename` would make, refusing when it cannot be done
 * safely. Reads only; writes nothing.
 */
export function planRename(opts, deps = defaultDeps) {
	const { hubRoot, oldName, newName } = opts;
	for (const [label, value] of [
		['old name', oldName],
		['new name', newName],
	]) {
		if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
			refuse(
				`${label} "${value ?? ''}" is not usable as a project name: use letters, digits, ".", "_" or "-", starting with a letter or digit`,
			);
		}
	}
	if (oldName === newName) refuse('the old and new names are the same');

	let config;
	try {
		config = opts.config ?? readConfig(hubRoot);
	} catch (err) {
		refuse(err.message);
	}
	const configPath = path.join(hubRoot, 'workspace.config.json');
	if (resolveVaultLayoutForHub(hubRoot) !== LAYOUT_PROJECTS) {
		refuse(
			`project rename needs a vault-backed hub; ${hubRoot} has no vault/${PROJECTS_ROOT_FOLDER} layout`,
		);
	}

	const projects = config?.projects ?? {};
	const info = Object.hasOwn(projects, oldName) ? projects[oldName] : null;
	const oldPaths = projectPaths(hubRoot, LAYOUT_PROJECTS, oldName);
	const newPaths = projectPaths(hubRoot, LAYOUT_PROJECTS, newName);
	const vaultDirExists = fs.existsSync(oldPaths.dir);
	const ownerOfOld = canonicalProjectName(config, oldName);
	if (!info && ownerOfOld !== oldName) {
		refuse(
			`"${oldName}" is an earlier name of project "${ownerOfOld}"; rename "${ownerOfOld}" instead`,
		);
	}
	if (!info && !vaultDirExists) {
		refuse(
			`unknown project "${oldName}": not in workspace.config.json projects and no ${oldPaths.dir}`,
		);
	}
	if (Object.hasOwn(projects, newName)) {
		refuse(`projects.${newName} already exists in ${configPath}`);
	}
	const ownerOfNew = canonicalProjectName(config, newName);
	if (ownerOfNew !== newName) {
		refuse(
			`"${newName}" is already an earlier name of project "${ownerOfNew}" (projects.${ownerOfNew}.aliases)`,
		);
	}
	if (fs.existsSync(newPaths.dir)) refuse(`${newPaths.dir} already exists`);

	const steps = [];

	// 1. vault project folder
	const noteRenames = [];
	const rewrites = [];
	if (vaultDirExists) {
		steps.push({
			kind: 'move',
			label: 'vault project folder',
			from: oldPaths.dir,
			to: newPaths.dir,
		});
		const files = listFiles(oldPaths.dir);
		const renamedBases = new Set();
		for (const file of files) {
			const next = renamedNoteName(path.basename(file), oldName, newName);
			if (!next) continue;
			const target = path.join(path.dirname(file), next);
			if (fs.existsSync(target)) {
				refuse(`${target} already exists; a note there would be overwritten`);
			}
			const ext = path.extname(file);
			if (ext === '.md') renamedBases.add(path.basename(file, ext));
			noteRenames.push({
				from: mapInto(file, oldPaths.dir, newPaths.dir),
				to: mapInto(target, oldPaths.dir, newPaths.dir),
			});
		}
		for (const file of files.filter((f) => f.endsWith('.md'))) {
			const text = fs.readFileSync(file, 'utf-8');
			const r = rewriteProjectRefs(text, oldName, newName, renamedBases);
			if (r.count === 0) continue;
			const renamed = renamedNoteName(path.basename(file), oldName, newName);
			const finalPath = mapInto(
				renamed ? path.join(path.dirname(file), renamed) : file,
				oldPaths.dir,
				newPaths.dir,
			);
			rewrites.push({ file: finalPath, text: r.text, count: r.count });
		}
		const indexFile = path.join(
			vaultRootFor(hubRoot),
			PROJECTS_ROOT_FOLDER,
			PROJECTS_INDEX,
		);
		if (fs.existsSync(indexFile)) {
			const r = rewriteProjectRefs(
				fs.readFileSync(indexFile, 'utf-8'),
				oldName,
				newName,
				renamedBases,
			);
			if (r.count > 0)
				rewrites.push({ file: indexFile, text: r.text, count: r.count });
		}
	}

	// 2. workspaces folder and registry
	const repoPath = info?.repoPath ? path.resolve(info.repoPath) : null;
	const newRepoPath = opts.repoPath ? path.resolve(opts.repoPath) : null;
	if (newRepoPath) {
		if (!repoPath || !fs.existsSync(repoPath)) {
			refuse(
				`--repo-path needs the current checkout: projects.${oldName}.repoPath is ${repoPath ? `${repoPath}, which does not exist` : 'not set'}`,
			);
		}
		if (fs.existsSync(newRepoPath)) refuse(`${newRepoPath} already exists`);
		if (isInside(repoPath, newRepoPath)) {
			refuse(`${newRepoPath} is inside the checkout ${repoPath}`);
		}
		if (!sameVolume(repoPath, newRepoPath)) {
			refuse(
				`${newRepoPath} is on another drive than ${repoPath}; a move there would be a copy and a delete, which this command never does`,
			);
		}
	}

	let root;
	try {
		root = resolveRoot(hubRoot, config).root;
	} catch (err) {
		if (!(err instanceof WorkError)) throw err;
		root = null;
	}
	const wsOld = root ? path.join(root, oldName) : null;
	const wsNew = root ? path.join(root, newName) : null;
	if (wsNew && fs.existsSync(wsNew)) refuse(`${wsNew} already exists`);

	let registry = { entries: [] };
	if (root) {
		try {
			registry = readRegistry(root);
		} catch (err) {
			refuse(err.message);
		}
	}
	if (registry.entries.some((e) => e.project === newName)) {
		refuse(
			`the work registry ${path.join(root, REGISTRY_FILE)} already has entries for "${newName}"`,
		);
	}
	const entries = registry.entries.filter((e) => e.project === oldName);
	for (const entry of entries) {
		const standing = classifyEntry(entry, { hubRoot, root, git: deps.git });
		if (standing.kind === 'other') {
			refuse(
				`${entry.key} belongs to another hub (${entry.hub}); rename the project there first or remove the entry`,
			);
		}
	}

	// Every linked worktree of the checkout, so each can be repaired.
	const worktrees =
		repoPath && fs.existsSync(repoPath)
			? listWorktrees(deps.git, repoPath)
					.slice(1)
					.filter((w) => !w.prunable)
					.map((w) => path.resolve(w.path))
			: [];

	// Every repository under the project's workspaces folder (clones made by
	// `work new` and unregistered ones), with its own linked worktrees.
	const wsExists = wsOld !== null && fs.existsSync(wsOld);
	const clones = wsExists
		? findRepos(wsOld).map((dir) => ({
				dir,
				worktrees: listWorktrees(deps.git, dir)
					.slice(1)
					.filter((w) => !w.prunable)
					.map((w) => path.resolve(w.path)),
			}))
		: [];

	// Refuse on uncommitted work in any workspace of the project.
	const workspaces = new Set();
	for (const e of entries) if (fs.existsSync(e.path)) workspaces.add(e.path);
	for (const w of worktrees) {
		if (wsOld && isInside(wsOld, w)) workspaces.add(w);
	}
	for (const c of clones) {
		workspaces.add(c.dir);
		for (const w of c.worktrees) if (fs.existsSync(w)) workspaces.add(w);
	}
	for (const dir of workspaces) {
		const dirty = isDirty(deps.git, dir);
		if (dirty === null) refuse(`could not read git status in ${dir}`);
		if (dirty)
			refuse(`${dir} has uncommitted changes; commit or stash them first`);
	}

	if (wsExists) {
		steps.push({
			kind: 'move',
			label: 'workspaces folder',
			from: wsOld,
			to: wsNew,
		});
	}
	const afterWsMove = worktrees.map((w) =>
		wsExists ? mapInto(w, wsOld, wsNew) : w,
	);
	if (wsExists && afterWsMove.some((w) => isInside(wsNew, w))) {
		steps.push({
			kind: 'repair',
			repo: repoPath,
			worktrees: afterWsMove,
		});
	}
	// A clone is its own repository: its linked worktrees need repairing too.
	for (const c of clones) {
		if (c.worktrees.length === 0) continue;
		steps.push({
			kind: 'repair',
			repo: mapInto(c.dir, wsOld, wsNew),
			worktrees: c.worktrees.map((w) => mapInto(w, wsOld, wsNew)),
		});
	}
	if (newRepoPath) {
		steps.push({
			kind: 'move',
			label: 'main checkout',
			from: repoPath,
			to: newRepoPath,
		});
		if (afterWsMove.length > 0) {
			steps.push({
				kind: 'repair',
				repo: newRepoPath,
				worktrees: afterWsMove,
			});
		}
		// A clone whose remote is the old checkout path is re-pointed.
		for (const c of clones) {
			for (const remote of listRemotes(deps.git, c.dir)) {
				if (normalisePath(remote.url) !== normalisePath(repoPath)) continue;
				steps.push({
					kind: 'remote',
					repo: mapInto(c.dir, wsOld, wsNew),
					name: remote.name,
					from: remote.url,
					to: newRepoPath,
				});
			}
		}
	}

	for (const r of noteRenames) steps.push({ kind: 'rename-note', ...r });
	for (const r of rewrites) steps.push({ kind: 'rewrite', ...r });

	if (entries.length > 0) {
		steps.push({
			kind: 'registry',
			root,
			changes: entries.map((e) => {
				const path2 = wsExists ? mapInto(e.path, wsOld, wsNew) : e.path;
				const movedRepo =
					newRepoPath &&
					e.repoPath &&
					normalisePath(e.repoPath) === normalisePath(repoPath)
						? newRepoPath
						: e.repoPath;
				return {
					key: e.key,
					next: {
						key: `${newName}/${path.basename(path2)}`,
						project: newName,
						path: path2,
						repoPath: movedRepo,
					},
				};
			}),
		});
	}

	// A project known only by its vault folder still gets projects.<new>, so
	// its old name keeps resolving as an alias.
	if (fs.existsSync(configPath)) {
		const aliases = [
			...new Set([
				...(Array.isArray(info?.aliases) ? info.aliases : []),
				oldName,
			]),
		];
		steps.push({
			kind: 'config',
			file: configPath,
			from: oldName,
			to: newName,
			existed: Boolean(info),
			aliases,
			repoPath: newRepoPath ? slashed(newRepoPath) : null,
		});
	}

	steps.push(...planViewer(hubRoot, oldName, newName));

	return { oldName, newName, hubRoot, steps };
}

/**
 * A settings file keyed by project name (the graph colour registry:
 * `projects: { <name>: <colour> }`, `pinned: [<name>]`) with the project renamed.
 * Returns the value unchanged and 0 when it has no such entry.
 */
function renameProjectKey(value, oldName, newName, file) {
	const projects = value?.projects;
	if (
		!projects ||
		typeof projects !== 'object' ||
		Array.isArray(projects) ||
		!Object.hasOwn(projects, oldName) ||
		typeof projects[oldName] !== 'string'
	)
		return { value, count: 0 };
	if (Object.hasOwn(projects, newName)) {
		refuse(`${file} already has an entry for "${newName}"`);
	}
	const next = {};
	for (const [k, v] of Object.entries(projects))
		next[k === oldName ? newName : k] = v;
	const out = { ...value, projects: next };
	if (Array.isArray(value.pinned))
		out.pinned = value.pinned.map((p) => (p === oldName ? newName : p));
	return { value: out, count: 1 };
}

/**
 * Viewer settings that name the project: every settings file in the viewer
 * folder (the graph and the colour registry among them) and each plugin's
 * `data.json`. Backups (`*.bak`) are left alone.
 */
function planViewer(hubRoot, oldName, newName) {
	const dir = path.join(vaultRootFor(hubRoot), VIEWER_DIR);
	if (!fs.existsSync(dir)) return [];
	const candidates = fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && e.name.endsWith('.json'))
		.map((e) => path.join(dir, e.name));
	const plugins = path.join(dir, 'plugins');
	if (fs.existsSync(plugins)) {
		for (const e of fs.readdirSync(plugins, { withFileTypes: true })) {
			if (e.isDirectory())
				candidates.push(path.join(plugins, e.name, 'data.json'));
		}
	}
	const out = [];
	for (const file of candidates.sort()) {
		let text;
		let parsed;
		try {
			text = fs.readFileSync(file, 'utf-8');
			parsed = JSON.parse(text);
		} catch {
			continue;
		}
		const keyed = renameProjectKey(parsed, oldName, newName, file);
		const { value, count } = renameInJson(keyed.value, oldName, newName);
		const total = keyed.count + count;
		if (total > 0)
			out.push({
				kind: 'viewer',
				file,
				text: jsonLike(text, value),
				count: total,
			});
	}
	return out;
}

// ── describing and applying ─────────────────────────────────────────────────

export function describeStep(step) {
	switch (step.kind) {
		case 'move':
			return `move ${step.label}  ${step.from}  ->  ${step.to}`;
		case 'repair':
			return `git worktree repair in ${step.repo}  (${step.worktrees.length} worktree${step.worktrees.length === 1 ? '' : 's'}: ${step.worktrees.join(', ')})`;
		case 'remote':
			return `git remote set-url ${step.name} in ${step.repo}  (${step.from}  ->  ${step.to})`;
		case 'rename-note':
			return `rename note  ${step.from}  ->  ${path.basename(step.to)}`;
		case 'rewrite':
			return `rewrite ${step.count} ref${step.count === 1 ? '' : 's'} in ${step.file}`;
		case 'registry':
			return `update work registry ${path.join(step.root, REGISTRY_FILE)}: ${step.changes
				.map((c) => `${c.key} -> ${c.next.key}`)
				.join(', ')}`;
		case 'config':
			return `update ${step.file}: ${step.existed ? `projects.${step.from} -> projects.${step.to}` : `add projects.${step.to}`}, aliases ${JSON.stringify(step.aliases)}${step.repoPath ? `, repoPath ${step.repoPath}` : ''}`;
		case 'viewer':
			return `update viewer settings ${step.file}`;
		default:
			return step.kind;
	}
}

function writeText(file, text) {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text, 'utf-8');
	fs.renameSync(tmp, file);
}

function applyStep(step, plan, deps) {
	switch (step.kind) {
		case 'move':
			fs.mkdirSync(path.dirname(step.to), { recursive: true });
			deps.rename(step.from, step.to);
			return;
		case 'repair': {
			const r = deps.git(['worktree', 'repair', ...step.worktrees], step.repo);
			if (!r.ok) throw new Error(`git worktree repair failed: ${r.stderr}`);
			return;
		}
		case 'remote': {
			const r = deps.git(['remote', 'set-url', step.name, step.to], step.repo);
			if (!r.ok) throw new Error(`git remote set-url failed: ${r.stderr}`);
			return;
		}
		case 'rename-note':
			if (fs.existsSync(step.to)) throw new Error(`${step.to} already exists`);
			deps.rename(step.from, step.to);
			return;
		case 'rewrite':
		case 'viewer':
			writeText(step.file, step.text);
			return;
		case 'registry': {
			const registry = readRegistry(step.root);
			const byKey = new Map(step.changes.map((c) => [c.key, c.next]));
			registry.entries = registry.entries.map((e) =>
				byKey.has(e.key) ? { ...e, ...byKey.get(e.key) } : e,
			);
			writeRegistry(step.root, registry);
			return;
		}
		case 'config': {
			const text = fs.readFileSync(step.file, 'utf-8');
			const config = JSON.parse(text);
			const projects = {};
			const entry = (v) => ({
				...v,
				...(step.repoPath ? { repoPath: step.repoPath } : {}),
				aliases: step.aliases,
			});
			for (const [k, v] of Object.entries(config.projects ?? {})) {
				projects[k === step.from ? step.to : k] =
					k === step.from ? entry(v) : v;
			}
			if (!Object.hasOwn(projects, step.to)) projects[step.to] = entry({});
			writeText(step.file, jsonLike(text, { ...config, projects }));
			return;
		}
		default:
			throw new Error(`unknown step ${step.kind}`);
	}
}

/**
 * The text printed when a step fails: what was done, how to roll the folder
 * moves back, and what is left to finish.
 */
export function failureReport(plan, doneSteps, failedStep, error) {
	const lines = [
		`rename stopped: ${describeStep(failedStep)} failed (${error.message})`,
	];
	if (doneSteps.length === 0) {
		lines.push('Nothing was changed.');
		return lines;
	}
	lines.push('Done so far:');
	for (const s of doneSteps) lines.push(`  ${describeStep(s)}`);
	const moves = doneSteps.filter(
		(s) => s.kind === 'move' || s.kind === 'rename-note',
	);
	if (moves.length > 0) {
		lines.push('To roll back, move each back in this order:');
		for (const s of [...moves].reverse())
			lines.push(`  move ${s.to}  ->  ${s.from}`);
		if (doneSteps.some((s) => s.kind === 'repair')) {
			lines.push(
				'  then run git worktree repair in the original checkout and in each clone, naming each worktree at its original path.',
			);
		}
		for (const s of doneSteps.filter((d) => d.kind === 'remote')) {
			lines.push(
				`  git remote set-url ${s.name} ${s.from}  (in ${s.repo}, once it is back)`,
			);
		}
	}
	const left = plan.steps.slice(plan.steps.indexOf(failedStep));
	lines.push('Or fix the cause and finish these steps by hand:');
	for (const s of left) lines.push(`  ${describeStep(s)}`);
	return lines;
}

/**
 * Apply a plan. Returns { ok: true, done } or { ok: false, done, lines }.
 */
export function applyRename(plan, deps = defaultDeps) {
	const done = [];
	for (const step of plan.steps) {
		try {
			applyStep(step, plan, deps);
		} catch (error) {
			return {
				ok: false,
				done,
				lines: failureReport(plan, done, step, error),
			};
		}
		done.push(step);
	}
	return { ok: true, done };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  npm run project -- rename <old> <new> [--repo-path <new path>] [--yes]
Dry run unless --yes (the team lead's flag). Add --hub <folder> to rename in another hub.`;

function takeFlag(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return undefined;
	const value = args[i + 1];
	if (value === undefined || value.startsWith('--'))
		throw new ProjectError(`${name} needs a value`);
	args.splice(i, 2);
	return value;
}

function takeSwitch(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return false;
	args.splice(i, 1);
	return true;
}

export function runCli(
	argv,
	deps = defaultDeps,
	out = (s) => process.stdout.write(s + '\n'),
	err = (s) => process.stderr.write(s + '\n'),
) {
	const args = [...argv];
	try {
		const hubRoot = path.resolve(takeFlag(args, '--hub') ?? DEFAULT_HUB_ROOT);
		const repoPath = takeFlag(args, '--repo-path');
		const confirm = takeSwitch(args, '--yes');
		const [command, oldName, newName, ...extra] = args;
		if (command !== 'rename' || !oldName || !newName || extra.length > 0)
			throw new ProjectError(USAGE);
		const plan = planRename({ hubRoot, oldName, newName, repoPath }, deps);
		out(`Rename project ${oldName} -> ${newName} in ${hubRoot}`);
		if (!confirm) {
			for (const s of plan.steps) out(`would ${describeStep(s)}`);
			out(
				'Dry run: nothing was changed. The team lead re-runs with --yes to apply these changes. Close the vault viewer first: it writes its own copy of the viewer settings over the files.',
			);
			return 0;
		}
		const result = applyRename(plan, deps);
		for (const s of result.done) out(`done  ${describeStep(s)}`);
		if (!result.ok) {
			for (const l of result.lines) err(l);
			return 1;
		}
		out(
			`Renamed ${oldName} to ${newName}: ${result.done.length} change${result.done.length === 1 ? '' : 's'}. "${oldName}" stays an alias, so task:${oldName}#task_N refs keep resolving.`,
		);
		return 0;
	} catch (e) {
		if (e instanceof ProjectError || e instanceof WorkError) {
			err(e.message);
			return 1;
		}
		throw e;
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	installCrashReporter({ source: 'npm-run' });
	process.exitCode = runCli(process.argv.slice(2));
}
