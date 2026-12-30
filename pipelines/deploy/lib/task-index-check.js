/**
 * `task check` -- report (and with `--fix` repair) task index links that are
 * out of step with where the task files are.
 *
 * Kinds of defect, per project (`<project>.md` hub, `done/<project>-done.md`,
 * `dropped/<project>-dropped.md`):
 *  - `hub-link-to-closed`: the project hub links a task that sits in done/ or dropped/.
 *  - `index-link-without-file`: a done/dropped index links a task with no file in that folder.
 *  - `file-missing-from-index`: a task file in done/ or dropped/ its index does not link.
 * In the vault layout also:
 *  - `list-not-linked`: the project hub does not link a done/dropped index.
 *  - `hub-link-without-file`: the project hub links a task note that is nowhere
 *    in the vault.
 *
 * Read-only unless `fix` is true.
 */
import fs from 'node:fs';
import path from 'node:path';
import { projectTaskDir, taskDirContext } from './vault-layout.js';
import {
	addListLink,
	addTaskLink,
	contentLinksTask,
	removeTaskLinks,
	renameTaskLinks,
	taskLinksIn,
} from './task-index-links.js';
import { hasStateTokenInfix } from './tasks.js';

const TASK_FILE_RE = /^task_(?:ado-)?\d+_.*\.md$/;
const SUBFOLDERS = ['done', 'dropped'];

function taskBasenames(dir, fsMod) {
	if (!fsMod.existsSync(dir)) return new Set();
	return new Set(
		fsMod
			.readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() && TASK_FILE_RE.test(e.name))
			.map((e) => e.name.replace(/\.md$/, '')),
	);
}

/** Error codes that mean a link leads nowhere, so there is nothing to read. */
const ABSENT = ['ENOENT', 'ENOTDIR', 'ELOOP'];

/**
 * Lower-case names of every note in the vault, hidden folders left out. Linked
 * folders and notes are followed, each real folder once. `complete` is false
 * when something could not be read.
 */
function vaultNoteNames(vaultRoot, fsMod) {
	const names = new Set();
	const seen = new Set();
	let complete = true;
	const attempt = (fn) => {
		try {
			fn();
		} catch (err) {
			if (!ABSENT.includes(err.code)) complete = false;
		}
	};
	const walk = (dir) =>
		attempt(() => {
			const real = fsMod.realpathSync(dir);
			if (seen.has(real)) return;
			seen.add(real);
			for (const e of fsMod.readdirSync(dir, { withFileTypes: true })) {
				if (e.name.startsWith('.')) continue;
				const full = path.join(dir, e.name);
				attempt(() => {
					const target = e.isSymbolicLink() ? fsMod.statSync(full) : e;
					if (target.isDirectory()) walk(full);
					else if (/\.md$/i.test(e.name)) {
						names.add(e.name.slice(0, -3).toLowerCase());
					}
				});
			}
		});
	walk(vaultRoot);
	return { names, complete };
}

/** A state-named name without its state, the same for every state; else null. */
function stateless(basename) {
	if (!hasStateTokenInfix(basename)) return null;
	return basename.replace(/^(task_(?:ado-)?\d+)_[a-z-]+_/, '$1_').toLowerCase();
}

/**
 * The hub note with a dead link repaired: renamed when the project's only
 * ticket with that number and slug is open, kept when an open one is among
 * several, else removed.
 */
function repairDeadLink(content, dead, open, inFolder) {
	const key = stateless(dead);
	const same =
		key === null
			? []
			: [...open, ...inFolder.done, ...inFolder.dropped].filter(
					(name) => stateless(name) === key,
				);
	if (!same.some((name) => open.has(name))) {
		return removeTaskLinks(content, dead).content;
	}
	return same.length === 1 ? renameTaskLinks(content, dead, same[0]) : content;
}

/** Vault layout: the hub links each list, and no ticket that is gone. */
function checkHubLinks(ctx) {
	const { project, taskDir, hubPath, open, inFolder } = ctx;
	const { noteDir, known, inVault, read, edits, findings, fsMod } = ctx;
	// In the vault layout the hub note sits above the task folder.
	if (noteDir === taskDir || !fsMod.existsSync(hubPath)) return;
	const report = (kind, task, detail, extra) =>
		findings.push({ kind, project, task, file: hubPath, detail, ...extra });

	for (const sub of SUBFOLDERS) {
		const list = `${project}-${sub}`;
		if (read(path.join(taskDir, sub, `${list}.md`)) === null) continue;
		const linked = addListLink(read(hubPath), list);
		if (linked === read(hubPath)) continue;
		report('list-not-linked', list, `project hub does not link ${list}`);
		edits.set(hubPath, linked);
	}
	const dead = new Set(
		taskLinksIn(read(hubPath))
			.map((l) => l.basename)
			// The vault-wide lookup runs only for a link no ticket answers.
			.filter((name) => !known.has(name.toLowerCase()) && !inVault(name)),
	);
	for (const basename of dead) {
		const before = read(hubPath);
		const after = repairDeadLink(before, basename, open, inFolder);
		const kept = after === before;
		const why = kept
			? '; several tickets match, kept for a person to sort out'
			: '';
		report(
			'hub-link-without-file',
			basename,
			`project hub links ${basename}, which has no file${why}`,
			kept ? { kept } : {},
		);
		edits.set(hubPath, after);
	}
}

/** There was something to repair, and nothing is left for a person. */
function repairedAll(findings) {
	return findings.length > 0 && !findings.some((f) => f.kept);
}

/**
 * @param {object} opts
 * @param {string} opts.projectsRoot  tasks root (vault `Projects/` or a flat root)
 * @param {boolean} [opts.fix=false]
 * @param {object} [opts.fsMod]
 * @returns {{ ok: true, clean: boolean, fixed: boolean, findings: object[], warnings: string[] }}
 */
export function checkTaskIndexes({ projectsRoot, fix = false, fsMod = fs }) {
	const findings = [];
	const projects = fsMod.existsSync(projectsRoot)
		? fsMod
				.readdirSync(projectsRoot, { withFileTypes: true })
				.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
				.map((e) => e.name)
				.sort()
		: [];

	// Every ticket name in any project: a hub may link another project's ticket.
	const known = new Set(
		projects.flatMap((project) => {
			const dir = projectTaskDir(projectsRoot, project);
			return ['', ...SUBFOLDERS].flatMap((sub) =>
				[...taskBasenames(path.join(dir, sub), fsMod)].map((name) =>
					name.toLowerCase(),
				),
			);
		}),
	);

	let notes;
	// An unreadable folder may hold the note, so then no link counts as dead.
	const inVault = (name) => {
		notes ??= vaultNoteNames(path.dirname(path.resolve(projectsRoot)), fsMod);
		return !notes.complete || notes.names.has(name.toLowerCase());
	};

	for (const project of projects) {
		const taskDir = projectTaskDir(projectsRoot, project);
		if (!fsMod.existsSync(taskDir)) continue;
		const { noteDir } = taskDirContext(taskDir);
		const hubPath = path.join(noteDir, `${project}.md`);
		const open = taskBasenames(taskDir, fsMod);
		const inFolder = {
			done: taskBasenames(path.join(taskDir, 'done'), fsMod),
			dropped: taskBasenames(path.join(taskDir, 'dropped'), fsMod),
		};

		// Edits per note, applied once at the end.
		const edits = new Map(); // path -> content
		const read = (p) =>
			edits.has(p)
				? edits.get(p)
				: fsMod.existsSync(p)
					? fsMod.readFileSync(p, 'utf-8')
					: null;

		if (fsMod.existsSync(hubPath)) {
			for (const { basename } of taskLinksIn(read(hubPath))) {
				const where = SUBFOLDERS.find((s) => inFolder[s].has(basename));
				if (where && !open.has(basename)) {
					findings.push({
						kind: 'hub-link-to-closed',
						project,
						task: basename,
						file: hubPath,
						detail: `project hub links ${basename}, which is in ${where}/`,
					});
					edits.set(hubPath, removeTaskLinks(read(hubPath), basename).content);
				}
			}
		}

		for (const sub of SUBFOLDERS) {
			const indexPath = path.join(taskDir, sub, `${project}-${sub}.md`);
			const content = read(indexPath);
			if (content !== null) {
				for (const { basename } of taskLinksIn(content)) {
					if (!inFolder[sub].has(basename)) {
						findings.push({
							kind: 'index-link-without-file',
							project,
							task: basename,
							file: indexPath,
							detail: `${project}-${sub} links ${basename}, which has no file in ${sub}/`,
						});
						edits.set(
							indexPath,
							removeTaskLinks(read(indexPath), basename).content,
						);
					}
				}
			}
			for (const basename of [...inFolder[sub]].sort()) {
				const current = read(indexPath) ?? `# ${project} — ${sub}\n`;
				if (!contentLinksTask(current, basename)) {
					findings.push({
						kind: 'file-missing-from-index',
						project,
						task: basename,
						file: indexPath,
						detail: `${basename} is in ${sub}/ but ${project}-${sub} does not link it`,
					});
					edits.set(indexPath, addTaskLink(current, basename, 'Notes'));
				}
			}
		}

		checkHubLinks({
			project,
			taskDir,
			noteDir,
			hubPath,
			open,
			inFolder,
			known,
			inVault,
			read,
			edits,
			findings,
			fsMod,
		});

		if (fix) {
			for (const [p, content] of edits) {
				fsMod.mkdirSync(path.dirname(p), { recursive: true });
				fsMod.writeFileSync(p, content, 'utf-8');
			}
		}
	}

	return {
		ok: true,
		clean: findings.length === 0,
		fixed: fix && repairedAll(findings),
		findings,
		warnings: findings.map((f) => `${f.kind}: ${f.detail}`),
	};
}
