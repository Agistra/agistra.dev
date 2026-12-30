/**
 * task-create.js — `task create`: write a new task file.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
	taskNumbersInTree,
	stateToToken,
	serializeFrontmatter,
} from './tasks.js';
import { projectTaskDir } from './vault-layout.js';
import { addTaskLink } from './task-index-links.js';
import { refuseText } from './handed-text.js';
import { DEFAULT_PROJECTS_ROOT } from './task-ids.js';

/**
 * Create (if absent) or update the project hub note — vault-shaped hubs
 * only, per the active storage plugin's create-task contract. Creates the note
 * with the documented minimal starter shape (`# <project>` / `## Tasks`) on
 * first use, then appends a `[[task_<id>_<slug>]]` link line under `## Tasks`
 * on every call, first or subsequent. The minimal starter shape has exactly
 * one section, so appending at the end of the note is equivalent to
 * appending under `## Tasks`.
 */
function ensureProjectHubNote(projectsRoot, project, taskFilenameNoExt, fsMod) {
	const hubNotePath = path.join(projectsRoot, project, `${project}.md`);
	const linkLine = `- [[${taskFilenameNoExt}]]`;

	if (!fsMod.existsSync(hubNotePath)) {
		fsMod.mkdirSync(path.dirname(hubNotePath), { recursive: true });
		fsMod.writeFileSync(
			hubNotePath,
			`# ${project}\n\n## Tasks\n\n${linkLine}\n`,
			'utf-8',
		);
		return;
	}

	const raw = fsMod.readFileSync(hubNotePath, 'utf-8');
	// Under `## Tasks`, the section the close/reopen paths read and clear.
	fsMod.writeFileSync(
		hubNotePath,
		addTaskLink(raw, taskFilenameNoExt, 'Tasks'),
		'utf-8',
	);
}

/**
 * The task file's text, or why it cannot be written. The check reads the exact
 * content (frontmatter and body) before anything is written.
 */
function taskFileText(meta, body) {
	let content;
	try {
		content = `---\n${serializeFrontmatter(meta)}\n---\n${body}`;
	} catch (err) {
		return { error: err.message };
	}
	const refusal = refuseText(content, 'task file text');
	return refusal ? { error: refusal } : { content };
}

/**
 * `task create <project> <id> <slug> [--status S] [--verifier V]
 * [--github-issue URL] [--fail-count N] [--parked BOOL] [--agent A]
 * [--model M] [--skills a,b,c] [--token-budget N]` — write a new
 * task file. `fields` carries every optional frontmatter field named by the
 * active storage plugin's create-task contract (the files under
 * `skills/agent-foundations/storage/`): `verifier`, `fail-count`, `parked`,
 * `github-issue`, `agent`, `model`, `skills`, `token-budget`. `fields.status`
 * (if present) is the initial lifecycle state; both contracts list `status`
 * and `verifier` as required.
 *
 * `isVaultShaped` decides the on-disk shape — resolved by the caller
 * (`runCli`) from `--hub-root`'s `workspace.config.json` `hubType` via
 * `isVaultBackedHubType`, the same mechanism `resolveTasksRoot` already uses
 * for `--hub-root` (see `runCli` in task-cli.js), not re-derived here:
 *
 *  - `true` (vault-shaped): filename carries NO state-token infix
 *    (`task_<id>_<slug>.md`). Also creates/updates the project hub note,
 *    whose `[[task_<id>_<slug>]]` forward link is the sole explicit link
 *    between hub and task — the vault viewer's own backlinks panel and graph view
 *    surface the reverse direction automatically, so no `[[<project>]]`
 *    link is written into the task's body.
 *  - `false` (free-tier, the default): preserves the existing repo-files
 *    convention unchanged — filename carries the initial status's
 *    filename-infix token (`task_<id>_<token>_<slug>.md`). No hub note.
 */
export function createTask(
	project,
	id,
	slug,
	{
		fields = {},
		body = '',
		projectsRoot = DEFAULT_PROJECTS_ROOT,
		isVaultShaped = false,
		fsMod = fs,
	} = {},
) {
	if (!project) return { ok: false, error: 'project is required' };
	if (!id) return { ok: false, error: 'id is required' };
	if (!slug) return { ok: false, error: 'slug is required' };
	if (!fields.verifier) return { ok: false, error: 'verifier is required' };

	const status = fields.status ?? 'state:ready-for-implementation';
	let token;
	try {
		token = stateToToken(status);
	} catch (err) {
		return { ok: false, error: err.message };
	}

	const projectDir = projectTaskDir(projectsRoot, project);
	// `auto` takes the next free number; an explicit number that any task file in
	// the project already uses (any folder, with or without a state infix) is
	// refused rather than reused.
	const usedNumbers = taskNumbersInTree(projectDir, fsMod);
	const nextFree = Math.max(0, ...usedNumbers.keys()) + 1;
	if (id === 'auto') {
		id = String(nextFree);
	} else if (/^\d+$/.test(String(id)) && usedNumbers.has(Number(id))) {
		return {
			ok: false,
			error: `task number ${id} is already used by ${usedNumbers.get(Number(id))}; use "auto" or ${nextFree}`,
		};
	}
	const filenameNoExt = isVaultShaped
		? `task_${id}_${slug}`
		: `task_${id}_${token}_${slug}`;
	const taskPath = path.join(projectDir, `${filenameNoExt}.md`);

	if (fsMod.existsSync(taskPath)) {
		return { ok: false, error: `task file already exists: ${taskPath}` };
	}

	const { status: _status, ...restFields } = fields;
	const meta = { status, ...restFields };

	const taskBody = body;
	const text = taskFileText(meta, taskBody);
	if (text.error) return { ok: false, error: text.error };
	const fileContent = text.content;

	fsMod.mkdirSync(projectDir, { recursive: true });
	fsMod.writeFileSync(taskPath, fileContent, 'utf-8');

	if (isVaultShaped) {
		ensureProjectHubNote(projectsRoot, project, filenameNoExt, fsMod);
	}

	return { ok: true, path: taskPath };
}
