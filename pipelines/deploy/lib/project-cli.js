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
 *      itself (then `git worktree repair` again from its new place). A
 *      worktree whose link was relative (`work new` on git 2.48+) is repaired
 *      with `--relative-paths`, so it stays relative; an absolute one stays
 *      absolute. Every
 *      clone directly under the moved folder is a repository of its own: the
 *      linked worktrees of each are repaired too, and with `--repo-path` a
 *      clone remote that was the old checkout path is set to the new one;
 *   2. inside the moved project folder, files named `<old>` or `<old>-...`
 *      (the hub note, the drafts and other index notes, attachments) take the
 *      new name, and the links and embeds naming them, `[[Projects/<old>/...]]`
 *      links and `<old>#task_` refs in the project's notes and in
 *      `projects-index.md` are rewritten from that one file map (exact names:
 *      `foo.dev` is never split at its dot; links into other projects are
 *      left alone);
 *   3. the work registry entries of the project get the new key, path and
 *      (with `--repo-path`) repoPath;
 *   4. `workspace.config.json`: `projects.<old>` becomes `projects.<new>` with
 *      every field, plus `aliases: ["<old>"]` (and `repoPath` with
 *      `--repo-path`), so `task:<old>#task_N` refs keep resolving
 *      (lib/project-aliases.js) without rewriting generated memory files;
 *   5. the vault viewer settings: the colour registry, `graph.json` and the
 *      graph plugins' `data.json` files that name `Projects/<old>`.
 *
 * `projects.<old>.repoPath` is read relative to the hub, as every other lookup
 * reads it (projectRepoPath in lib/project-aliases.js).
 *
 * It refuses (exit 1, one line naming the cause) before changing anything
 * when a workspace of the project has uncommitted changes, a target name
 * already exists, the hub has no workspace.config.json to hold the alias, or
 * git cannot list the worktrees of a checkout or clone that would move.
 * Folder moves come first. When a step fails part way, the original bytes of
 * every file already written are saved under `vault/Workspace/
 * project-rename-recovery/`, and the error lists what was done, every step of
 * the roll back in order (moves, folders the moves made, file restores,
 * remotes, worktree repairs in each link's own style)
 * and what is left to finish. It never deletes anything.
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
	normalisePath,
	parseWorktreeList,
	readConfig,
	readRegistry,
	registryText,
	resolveRoot,
	REGISTRY_FILE,
} from './work-cli.js';
import {
	LAYOUT_PROJECTS,
	PROJECTS_ROOT_FOLDER,
	projectPaths,
	resolveVaultLayoutForHub,
	vaultRootFor,
	workspacePaths,
} from './vault-layout.js';
import { canonicalProjectName, projectRepoPath } from './project-aliases.js';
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
	write: (file, text) => writeText(file, text),
	now: () => new Date(),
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
 * How links name each renamed file, from the file map `renamed` (project-
 * relative `/` paths, old to new). A note is linked by its name without
 * `.md` or with it; any other file (an attachment) by its full name. Keys
 * are lower case: the vault viewer matches names and paths case-blind. A
 * name is never split at a dot, so `foo.dev` stays whole.
 */
function linkForms(renamed) {
	const names = new Map();
	const paths = new Map();
	const add = (map, from, to) => map.set(from.toLowerCase(), to);
	for (const [from, to] of renamed) {
		add(paths, from, to);
		add(names, path.posix.basename(from), path.posix.basename(to));
		if (from.endsWith('.md') && to.endsWith('.md')) {
			const stem = (p) => p.slice(0, -'.md'.length);
			add(paths, stem(from), stem(to));
			add(
				names,
				path.posix.basename(stem(from)),
				path.posix.basename(stem(to)),
			);
		}
	}
	return { names, paths };
}

/**
 * Rewrite the project's refs in one note, from the file map `renamed`
 * (project-relative `/` paths of the files the rename moves to a new name,
 * old to new; notes and attachments alike):
 *  - a link or embed by name (`[[<old>]]`, `![[<old>-pic.png|200]]`),
 *  - a link by vault path into the project (`[[Projects/<old>/...]]`): the
 *    folder renamed, and the file too when it is renamed,
 *  - a link by partial path that ends at a renamed file (`[[Docs/<old>-x]]`),
 *  - a ticket ref `<old>#task_N` (also inside `task:<old>#task_N`).
 * Names and paths match case-blind, as the viewer resolves them
 * (`[[FOO.DEV]]`); spaces around the target (`[[ foo.dev ]]`) and the `\|`
 * of a link inside a table (`[[foo.dev\|x]]`) are kept as they were. A link
 * by vault path into another project is left byte for byte. Headings,
 * blocks and display text after the target are kept. Returns the new text
 * and how many refs changed.
 */
export function rewriteProjectRefs(
	text,
	oldName,
	newName,
	renamed = new Map(),
) {
	let count = 0;
	const root = `${PROJECTS_ROOT_FOLDER}/`.toLowerCase();
	const prefix = `${root}${oldName.toLowerCase()}/`;
	const { names, paths } = linkForms(renamed);
	const partial = (target) => {
		const key = target.toLowerCase();
		for (const [from, to] of paths) {
			if (from !== key && !from.endsWith(`/${key}`)) continue;
			return `${target.slice(0, target.lastIndexOf('/') + 1)}${path.posix.basename(to)}`;
		}
		return target;
	};
	const retarget = (target) => {
		const key = target.toLowerCase();
		if (key === `${root}${oldName.toLowerCase()}`) {
			return `${PROJECTS_ROOT_FOLDER}/${newName}`;
		}
		if (key.startsWith(prefix)) {
			const rest = target.slice(prefix.length);
			return `${PROJECTS_ROOT_FOLDER}/${newName}/${paths.get(rest.toLowerCase()) ?? rest}`;
		}
		if (key.startsWith(root)) return target; // another project: it did not move
		if (target.includes('/')) return partial(target);
		return names.get(key) ?? target;
	};
	let out = text.replace(/\[\[([^\]|#\n]+)/g, (whole, raw) => {
		// `[[ name ]]` and the table form `[[name\|x]]`: keep the padding and
		// the backslash, match the name itself.
		const m = /^(\s*)(.*?)(\s*)(\\?)$/s.exec(raw);
		const [, lead, target, trail, escape] = m;
		const next = target === '' ? target : retarget(target);
		if (next === target) return whole;
		count += 1;
		return `[[${lead}${next}${trail}${escape}`;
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
 * The linked worktrees of `repo` (main checkout and prunable ones left out).
 * When git cannot list them and `needed` is set (a move follows that they
 * must be repaired after), refuse: an empty list would let the move break
 * them. When not needed, a failed query is an empty list, as before.
 */
function linkedWorktrees(git, repo, needed) {
	const r = git(['worktree', 'list', '--porcelain'], repo);
	if (!r.ok) {
		if (needed) {
			refuse(
				`could not list the git worktrees of ${repo} (${(r.stderr || 'no output').split(/\r?\n/)[0]}); moving it now could leave them broken. Fix git there and run the rename again`,
			);
		}
		return [];
	}
	return parseWorktreeList(r.stdout)
		.slice(1)
		.filter((w) => !w.prunable)
		.map((w) => path.resolve(w.path));
}

/**
 * True when the worktree at `dir` links to its repository by a relative path
 * (`gitdir: ../..`, written by `git worktree add --relative-paths`, as `work
 * new` does on git 2.48+). Read before anything moves.
 */
function hasRelativeLink(dir) {
	try {
		const m = /^gitdir:\s*(.+?)\s*$/m.exec(
			fs.readFileSync(path.join(dir, '.git'), 'utf-8'),
		);
		return Boolean(m) && !path.isAbsolute(m[1]);
	} catch {
		return false;
	}
}

/**
 * `git worktree repair` steps for `repo` and its `worktrees` (where they will
 * be), one per link style, so each worktree keeps the style it had: relative
 * links are repaired with `--relative-paths`, absolute ones without it.
 * `originalRepo` and `originals` (the same worktrees where they are now) are
 * kept for the roll back.
 */
function repairSteps(repo, worktrees, originalRepo, originals) {
	const styles = originals.map(hasRelativeLink);
	// Some git builds rewrite every worktree of the repository they can reach
	// on each repair, in that call's style. So after each repair every
	// worktree of the repository is set back to its own style.
	const styled = (paths) =>
		paths.map((worktree, i) => ({ worktree, relative: styles[i] }));
	const steps = [];
	for (const relative of [true, false]) {
		const picked = originals
			.map((w, i) => (styles[i] === relative ? i : -1))
			.filter((i) => i !== -1);
		if (picked.length === 0) continue;
		steps.push({
			kind: 'repair',
			repo,
			relative,
			worktrees: picked.map((i) => worktrees[i]),
			styles: styled(worktrees),
			undo: {
				repo: originalRepo,
				relative,
				worktrees: picked.map((i) => originals[i]),
				styles: styled(originals),
			},
		});
	}
	return steps;
}

/**
 * Set the two git link files of the worktree at `worktree` (its `.git` file
 * and the `gitdir` file in the repository it names) to relative or absolute
 * paths, as `git worktree repair` writes them. A file already in that style
 * is left as it is. Returns true when a file was written; false when the
 * worktree has no readable links (nothing to do).
 *
 * @param {string} worktree
 * @param {boolean} relative
 */
/**
 * Replace the contents of an existing file in place. Git for Windows hides a
 * worktree's `.git` file, and a hidden file cannot be opened for a fresh
 * write, so the file is opened as it is and truncated.
 */
function overwrite(file, text) {
	const fd = fs.openSync(file, 'r+');
	try {
		fs.ftruncateSync(fd, 0);
		fs.writeSync(fd, text, 0, 'utf-8');
	} finally {
		fs.closeSync(fd);
	}
}

export function setWorktreeLinkStyle(worktree, relative) {
	const dotGit = path.join(worktree, '.git');
	let link;
	let back;
	let backText;
	try {
		link = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf-8'))?.[1];
		if (!link) return false;
		back = path.join(path.resolve(worktree, link), 'gitdir');
		backText = fs.readFileSync(back, 'utf-8').trim();
	} catch {
		return false;
	}
	const gitdir = path.resolve(worktree, link);
	const target = path.resolve(gitdir, backText);
	const form = (from, to) =>
		(relative ? path.relative(from, to) : to).split(path.sep).join('/');
	let wrote = false;
	if (path.isAbsolute(link) === relative) {
		overwrite(dotGit, `gitdir: ${form(worktree, gitdir)}\n`);
		wrote = true;
	}
	if (path.isAbsolute(backText) === relative) {
		overwrite(back, `${form(gitdir, target)}\n`);
		wrote = true;
	}
	return wrote;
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
	// The old name stays usable only as an alias in the config: without one
	// the rename would leave every old reference unresolved.
	if (!fs.existsSync(configPath)) {
		refuse(
			`project rename records the old name as an alias in ${configPath}, which does not exist; run setup first`,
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
		// One file map, old to new project-relative path, for notes and
		// attachments alike: the renames below and every link rewrite use it.
		const renamed = new Map();
		for (const file of files) {
			const next = renamedNoteName(path.basename(file), oldName, newName);
			if (!next) continue;
			const target = path.join(path.dirname(file), next);
			if (fs.existsSync(target)) {
				refuse(`${target} already exists; a note there would be overwritten`);
			}
			renamed.set(
				slashed(path.relative(oldPaths.dir, file)),
				slashed(path.relative(oldPaths.dir, target)),
			);
			noteRenames.push({
				from: mapInto(file, oldPaths.dir, newPaths.dir),
				to: mapInto(target, oldPaths.dir, newPaths.dir),
			});
		}
		for (const file of files.filter((f) => f.endsWith('.md'))) {
			const text = fs.readFileSync(file, 'utf-8');
			const r = rewriteProjectRefs(text, oldName, newName, renamed);
			if (r.count === 0) continue;
			const newBase = renamedNoteName(path.basename(file), oldName, newName);
			const finalPath = mapInto(
				newBase ? path.join(path.dirname(file), newBase) : file,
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
				renamed,
			);
			if (r.count > 0)
				rewrites.push({ file: indexFile, text: r.text, count: r.count });
		}
	}

	// 2. workspaces folder and registry
	// The checkout as every other lookup finds it: relative to the hub.
	const repoPath = projectRepoPath(hubRoot, info?.repoPath);
	// --repo-path is typed by the caller, so it is relative to where they are.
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

	const wsExists = wsOld !== null && fs.existsSync(wsOld);

	// Every linked worktree of the checkout, so each can be repaired. A query
	// that fails is not an empty answer: when a folder move follows, refuse.
	const worktrees =
		repoPath && fs.existsSync(repoPath)
			? linkedWorktrees(deps.git, repoPath, wsExists || Boolean(newRepoPath))
			: [];

	// Every repository under the project's workspaces folder (clones made by
	// `work new` and unregistered ones), with its own linked worktrees. The
	// folder moves, so every query must succeed.
	const clones = wsExists
		? findRepos(wsOld).map((dir) => ({
				dir,
				worktrees: linkedWorktrees(deps.git, dir, true),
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
		steps.push(...repairSteps(repoPath, afterWsMove, repoPath, worktrees));
	}
	// A clone is its own repository: its linked worktrees need repairing too.
	for (const c of clones) {
		if (c.worktrees.length === 0) continue;
		steps.push(
			...repairSteps(
				mapInto(c.dir, wsOld, wsNew),
				c.worktrees.map((w) => mapInto(w, wsOld, wsNew)),
				c.dir,
				c.worktrees,
			),
		);
	}
	if (newRepoPath) {
		steps.push({
			kind: 'move',
			label: 'main checkout',
			from: repoPath,
			to: newRepoPath,
		});
		if (afterWsMove.length > 0) {
			steps.push(...repairSteps(newRepoPath, afterWsMove, repoPath, worktrees));
		}
		// A clone whose remote is the old checkout path is re-pointed.
		for (const c of clones) {
			for (const remote of listRemotes(deps.git, c.dir)) {
				if (normalisePath(remote.url) !== normalisePath(repoPath)) continue;
				steps.push({
					kind: 'remote',
					repo: mapInto(c.dir, wsOld, wsNew),
					originalRepo: c.dir,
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
	// its old name keeps resolving as an alias (a hub with no config file was
	// refused above).
	steps.push({
		kind: 'config',
		file: configPath,
		from: oldName,
		to: newName,
		existed: Boolean(info),
		aliases: [
			...new Set([
				...(Array.isArray(info?.aliases) ? info.aliases : []),
				oldName,
			]),
		],
		repoPath: newRepoPath ? slashed(newRepoPath) : null,
	});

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
			return `git worktree repair ${step.relative ? '--relative-paths ' : ''}in ${step.repo}  (${step.worktrees.length} worktree${step.worktrees.length === 1 ? '' : 's'}: ${step.worktrees.join(', ')})`;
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
	try {
		fs.writeFileSync(tmp, text, 'utf-8');
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// not ours to remove (a folder of that name)
		}
		throw err;
	}
}

/** The file a step overwrites, or null for a step that writes no file. */
function writtenFile(step) {
	switch (step.kind) {
		case 'rewrite':
		case 'viewer':
		case 'config':
			return step.file;
		case 'registry':
			return path.join(step.root, REGISTRY_FILE);
		default:
			return null;
	}
}

/** Remove `dir` and its parents up to `top` while each is empty. */
function removeEmptyFolders(dir, top) {
	for (let d = dir; isInside(top, d); d = path.dirname(d)) {
		try {
			fs.rmdirSync(d);
		} catch {
			return;
		}
		if (path.dirname(d) === d) return;
	}
}

function applyStep(step, plan, deps) {
	switch (step.kind) {
		case 'move': {
			// The first folder mkdir made, if any: the roll back removes it again.
			// On Windows mkdir reports it as a `\\?\` path: drop that prefix.
			const made = fs.mkdirSync(path.dirname(step.to), { recursive: true });
			const created = made?.replace(/^\\\\\?\\/, '');
			try {
				deps.rename(step.from, step.to);
			} catch (err) {
				// The move did not happen: take back the folders made for it.
				if (created) removeEmptyFolders(path.dirname(step.to), created);
				throw err;
			}
			return { created };
		}
		case 'repair': {
			const r = deps.git(
				[
					'worktree',
					'repair',
					...(step.relative ? ['--relative-paths'] : []),
					...step.worktrees,
				],
				step.repo,
			);
			if (!r.ok) throw new Error(`git worktree repair failed: ${r.stderr}`);
			for (const s of step.styles ?? [])
				setWorktreeLinkStyle(s.worktree, s.relative);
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
			deps.write(step.file, step.text);
			return;
		case 'registry': {
			const registry = readRegistry(step.root);
			const byKey = new Map(step.changes.map((c) => [c.key, c.next]));
			registry.entries = registry.entries.map((e) =>
				byKey.has(e.key) ? { ...e, ...byKey.get(e.key) } : e,
			);
			deps.write(writtenFile(step), registryText(step.root, registry));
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
			deps.write(step.file, jsonLike(text, { ...config, projects }));
			return;
		}
		default:
			throw new Error(`unknown step ${step.kind}`);
	}
}

function compactStamp(date) {
	return date
		.toISOString()
		.replace(/\.\d+Z$/, 'Z')
		.replace(/[-:]/g, '');
}

/**
 * Save the original bytes of every file the done steps overwrote, so a roll
 * back can put them back: one folder under the vault's Workspace area (local
 * hub state), one numbered `.orig` copy per file (not a note, so the vault
 * viewer does not index it). Returns { dir, copies, error }.
 */
function saveOriginals(plan, done, originals, deps) {
	const written = done.filter((s) => originals.has(s));
	const copies = new Map();
	if (written.length === 0) return { dir: null, copies, error: null };
	try {
		const base = path.join(
			workspacePaths(plan.hubRoot, LAYOUT_PROJECTS).root,
			'project-rename-recovery',
		);
		fs.mkdirSync(base, { recursive: true });
		const now = (deps.now ?? defaultDeps.now)();
		const dir = fs.mkdtempSync(path.join(base, `${compactStamp(now)}-`));
		written.forEach((step, i) => {
			const copy = path.join(
				dir,
				`${String(i + 1).padStart(2, '0')}-${path.basename(writtenFile(step))}.orig`,
			);
			fs.writeFileSync(copy, originals.get(step));
			copies.set(step, copy);
		});
		return { dir, copies, error: null };
	} catch (err) {
		return { dir: null, copies, error: err.message };
	}
}

/**
 * The roll back of the done steps, in the order to carry it out: every move
 * and every overwritten file undone newest first (so each path is where that
 * step left it; a folder a move made for its target is removed again once it
 * is empty), then each re-pointed remote set back, then `git worktree
 * repair` from each original checkout and clone, naming the worktrees at
 * their original paths, with `--relative-paths` for those whose links were
 * relative.
 *
 * @returns {Array<{kind:'move',from,to}|{kind:'remove-folder',dir}|{kind:'restore',file,copy}|{kind:'remote',repo,name,url}|{kind:'repair',repo,relative,worktrees}>}
 */
function rollBackActions(plan, done, copies, created = new Map()) {
	const undo = [];
	for (const s of [...done].reverse()) {
		if (s.kind === 'move' || s.kind === 'rename-note') {
			undo.push({ kind: 'move', from: s.to, to: s.from });
			// Folders the move made for its target, innermost first.
			const top = created.get(s);
			if (top) {
				for (
					let dir = path.dirname(s.to);
					isInside(top, dir);
					dir = path.dirname(dir)
				) {
					undo.push({ kind: 'remove-folder', dir });
					if (path.dirname(dir) === dir) break;
				}
			}
		} else if (copies.has(s)) {
			undo.push({ kind: 'restore', file: writtenFile(s), copy: copies.get(s) });
		}
	}
	for (const s of done.filter((d) => d.kind === 'remote')) {
		undo.push({
			kind: 'remote',
			repo: s.originalRepo,
			name: s.name,
			url: s.from,
		});
	}
	// A repair with --relative-paths rewrites every worktree of the repository
	// git can reach, absolute ones too. So for each repository a done repair
	// touched, repair all its worktrees back: relative ones first, then the
	// absolute ones, which puts their absolute links back.
	const touched = new Set(
		done
			.filter((d) => d.kind === 'repair' && d.undo)
			.map((d) => normalisePath(d.undo.repo)),
	);
	const seen = new Set();
	const repairs = plan.steps.filter(
		(s) =>
			s.kind === 'repair' && s.undo && touched.has(normalisePath(s.undo.repo)),
	);
	for (const relative of [true, false]) {
		for (const s of repairs.filter((r) => r.undo.relative === relative)) {
			const key = `${normalisePath(s.undo.repo)}\n${relative}`;
			if (seen.has(key) || s.undo.worktrees.length === 0) continue;
			seen.add(key);
			const { styles: _styles, ...repair } = s.undo;
			undo.push({ kind: 'repair', ...repair });
		}
	}
	// Then each worktree's links back in its own style (see repairSteps).
	const styled = new Set();
	for (const s of repairs) {
		for (const { worktree, relative } of s.undo.styles ?? []) {
			const key = normalisePath(worktree);
			if (styled.has(key)) continue;
			styled.add(key);
			undo.push({ kind: 'link-style', worktree, relative });
		}
	}
	return undo;
}

/** A path as it is typed in a command: quoted when it holds a space. */
function arg(p) {
	return /\s/.test(p) ? `"${p}"` : p;
}

/** One printed roll-back line: always a full instruction, never just the kind. */
function describeUndo(u) {
	switch (u.kind) {
		case 'move':
			return `move ${u.from}  ->  ${u.to}`;
		case 'remove-folder':
			return `remove the folder ${u.dir} (the rename made it; it is empty now)`;
		case 'restore':
			return `restore ${u.file} from the saved copy ${u.copy}`;
		case 'remote':
			return `git remote set-url ${u.name} ${u.url}  (in ${u.repo})`;
		case 'repair':
			return `git worktree repair ${u.relative ? '--relative-paths ' : ''}${u.worktrees.map(arg).join(' ')}  (in ${u.repo})`;
		case 'link-style':
			return `npm run project -- fix-links ${arg(u.worktree)} ${u.relative ? '--relative' : '--absolute'}  (sets the git links of that worktree back to ${u.relative ? 'relative' : 'absolute'} paths)`;
		default:
			throw new Error(
				`no printed instruction for the roll-back kind ${u.kind}`,
			);
	}
}

/**
 * The text printed when a step fails: what was done, how to roll every done
 * step back (folder moves, renamed notes, the original bytes of each file
 * written, remotes and worktree links), and what is left to finish.
 */
export function failureReport(
	plan,
	doneSteps,
	failedStep,
	error,
	undo = rollBackActions(plan, doneSteps, new Map()),
	saved = { error: null },
) {
	const lines = [
		`rename stopped: ${describeStep(failedStep)} failed (${error.message})`,
	];
	if (doneSteps.length === 0) {
		lines.push('Nothing was changed.');
		return lines;
	}
	lines.push('Done so far:');
	for (const s of doneSteps) lines.push(`  ${describeStep(s)}`);
	if (saved.error) {
		lines.push(
			`Could not save the original bytes of the files written so far (${saved.error}); those files cannot be restored from a copy.`,
		);
	}
	if (undo.length > 0) {
		lines.push('To roll back, do these in this order:');
		for (const u of undo) lines.push(`  ${describeUndo(u)}`);
	}
	const left = plan.steps.slice(plan.steps.indexOf(failedStep));
	lines.push('Or fix the cause and finish these steps by hand:');
	for (const s of left) lines.push(`  ${describeStep(s)}`);
	return lines;
}

/**
 * Apply a plan. Returns { ok: true, done }, or on a failed step
 * { ok: false, done, undo, recovery, lines }: `undo` is the roll back
 * (see rollBackActions), `recovery` the folder holding the original bytes of
 * the files already written (null when none were).
 */
export function applyRename(plan, deps = defaultDeps) {
	const done = [];
	const originals = new Map();
	const created = new Map();
	for (const step of plan.steps) {
		try {
			const file = writtenFile(step);
			if (file) originals.set(step, fs.readFileSync(file));
			const made = applyStep(step, plan, deps)?.created;
			if (made) created.set(step, made);
		} catch (error) {
			const saved = saveOriginals(plan, done, originals, deps);
			const undo = rollBackActions(plan, done, saved.copies, created);
			return {
				ok: false,
				done,
				undo,
				recovery: saved.dir,
				lines: failureReport(plan, done, step, error, undo, saved),
			};
		}
		done.push(step);
	}
	return { ok: true, done };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  npm run project -- rename <old> <new> [--repo-path <new path>] [--yes]
  npm run project -- fix-links <worktree> --relative|--absolute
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
		if (args[0] === 'fix-links') {
			const relative = takeSwitch(args, '--relative');
			const absolute = takeSwitch(args, '--absolute');
			const [, worktree, ...rest] = args;
			if (!worktree || rest.length > 0 || relative === absolute)
				throw new ProjectError(USAGE);
			const wt = path.resolve(worktree);
			// false: nothing was written, because it is already in that style or unreadable.
			if (!setWorktreeLinkStyle(wt, relative)) {
				let link;
				try {
					link = /^gitdir:\s*(.+?)\s*$/m.exec(
						fs.readFileSync(path.join(wt, '.git'), 'utf-8'),
					)?.[1];
				} catch {
					// no readable .git file
				}
				if (!link || path.isAbsolute(link) === relative)
					throw new ProjectError(
						`could not read the git links of ${worktree}: is it a linked worktree?`,
					);
			}
			out(
				`The git links of ${worktree} are ${relative ? 'relative' : 'absolute'} paths now.`,
			);
			return 0;
		}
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
