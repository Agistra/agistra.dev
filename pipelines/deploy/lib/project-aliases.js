/**
 * project-aliases.js — resolve a project name through `projects.<name>.aliases`
 * in a hub's workspace.config.json.
 *
 * `npm run project -- rename <old> <new>` moves `projects.<old>` to
 * `projects.<new>` and records `aliases: ["<old>"]`. Refs written before the
 * rename (`task:<old>#task_N` in memory, closed tickets) keep the old name,
 * and memory files are generated, so they are not rewritten. Every tool that
 * turns a project name into a folder asks this module first: an alias gives
 * the project it now belongs to; any other name comes back unchanged.
 *
 * Also the one resolver of `projects.<name>.repoPath` (projectRepoPath).
 *
 * Pure: node:fs and node:path only (fs is injectable), so it ships unchanged
 * to every hub tier.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * The project a name refers to. A configured project name is itself; a name
 * listed in some project's `aliases` gives that project; anything else is
 * returned unchanged, so callers keep their own "not found" handling.
 *
 * @param {object|null|undefined} config  parsed workspace.config.json
 * @param {string} name
 * @returns {string}
 */
export function canonicalProjectName(config, name) {
	const projects = config?.projects;
	if (typeof name !== 'string' || !projects || typeof projects !== 'object')
		return name;
	if (Object.hasOwn(projects, name)) return name;
	for (const [project, info] of Object.entries(projects)) {
		if (Array.isArray(info?.aliases) && info.aliases.includes(name))
			return project;
	}
	return name;
}

/**
 * The hub's parsed workspace.config.json, or null when it is missing or not
 * valid JSON (alias resolution is then a no-op).
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {object|null}
 */
export function readHubConfig(hubRoot, fsMod = fs) {
	try {
		return JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		);
	} catch {
		return null;
	}
}

/** `canonicalProjectName` with the config read from `hubRoot`. */
export function canonicalProjectNameForHub(hubRoot, name, fsMod = fs) {
	return canonicalProjectName(readHubConfig(hubRoot, fsMod), name);
}

/**
 * A project's `repoPath` as an absolute path: relative to the hub, never to
 * the caller's working directory. The one resolver for every tool that turns
 * `projects.<name>.repoPath` into a folder (scan, work, project rename,
 * status, doctor), so they all name the same checkout. Null when unset.
 *
 * @param {string} hubRoot
 * @param {unknown} repoPath  `projects.<name>.repoPath` as configured
 * @returns {string|null}
 */
export function projectRepoPath(hubRoot, repoPath) {
	if (typeof repoPath !== 'string' || repoPath === '') return null;
	return path.resolve(hubRoot, repoPath);
}
