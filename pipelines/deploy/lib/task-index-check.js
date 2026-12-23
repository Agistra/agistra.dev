/**
 * `task check` -- report (and with `--fix` repair) task index links that are
 * out of step with where the task files are.
 *
 * Three kinds of defect, per project (`<project>.md` hub, `done/<project>-done.md`,
 * `dropped/<project>-dropped.md`):
 *  - `hub-link-to-closed`: the project hub links a task that sits in done/ or dropped/.
 *  - `index-link-without-file`: a done/dropped index links a task with no file in that folder.
 *  - `file-missing-from-index`: a task file in done/ or dropped/ its index does not link.
 *
 * Read-only unless `fix` is true.
 */
import fs from 'node:fs';
import path from 'node:path';
import { projectTaskDir, taskDirContext } from './vault-layout.js';
import {
	addTaskLink,
	contentLinksTask,
	removeTaskLinks,
	taskLinksIn,
} from './task-index-links.js';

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
		fixed: fix && findings.length > 0,
		findings,
		warnings: findings.map((f) => `${f.kind}: ${f.detail}`),
	};
}
