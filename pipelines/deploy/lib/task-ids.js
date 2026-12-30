/**
 * task-ids.js — resolve a task id to its ticket file, for the `task` commands.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
	findTaskInProject,
	taskNumberOf,
	projectDirFromTaskPath,
} from './tasks.js';
import { projectTaskDir, taskDirContext } from './vault-layout.js';

export const DEFAULT_PROJECTS_ROOT = 'projects';

/**
 * Project name of a task file path: the `<project>` folder, whether the file
 * sits in a flat project folder, `<project>/done/`, or a vault-shaped
 * `<project>/Tasks/` (or `Tasks/done/`).
 */
function projectOfTaskPath(taskPath) {
	return taskDirContext(projectDirFromTaskPath(taskPath)).project;
}

/**
 * Resolve a task id to a ticket, naming the project it belongs to.
 *
 * Accepted id formats:
 *  - a literal path to an existing `.md` file
 *  - "<project>#<query>" — query is a task number (`5` or `task_N`) or slug
 *    fragment, resolved inside `<projectsRoot>/<project>` (live folder, then
 *    its `done/`)
 *  - "<query>" alone — searched across every project folder. When exactly one
 *    project matches it is used. When more than one matches the id is
 *    ambiguous and nothing is picked: the caller gets every match as
 *    `project#task_N` and must rerun with one of them.
 *
 * Returns one of:
 *  - `{ path, project }`
 *  - `{ path: null }` when nothing matches
 *  - `{ path: null, ambiguous: true, error, matches: [{ ref, project, path }] }`
 */
export function resolveTask(
	id,
	{ projectsRoot = DEFAULT_PROJECTS_ROOT, fsMod = fs } = {},
) {
	if (typeof id !== 'string' || id.length === 0) return { path: null };

	if (id.endsWith('.md') && fsMod.existsSync(id)) {
		const resolved = path.resolve(id);
		return { path: resolved, project: projectOfTaskPath(resolved) };
	}

	const hashIdx = id.indexOf('#');
	if (hashIdx !== -1) {
		const project = id.slice(0, hashIdx);
		const query = id.slice(hashIdx + 1);
		const found = findTaskInProject(
			projectTaskDir(projectsRoot, project),
			query,
		);
		return found ? { path: found, project } : { path: null };
	}

	if (!fsMod.existsSync(projectsRoot)) return { path: null };
	const projects = fsMod
		.readdirSync(projectsRoot, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.sort();

	const matches = [];
	for (const project of projects) {
		const found = findTaskInProject(projectTaskDir(projectsRoot, project), id);
		if (!found) continue;
		const num = taskNumberOf(found);
		matches.push({
			ref: `${project}#${num === null ? id : `task_${num}`}`,
			project,
			path: found,
		});
	}

	if (matches.length === 0) return { path: null };
	if (matches.length === 1) {
		return { path: matches[0].path, project: matches[0].project };
	}
	const list = matches.map((m) => `  ${m.ref}  (${m.path})`).join('\n');
	return {
		path: null,
		ambiguous: true,
		error:
			`ambiguous task id "${id}": it matches ${matches.length} projects. ` +
			`Nothing was read or changed. Rerun with the project, one of:\n${list}`,
		matches,
	};
}

/**
 * Resolve a task file path from an id (see `resolveTask`). Returns the
 * absolute file path, or null when nothing matches or the id is ambiguous.
 * The commands use `resolveTask` so they can report the ambiguity.
 */
export function resolveTaskPath(id, opts = {}) {
	return resolveTask(id, opts).path;
}

/**
 * Failure result for an id that did not resolve to one ticket: the
 * ambiguity error with its matches, or the plain not-found error.
 */
export function unresolvedResult(id, resolved) {
	return resolved.ambiguous
		? { ok: false, error: resolved.error, matches: resolved.matches }
		: { ok: false, error: `task not found: ${id}` };
}

/**
 * Warning text when the resolved file's ticket number differs from the number
 * the id asked for, else null. The asked-for number is the leading digits of
 * the id's query part (`project#task_<n>`, `project#<n>`, `project#<n>_slug`);
 * an id with no leading number (a pure slug, or a file path) is never flagged.
 */
export function numberMismatchWarning(id, resolvedPath) {
	if (typeof id !== 'string' || id.endsWith('.md')) return null;
	const query = id.includes('#') ? id.slice(id.indexOf('#') + 1) : id;
	const m = query.match(/^(?:task_)?(\d+)/i);
	const got = taskNumberOf(resolvedPath);
	if (!m || got === null) return null;
	const asked = parseInt(m[1], 10);
	if (asked === got) return null;
	return `asked for ${asked} but resolved ${path.basename(resolvedPath)} (task ${got}); check this is the ticket you meant`;
}
