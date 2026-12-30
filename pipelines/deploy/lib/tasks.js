import fs from 'node:fs';
import path from 'node:path';
import { projectTaskDir, taskDirContext } from './vault-layout.js';
import {
	addListLink,
	addTaskLink,
	removeTaskLinks,
	renameTaskLinks,
} from './task-index-links.js';

/**
 * Canonical set of task state tokens (ticket-lifecycle-mode State Vocabulary).
 * Used in filename patterns and state validation across CLI tools.
 */
export const TASK_STATE_TOKENS = [
	'todo',
	'in-progress',
	'ready-for-review',
	'ready-for-qa',
	'changes-requested',
	'qa-passed',
	'done',
];

/**
 * A task id in a file name: a plain number, or on an Azure DevOps hub the
 * work item id Azure DevOps assigned, written `ado-<number>`.
 */
const TASK_ID = '(?:ado-)?\\d+';

/** The id in a task file name: `5`, or `ado-123`; null for any other name. */
export function taskIdOf(filename) {
	const m = path
		.basename(filename)
		.match(new RegExp(`^task_(${TASK_ID})(?:_|\\.md$)`));
	return m ? m[1] : null;
}

/**
 * The id a ticket name starts with (`task_<id>`, then anything but a digit), or
 * null. Looser than `taskIdOf`: a branch slug may start with a hyphen.
 */
export function leadingTaskId(name) {
	const m = new RegExp(`^task_(${TASK_ID})(?![0-9])`).exec(name ?? '');
	return m ? m[1] : null;
}

function taskNum(filename) {
	const m = filename.match(/^task_(\d+)_/);
	return m ? parseInt(m[1], 10) : 0;
}

function listMdFiles(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
}

/** Project root for a task file (handles tasks already under projects/<name>/done/ or /dropped/). */
export function projectDirFromTaskPath(taskPath) {
	const dir = path.dirname(taskPath);
	const base = path.basename(dir);
	return base === 'done' || base === 'dropped' ? path.dirname(dir) : dir;
}

export function doneTasksDir(projectDir) {
	return path.join(projectDir, 'done');
}

/**
 * Dropped-tasks subfolder for a project, mirroring `doneTasksDir` above.
 * Pairs with the vault-shaped `changeTaskStatus` move support for the
 * `dropped` terminal state.
 */
export function droppedTasksDir(projectDir) {
	return path.join(projectDir, 'dropped');
}

/**
 * Parse YAML-like frontmatter from a markdown file.
 * Supports scalar string values and simple string arrays (  - item).
 * Returns { meta: object, body: string, hadFrontmatter: boolean }.
 *
 * `hadFrontmatter: false` signals a legacy task file with no `---...---`
 * YAML block — the entire original content came back as `body`. Callers
 * that write a fresh YAML `status:` frontmatter block onto such a file
 * (`changeTaskStatus`, `updateTaskFields`) use this flag to strip the
 * stale `**State:**` bold-text line from `body` so the rewritten file
 * has a single source of truth for state, not a duplicate contradictory field.
 */
export function parseFrontmatter(content) {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
	if (!match) return { meta: {}, body: content, hadFrontmatter: false };

	const meta = {};
	const lines = match[1].split(/\r?\n/);
	let currentArrayKey = null;

	for (const line of lines) {
		const arrayItem = line.match(/^\s{2,}- (.+)$/);
		const arrayStart = line.match(/^([\w-]+):\s*$/);
		const keyValue = line.match(/^([\w-]+):\s+(.+)$/);

		if (currentArrayKey && arrayItem) {
			meta[currentArrayKey].push(arrayItem[1].trim());
		} else if (arrayStart) {
			currentArrayKey = arrayStart[1];
			meta[currentArrayKey] = [];
		} else if (keyValue) {
			currentArrayKey = null;
			meta[keyValue[1]] = keyValue[2].trim();
		}
	}

	// An empty `status:` line is no status, not an empty list.
	if (Array.isArray(meta.status) && meta.status.length === 0) meta.status = '';

	return { meta, body: match[2], hadFrontmatter: true };
}

/**
 * Strip a legacy `**State:** <value>` bold-text line from a task file body.
 * Only ever called for the no-frontmatter case — i.e. when the body about
 * to be rewritten under a fresh YAML frontmatter block is the *entire*
 * original legacy-format file content. Matches and removes only the first
 * `**State:** ...` line; no other legacy bold-text field (`**Verifier:**`,
 * `**Repo:**`, `**GitHub:**`, etc.) is touched.
 */
function stripLegacyStateLine(body) {
	return body.replace(/^\*\*State:\*\*[ \t]*.*\r?\n?/m, '');
}

/**
 * Whether a task file in `dir` is in the todo state, decided per file the
 * same way `listAllTasks` classifies it: a repo-files-shaped file (state-token
 * filename infix) is todo when that infix is `todo`; a vault-shaped file (no
 * infix) is todo when its `status:` frontmatter maps to `todo`. A file whose
 * status is missing or unrecognized is not todo.
 */
function isTodoTask(dir, file) {
	// A file under done/ is finished work whatever its status says.
	if (path.basename(dir) === 'done') return false;
	if (hasStateTokenInfix(file)) return filenameInfix(file) === 'todo';
	if (!new RegExp(`^task_${TASK_ID}_.+\\.md$`).test(file)) return false;
	try {
		const { meta } = parseFrontmatter(
			fs.readFileSync(path.join(dir, file), 'utf-8'),
		);
		return readStatusToken(meta.status) === 'todo';
	} catch {
		return false;
	}
}

/**
 * Find the lowest-numbered todo task file in a project directory, for either
 * task shape (state-token infix, or `status:` frontmatter).
 * Returns the absolute file path, or null if none found.
 */
export function findCurrentTask(projectDir) {
	if (!fs.existsSync(projectDir)) return null;
	const files = fs
		.readdirSync(projectDir)
		.filter((f) => isTodoTask(projectDir, f))
		.sort((a, b) => taskNum(a) - taskNum(b));
	return files.length > 0 ? path.join(projectDir, files[0]) : null;
}

/**
 * List all project directories under projectsRoot with their pending/completed task counts.
 * Returns an array of { project, projectDir, todos: string[], inFlight: Array<{file, state}>, dones: string[] }
 *
 * - todos: files in todo state only (auto-dispatchable)
 * - inFlight: files in intermediate states (in-progress, ready-for-review, ready-for-qa, changes-requested, qa-passed) with state token
 * - dones: files in done state (terminal)
 *
 * Shape-agnostic per file: a repo-files-shaped file (state-token
 * filename infix present) is classified from that infix, unchanged from
 * before. A vault-shaped file (no infix -- `task_<id>_<slug>.md`) is
 * classified from its `status:` frontmatter via the same status->bucket
 * mapping `changeTaskStatus`'s `stateToToken` already encodes, so vault-tier
 * projects are never left entirely uncategorized.
 */
export function listAllTasks(projectsRoot) {
	if (!fs.existsSync(projectsRoot)) return [];
	return fs
		.readdirSync(projectsRoot, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((e) => {
			const projectDir = projectTaskDir(projectsRoot, e.name);
			const doneDir = doneTasksDir(projectDir);
			const rootFiles = listMdFiles(projectDir).filter((f) =>
				f.match(new RegExp(`^task_${TASK_ID}_.+$`)),
			);
			const doneFiles = listMdFiles(doneDir).filter((f) =>
				f.match(new RegExp(`^task_${TASK_ID}_.+$`)),
			);

			const todos = [];
			const dones = [];
			const inFlight = [];
			const unrecognized = [];

			const classify = (file, dir) => {
				let token = hasStateTokenInfix(file) ? filenameInfix(file) : null;
				if (!token) {
					// Vault-shaped (no valid infix): derive the bucket token from the
					// `status:` frontmatter field instead. An unrecognized/malformed
					// status is tracked in `unrecognized` rather than silently dropped,
					// so callers can report it (consistent with the existing repo-files
					// behavior of ignoring non-matching filenames, but observable).
					try {
						const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
						const { meta } = parseFrontmatter(raw);
						token = readStatusToken(meta.status);
					} catch {
						// A ticket filed under done/ with a missing or unrecognized
						// status is finished work with sloppy frontmatter, not drift.
						if (dir === doneDir) {
							token = 'done';
						}
					}
					if (!token) {
						// stateToToken threw Unknown lifecycle state; track this file
						// so the caller can report it instead of silently dropping it.
						try {
							const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
							const { meta } = parseFrontmatter(raw);
							unrecognized.push({ file, status: meta.status });
						} catch {
							// File unreadable or unparseable; still track it as unrecognized.
							unrecognized.push({ file, status: undefined });
						}
						return;
					}
				}
				if (dir === doneDir && token !== 'done' && token !== 'dropped') {
					// Filed as finished but still carries a live status: report the
					// drift, never offer it for dispatch.
					unrecognized.push({ file, status: token, inDone: true });
					return;
				}
				if (token === 'todo') {
					todos.push(file);
				} else if (token === 'done') {
					dones.push(file);
				} else {
					inFlight.push({ file, state: token });
				}
			};

			for (const file of rootFiles) classify(file, projectDir);
			for (const file of doneFiles) classify(file, doneDir);

			todos.sort((a, b) => taskNum(a) - taskNum(b));
			dones.sort((a, b) => taskNum(a) - taskNum(b));
			inFlight.sort((a, b) => taskNum(a.file) - taskNum(b.file));
			unrecognized.sort((a, b) => taskNum(a.file) - taskNum(b.file));

			return {
				project: e.name,
				projectDir,
				todos,
				inFlight,
				dones,
				unrecognized,
			};
		});
}

/**
 * Find a specific task by number or slug.
 * Matches both repo-files-shaped filenames (any state-token infix -- todo,
 * in-progress, ready-for-review, ready-for-qa, changes-requested, qa-passed,
 * done) and vault-shaped filenames with no infix at all
 * (`task_<id>_<slug>.md`). e.g. query matching the task id matches
 * "task_<id>_in-progress_feature.md" as well as a vault-shaped
 * "task_<id>_feature.md".
 * Returns the absolute file path, or null if not found.
 */
export function findTaskByQuery(projectDir, query) {
	if (!fs.existsSync(projectDir)) return null;
	const files = fs
		.readdirSync(projectDir)
		.filter((f) => f.match(new RegExp(`^task_${TASK_ID}_.+\\.md$`)));

	const num = parseInt(query, 10);
	if (!Number.isNaN(num)) {
		const byNum = files.find((f) => taskNum(f) === num);
		if (byNum) return path.join(projectDir, byNum);
	}

	const needle = String(query).toLowerCase();
	const bySlug = files.find((f) => f.toLowerCase().includes(needle));
	return bySlug ? path.join(projectDir, bySlug) : null;
}

/**
 * Find a task in one project folder for the id-taking `task` commands.
 *
 * Unlike `findTaskByQuery` this (a) also looks in the project's `done/` and
 * `dropped/` folders, so a closed or dropped ticket still resolves, and (b) matches a numeric id
 * exactly: `5`, `task_N` and `Task_N` match that task number exactly and never a longer one
 * (`5` never matches task 50 or 15). Any other query is a slug fragment, as in `findTaskByQuery`.
 * A live ticket wins over one in `done/`, and that over one in `dropped/`,
 * if a project holds both.
 * Returns the absolute file path, or null.
 */
export function findTaskInProject(projectDir, query) {
	const needleText = String(query);
	const idMatch = needleText.match(/^(?:task_)?(ado-\d+|\d+)$/i);
	// A number matches by value (`05` is task 5); an Azure DevOps id (`ado-123`)
	// matches the whole id.
	const adoId =
		idMatch && /^ado-/i.test(idMatch[1]) ? idMatch[1].toLowerCase() : null;
	const num = idMatch && !adoId ? parseInt(idMatch[1], 10) : null;
	const needle = needleText.toLowerCase();
	for (const dir of [
		projectDir,
		doneTasksDir(projectDir),
		droppedTasksDir(projectDir),
	]) {
		if (!fs.existsSync(dir)) continue;
		const files = fs
			.readdirSync(dir, { withFileTypes: true })
			.filter(
				(e) =>
					e.isFile() && new RegExp(`^task_${TASK_ID}_.+\\.md$`).test(e.name),
			)
			.map((e) => e.name);
		const hit = adoId
			? files.find((f) => taskIdOf(f) === adoId)
			: num !== null
				? files.find((f) => taskNum(f) === num)
				: files.find((f) => f.toLowerCase().includes(needle));
		if (hit) return path.join(dir, hit);
	}
	return null;
}

/**
 * Every task number used under a project's task folder, mapped to the first
 * file using it. Walks all subfolders (done/, dropped/, test-*, ...) and counts
 * a `task_<n>` file with or without a state infix.
 *
 * @param {string} projectDir
 * @param {object} [fsMod]
 * @returns {Map<number, string>}
 */
export function taskNumbersInTree(projectDir, fsMod = fs) {
	const used = new Map();
	const walk = (dir) => {
		let entries;
		try {
			entries = fsMod.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				walk(path.join(dir, entry.name));
			} else {
				const m = entry.name.match(/^task_(\d+)(?:_|\.md$)/);
				if (m && !used.has(Number(m[1]))) used.set(Number(m[1]), entry.name);
			}
		}
	};
	walk(projectDir);
	return used;
}

/**
 * Next free task number: one past the highest number in the tree
 * (see taskNumbersInTree). A number is never reused.
 */
export function nextFreeTaskNumber(projectDir, fsMod = fs) {
	return Math.max(0, ...taskNumbersInTree(projectDir, fsMod).keys()) + 1;
}

/**
 * Task number of a task file name, or null when it has none. An Azure DevOps
 * task (`task_ado-123_...`) has no number of its own: its id is returned as
 * the string `ado-123`, which reads the same in `task_<id>` references.
 */
export function taskNumberOf(filename) {
	const m = path.basename(filename).match(/^task_(\d+)_/);
	if (m) return parseInt(m[1], 10);
	const ado = path.basename(filename).match(/^task_(ado-\d+)_/);
	return ado ? ado[1] : null;
}

/**
 * Load a skill's SKILL.md content.
 * Returns the file content string, or null if the skill directory or file doesn't exist.
 */
export function loadSkillContent(skillsRoot, skillName) {
	const skillPath = path.join(skillsRoot, skillName, 'SKILL.md');
	if (!fs.existsSync(skillPath)) return null;
	return fs.readFileSync(skillPath, 'utf-8');
}

const STATE_TOKEN_MAP = {
	'state:ready-for-implementation': 'todo',
	'state:todo': 'todo',
	todo: 'todo',
	'state:in-progress': 'in-progress',
	'state:ready-for-review': 'ready-for-review',
	'state:ready-for-qa': 'ready-for-qa',
	'state:changes-requested': 'changes-requested',
	'state:qa-passed': 'qa-passed',
	closed: 'done',
	dropped: 'dropped',
};

/**
 * Status values the read path (`listAllTasks`, `isTodoTask`) accepts: every
 * key `stateToToken` accepts, plus `done`, which vault tickets use in
 * practice. `done` is read-only: it is not in `STATE_TOKEN_MAP`, so the write
 * path keeps writing the canonical `closed`.
 */
export function acceptedStatusValues() {
	return [...Object.keys(STATE_TOKEN_MAP), 'done'];
}

/**
 * The states a transition may be asked to write: the keys `stateToToken`
 * accepts. Shown to a caller that gave none, or a state that is not one.
 */
export function writableTaskStates() {
	return Object.keys(STATE_TOKEN_MAP);
}

/** Read-path twin of `stateToToken`: also reads `status: done` as the done bucket. */
function readStatusToken(status) {
	return status === 'done' ? 'done' : stateToToken(status);
}

/**
 * Map lifecycle state to filename token.
 * Per the ticket-lifecycle-mode state vocabulary.
 * Throws on unknown state to prevent silent bugs.
 *
 * Exported so `task-cli.js`'s `createTask` reuses this mapping: a freshly
 * created task's status and (free-tier) filename infix agree from the start,
 * the same mapping `changeTaskStatus` already uses for transitions. Not the
 * same vocabulary as `statusToInfix` below, which serves ticket-drift.js's own
 * looser matching needs and deliberately keeps
 * `state:ready-for-implementation` distinct from `todo` there (see
 * `PRE_DISPATCH_INFIXES` in ticket-drift.js) — this function is the one whose
 * output always equals `filenameInfix`'s vocabulary for a task file whose
 * status and filename infix genuinely agree.
 */
export function stateToToken(state) {
	const map = STATE_TOKEN_MAP;
	if (!map[state]) {
		throw new Error(
			`Unknown lifecycle state: ${state}. Valid states: ${Object.keys(map).join(', ')}`,
		);
	}
	return map[state];
}

// ── Per-file shape detection (repo-files vs. vault) ─────────────────────────
//
// A task file either carries a state-token filename infix (repo-files shape,
// e.g. `task_<id>_todo_slug.md`) or it doesn't (vault shape, e.g.
// `task_<id>_slug.md` -- see storage/obsidian.md's rename-free `transition-state`
// convention). This is decided per file, not via a global tier flag or a
// plugin-file presence check, so behavior stays correct even if a projects
// root ever mixed both shapes. `ticket-drift.js` proved this exact detection
// pattern first for its own drift-check purposes; these two functions are
// the single shared implementation -- `ticket-drift.js` imports them from
// here rather than keeping its own local copies.

/**
 * Extract the filename state infix (e.g. "todo", "qa-passed", "done") from
 * a task filename like "task_<id>_todo_slug.md". Returns null when the
 * filename carries no infix at all (vault-shaped, e.g. "task_<id>_slug.md")
 * or otherwise doesn't match the pattern.
 */
export function filenameInfix(filename) {
	const match = filename.match(/^task_(?:ado-)?\d+_([a-z-]+)_/);
	return match ? match[1] : null;
}

/**
 * Map a `status:` frontmatter value to the equivalent filename infix used by
 * repo-files-style task files. Used by ticket-drift.js as a fallback when the
 * filename carries no infix (vault-shaped files, where filenames are
 * `task_<id>_<slug>.md` with no embedded state token).
 *
 * Returns null for status values that have no direct infix equivalent (legacy
 * or non-canonical values); those are never flagged by infix-based shapes.
 *
 * @param {string|undefined} status
 * @returns {string|null}
 */
export function statusToInfix(status) {
	const map = {
		closed: 'done',
		'state:qa-passed': 'qa-passed',
		'state:ready-for-qa': 'ready-for-qa',
		'state:changes-requested': 'changes-requested',
		'state:ready-for-review': 'ready-for-review',
		'state:in-progress': 'in-progress',
		'state:ready-for-implementation': 'ready-for-implementation',
		'state:todo': 'todo',
		todo: 'todo',
	};
	return map[status] ?? null;
}

/**
 * Whether `filename` carries a valid state-token filename infix (repo-files
 * shape) as opposed to no infix at all (vault shape). Built on `filenameInfix`
 * above, validated against the canonical `TASK_STATE_TOKENS` list so an
 * incidental hyphen segment in a vault slug is never mistaken for a real
 * state token.
 *
 * Exported so `status-cli.js` reuses this exact detection predicate instead of
 * re-deriving it from `filenameInfix` + `TASK_STATE_TOKENS` itself.
 */
export function hasStateTokenInfix(filename) {
	const infix = filenameInfix(filename);
	return infix !== null && TASK_STATE_TOKENS.includes(infix);
}

/**
 * What tells two ticket files of one number apart, the same after a state
 * change renames the file: its name without the state token and `.md`.
 */
export function ticketFileKey(filename) {
	const stem = String(filename).replace(/\.md$/, '');
	return hasStateTokenInfix(filename)
		? stem.replace(`_${filenameInfix(filename)}_`, '_')
		: stem;
}

// ── Vault-shaped hub-note bookkeeping on move-to-terminal-state ────────────
//
// Mirrors task-create.js's `ensureProjectHubNote` (create-task) pattern: a
// per-project hub note at `Tasks/<project>/<project>.md` lists every open
// task under `## Tasks`, and a per-subfolder hub note at
// `Tasks/<project>/<subfolder>/<project>-<subfolder>.md` lists every task
// moved into that subfolder under `## Notes` — see storage/obsidian.md's
// Hierarchical index notes section for the `<project>-<subfolder>` naming
// convention. Both operations are idempotent: re-running a transition to an
// already-moved task's terminal state must not duplicate either wikilink.

/** Path to a project's hub note, derived from its project directory. */
export function projectHubNotePath(projectDir) {
	const { project, noteDir } = taskDirContext(projectDir);
	return path.join(noteDir, `${project}.md`);
}

/** Path to a project's `<subfolder>` hub note (e.g. `done`, `dropped`). */
export function subfolderHubNotePath(projectDir, subfolder) {
	const { project } = taskDirContext(projectDir);
	return path.join(projectDir, subfolder, `${project}-${subfolder}.md`);
}

/**
 * Remove every list line linking the task from a hub/index note: the exact
 * `- [[task_id_slug]]` line, and the variants with trailing text, `|alias`,
 * `#heading` or a path-form target (see task-index-links.js). No-op
 * (idempotent) when the note doesn't exist yet or no line matches.
 */
function removeWikilinkFromHubNote(hubNotePath, taskFilenameNoExt) {
	if (!fs.existsSync(hubNotePath)) return;
	const raw = fs.readFileSync(hubNotePath, 'utf-8');
	const { content, removed } = removeTaskLinks(raw, taskFilenameNoExt);
	if (removed === 0) return; // idempotent no-op: nothing to remove
	fs.writeFileSync(hubNotePath, content, 'utf-8');
}

/**
 * Append a `- [[task_id_slug]]` link line under a subfolder hub note's
 * `## Notes` section, creating the hub note with a minimal starter shape
 * (mirroring `ensureProjectHubNote`'s create-task precedent) if it doesn't
 * exist yet for this project/subfolder. Idempotent: a task already linked
 * (in any link form) is not duplicated.
 */
function appendWikilinkToSubfolderHubNote(
	projectDir,
	subfolder,
	taskFilenameNoExt,
) {
	const { project } = taskDirContext(projectDir);
	const hubNotePath = subfolderHubNotePath(projectDir, subfolder);

	if (!fs.existsSync(hubNotePath)) {
		fs.mkdirSync(path.dirname(hubNotePath), { recursive: true });
		fs.writeFileSync(
			hubNotePath,
			`# ${project} — ${subfolder}\n\n## Notes\n\n- [[${taskFilenameNoExt}]]\n`,
			'utf-8',
		);
		return;
	}

	const raw = fs.readFileSync(hubNotePath, 'utf-8');
	const updated = addTaskLink(raw, taskFilenameNoExt, 'Notes');
	if (updated !== raw) fs.writeFileSync(hubNotePath, updated, 'utf-8');
}

/**
 * Add a `- [[task_id_slug]]` link line under `## Tasks` of the project hub
 * note when that note exists and does not already link the task. A missing
 * hub note is left alone (idempotent, no invented structure).
 */
function appendWikilinkToProjectHubNote(projectDir, taskFilenameNoExt) {
	const hubNotePath = projectHubNotePath(projectDir);
	if (!fs.existsSync(hubNotePath)) return;
	const raw = fs.readFileSync(hubNotePath, 'utf-8');
	const updated = addTaskLink(raw, taskFilenameNoExt, 'Tasks');
	if (updated !== raw) fs.writeFileSync(hubNotePath, updated, 'utf-8');
}

/** A task folder in the vault layout keeps its hub note one level up. */
function isVaultTaskDir(projectDir) {
	return taskDirContext(projectDir).noteDir !== projectDir;
}

/** Link the `<subfolder>` list from the project hub note, when both exist. */
function linkListFromProjectHubNote(projectDir, subfolder) {
	const hubNotePath = projectHubNotePath(projectDir);
	const listPath = subfolderHubNotePath(projectDir, subfolder);
	if (!fs.existsSync(hubNotePath) || !fs.existsSync(listPath)) return;
	const raw = fs.readFileSync(hubNotePath, 'utf-8');
	const updated = addListLink(raw, path.basename(listPath, '.md'));
	if (updated !== raw) fs.writeFileSync(hubNotePath, updated, 'utf-8');
}

/** An open ticket that keeps its name and folder changes no note. */
function staysOpen(taskPath, newBasename, token) {
	const folder = path.basename(path.dirname(taskPath));
	return (
		path.basename(taskPath) === newBasename &&
		token !== 'done' &&
		folder !== 'done' &&
		folder !== 'dropped'
	);
}

/**
 * Carry a renamed task through the three indexes: in the one it now belongs in
 * the line keeps its place under the new name, from the others it is dropped.
 */
function renameTaskIndexLinks(projectDir, oldName, newName, where) {
	const notes = {
		open: projectHubNotePath(projectDir),
		done: subfolderHubNotePath(projectDir, 'done'),
		dropped: subfolderHubNotePath(projectDir, 'dropped'),
	};
	for (const [list, notePath] of Object.entries(notes)) {
		if (list !== where) {
			removeWikilinkFromHubNote(notePath, oldName);
		} else if (oldName !== newName && fs.existsSync(notePath)) {
			const raw = fs.readFileSync(notePath, 'utf-8');
			const updated = renameTaskLinks(raw, oldName, newName);
			if (updated !== raw) fs.writeFileSync(notePath, updated, 'utf-8');
		}
	}
	syncTaskIndexLinks(projectDir, newName, where);
}

/**
 * Keep the three task indexes in step after a task lands in `where`
 * ('open' = Tasks/, 'done', 'dropped'): drop its link from the two indexes it
 * is not in, add it to the one it is in. Idempotent, so it also repairs a
 * stale link left by an earlier move.
 */
function syncTaskIndexLinks(projectDir, taskFilenameNoExt, where) {
	if (where !== 'open') {
		removeWikilinkFromHubNote(
			projectHubNotePath(projectDir),
			taskFilenameNoExt,
		);
	}
	for (const sub of ['done', 'dropped']) {
		if (sub !== where) {
			removeWikilinkFromHubNote(
				subfolderHubNotePath(projectDir, sub),
				taskFilenameNoExt,
			);
		}
	}
	if (where === 'open') {
		appendWikilinkToProjectHubNote(projectDir, taskFilenameNoExt);
	} else {
		appendWikilinkToSubfolderHubNote(projectDir, where, taskFilenameNoExt);
		if (isVaultTaskDir(projectDir)) {
			linkListFromProjectHubNote(projectDir, where);
		}
	}
}

/**
 * Serialize frontmatter object to YAML-like string. Throws on a line break in a
 * field name or value: it would read back as another field, `status` included.
 */
export function serializeFrontmatter(meta) {
	const lines = [];
	for (const [key, value] of Object.entries(meta)) {
		if ([key, ...[value].flat()].some((text) => /[\r\n]/.test(String(text)))) {
			throw new Error(
				`field ${JSON.stringify(key)} cannot hold a line break; nothing was changed`,
			);
		}
		if (Array.isArray(value)) {
			lines.push(`${key}:`);
			for (const item of value) {
				lines.push(`  - ${item}`);
			}
		} else {
			lines.push(`${key}: ${value}`);
		}
	}
	return lines.join('\n');
}

/**
 * Change a task's lifecycle state, updating both frontmatter and filename atomically.
 *
 * @param {string} taskPath - Current task file path
 * @param {string} targetState - New lifecycle state (e.g., 'state:in-progress'). Required: a missing or unknown state throws before anything is written.
 * @param {object} [frontmatterUpdates] - Additional frontmatter fields to update (e.g., { 'fail-count': 1 })
 * @returns {string} New task file path
 *
 * Examples:
 * - changeTaskStatus(path, 'closed') → moves _todo_ to done/_done_
 * - changeTaskStatus(path, 'state:in-progress') → renames to _in-progress_ and updates frontmatter status
 * - changeTaskStatus(path, 'state:ready-for-qa', { 'fail-count': 1 }) → updates both status and fail-count
 *
 * Vault-shaped behavior: when `taskPath`'s filename carries no
 * state-token infix (per `hasStateTokenInfix` above), per
 * storage/obsidian.md's `transition-state` contract this performs a single
 * write of the `status:` frontmatter (plus any `frontmatterUpdates`) and does
 * NOT rename the file -- the returned path equals the input path. Repo-files-
 * shaped files (infix present) are renamed; in the vault layout the three task
 * indexes follow the new name.
 */
export function changeTaskStatus(
	taskPath,
	targetState,
	frontmatterUpdates = {},
) {
	// Validate targetState before touching anything -- on both the vault-shaped
	// and repo-files-shaped paths. An unknown state must throw here, before any
	// frontmatter mutation or disk write, so a typo'd state name fails loud
	// with the file left byte-for-byte untouched, matching the "no silent
	// success" contract this codebase already establishes elsewhere.
	const token = stateToToken(targetState);

	const projectDir = projectDirFromTaskPath(taskPath);
	const raw = fs.readFileSync(taskPath, 'utf-8');
	const { meta, body, hadFrontmatter } = parseFrontmatter(raw);
	const newBody = hadFrontmatter ? body : stripLegacyStateLine(body);

	// Update frontmatter
	meta.status = targetState;
	for (const [key, value] of Object.entries(frontmatterUpdates)) {
		meta[key] = String(value);
	}

	const basename = path.basename(taskPath);

	if (!hasStateTokenInfix(basename)) {
		// Vault-shaped: filename never changes (Obsidian resolves [[wikilink]]s
		// by filename, not path). A task in Tasks/ moving between non-terminal
		// states stays a single in-place write: no move, no index change.
		const newContent = `---\n${serializeFrontmatter(meta)}\n---\n${newBody}`;

		const taskFilenameNoExt = basename.replace(/\.md$/, '');
		const currentDir = path.basename(path.dirname(taskPath));
		const isTerminal = token === 'done' || token === 'dropped';

		// Terminal state: directory-only move into done/ or dropped/. Any
		// non-terminal state on a task in done/ or dropped/ moves it back out
		// into the project's Tasks/ folder. Filename stays byte-identical --
		// only the containing folder changes. Every move re-syncs the three
		// indexes (project hub, done, dropped).
		if (isTerminal || currentDir === 'done' || currentDir === 'dropped') {
			const targetDir = isTerminal
				? token === 'done'
					? doneTasksDir(projectDir)
					: droppedTasksDir(projectDir)
				: projectDir;
			fs.mkdirSync(targetDir, { recursive: true });
			const newPath = path.join(targetDir, basename);

			fs.writeFileSync(taskPath, newContent, 'utf-8');
			if (taskPath !== newPath) {
				fs.renameSync(taskPath, newPath);
			}

			syncTaskIndexLinks(
				projectDir,
				taskFilenameNoExt,
				isTerminal ? path.basename(targetDir) : 'open',
			);
			return newPath;
		}

		fs.writeFileSync(taskPath, newContent, 'utf-8');
		return taskPath;
	}

	// Repo-files-shaped (infix present) from here. `dropped` has no
	// filename-infix equivalent in TASK_STATE_TOKENS today -- deliberately not
	// added (see storage/obsidian.md's `done`/`dropped` vault-only move
	// contract). Fail loud rather than silently rename to an infix
	// `hasStateTokenInfix` doesn't recognize.
	if (token === 'dropped') {
		throw new Error(
			`Transition to 'dropped' is not supported for repo-files-shaped tasks (no filename-infix convention exists for 'dropped'): ${basename}`,
		);
	}

	// Determine new filename token
	const match = basename.match(
		/^(task_(?:ado-)?\d+)_(todo|in-progress|ready-for-review|ready-for-qa|changes-requested|qa-passed|done)_(.+)$/,
	);
	if (!match) {
		throw new Error(
			`Task filename does not match expected pattern: ${basename}`,
		);
	}
	const [, prefix, , slug] = match;
	const newBasename = `${prefix}_${token}_${slug}`;

	// Built before anything is written: a refused value leaves no trace.
	const newContent = `---\n${serializeFrontmatter(meta)}\n---\n${newBody}`;

	// Determine target directory (done/ for terminal states, project root otherwise)
	let targetDir = projectDir;
	if (token === 'done') {
		targetDir = doneTasksDir(projectDir);
		fs.mkdirSync(targetDir, { recursive: true });
	}

	const newPath = path.join(targetDir, newBasename);

	// Write atomically: update content, then rename
	fs.writeFileSync(taskPath, newContent, 'utf-8');
	if (taskPath !== newPath) {
		fs.renameSync(taskPath, newPath);
	}

	if (isVaultTaskDir(projectDir) && !staysOpen(taskPath, newBasename, token)) {
		renameTaskIndexLinks(
			projectDir,
			basename.replace(/\.md$/, ''),
			newBasename.replace(/\.md$/, ''),
			token === 'done' ? 'done' : 'open',
		);
	}

	return newPath;
}

/**
 * Edit frontmatter fields on a task file WITHOUT renaming it (no state
 * transition). Use `changeTaskStatus` when a rename is also required.
 *
 * @param {string} taskPath
 * @param {object} fields - map of frontmatter key -> value to set/overwrite
 * @returns {string} the (unchanged) task file path
 */
export function updateTaskFields(taskPath, fields) {
	const raw = fs.readFileSync(taskPath, 'utf-8');
	const { meta, body, hadFrontmatter } = parseFrontmatter(raw);

	// Only strip the legacy `**State:**` body line when this write is about
	// to introduce a `status` frontmatter field on a previously-frontmatter-
	// less file — that's the only case where a duplicate/contradictory-state
	// field would be created (e.g. `task update-field <id> status <value>`
	// on a legacy file). Updating an unrelated field (e.g. `fail-count`) on
	// a legacy file must NOT strip `**State:**` — doing so would delete the
	// file's only source of truth for state instead of de-duplicating it.
	const introducesStatus =
		hadFrontmatter === false &&
		Object.prototype.hasOwnProperty.call(fields, 'status');
	const newBody = introducesStatus ? stripLegacyStateLine(body) : body;

	for (const [key, value] of Object.entries(fields)) {
		// null removes the field (used to clear the optional status fields).
		if (value === null) delete meta[key];
		else meta[key] = String(value);
	}

	const newContent = `---\n${serializeFrontmatter(meta)}\n---\n${newBody}`;
	fs.writeFileSync(taskPath, newContent, 'utf-8');
	return taskPath;
}

/**
 * Append content to a named section (e.g. `## Gap Closure`, `## QA Report`,
 * `## Log`) in a task file's body. If the section heading already exists,
 * the content is appended underneath it (after a blank line); otherwise a
 * new `## <section>` heading is added at the end of the body.
 *
 * Does not touch frontmatter or filename — use `changeTaskStatus` /
 * `updateTaskFields` for those.
 *
 * @param {string} taskPath
 * @param {string} section - section name without the `##` prefix, e.g. "Gap Closure"
 * @param {string} content - markdown content to append under the section
 * @returns {string} the (unchanged) task file path
 */
export function appendTaskSection(taskPath, section, content) {
	const raw = fs.readFileSync(taskPath, 'utf-8');
	const { meta, body } = parseFrontmatter(raw);

	const heading = `## ${section}`;
	const headingRegex = new RegExp(
		`^${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
		'm',
	);

	let newBody;
	if (headingRegex.test(body)) {
		// Section exists — append content under it, before the next `## ` heading (or EOF).
		const lines = body.split('\n');
		const headingIdx = lines.findIndex((line) => headingRegex.test(line));
		let nextHeadingIdx = lines.findIndex(
			(line, i) => i > headingIdx && /^##\s/.test(line),
		);
		if (nextHeadingIdx === -1) nextHeadingIdx = lines.length;

		const before = lines.slice(0, nextHeadingIdx);
		const after = lines.slice(nextHeadingIdx);
		// Trim trailing blank lines from `before` so we control spacing precisely.
		while (before.length && before[before.length - 1].trim() === '')
			before.pop();

		newBody = [...before, '', content.trim(), '', ...after].join('\n');
	} else {
		const trimmedBody = body.replace(/\s+$/, '');
		newBody = `${trimmedBody}\n\n${heading}\n\n${content.trim()}\n`;
	}

	const newContent = `---\n${serializeFrontmatter(meta)}\n---\n${newBody}`;
	fs.writeFileSync(taskPath, newContent, 'utf-8');
	return taskPath;
}

// ── Wave computation ─────────────────────────────────────────────────────────

/**
 * Extract a numeric task id from a filename or a depends_on/id reference
 * string. Accepts "task_<id>_todo_x.md", "task_<id>", or a bare numeric id.
 * Returns the id as a string (e.g. "170"), or null if no digits found.
 */
function extractTaskId(value) {
	if (typeof value !== 'string') return null;
	const m = value.match(/(\d+)/);
	return m ? m[1] : null;
}

/**
 * Convert a glob pattern (supporting `*` within a segment and `**` as a
 * whole path segment meaning "zero or more segments") into an anchored
 * RegExp.
 */
function globToRegex(glob) {
	const segments = glob.split('/').map((seg) => {
		if (seg === '**') return '.*';
		const escaped = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		return escaped.replace(/\*/g, '[^/]*');
	});
	return new RegExp('^' + segments.join('/') + '$');
}

/**
 * Produce a concrete sample path from a glob by replacing wildcard segments
 * with a literal placeholder, preserving literal segments and extensions.
 */
function globSample(glob) {
	return glob
		.split('/')
		.map((seg) => {
			if (seg === '**') return 'x';
			return seg.replace(/\*/g, 'x');
		})
		.join('/');
}

/**
 * Heuristic overlap check between two glob patterns: true if either
 * pattern's regex matches a sample derived from the other (or they are
 * identical). This is a practical approximation of glob intersection —
 * sufficient for detecting the common "same file" / "same directory tree"
 * conflicts task `touches` frontmatter is meant to flag, without pulling in
 * a full glob-intersection dependency.
 */
export function globsOverlap(a, b) {
	if (a === b) return true;
	const regexA = globToRegex(a);
	const regexB = globToRegex(b);
	return regexA.test(globSample(b)) || regexB.test(globSample(a));
}

/**
 * Compute wave-parallel groups of dispatchable (`todo`) tasks for a project.
 * Read/compute-only — never mutates task state or dispatches
 * anything; the caller (Architect) proposes the result to the team lead for
 * confirmation per `task-automation-flow`.
 *
 * Algorithm:
 *  1. Parse every task file in the project (todo, in-flight, and done) to
 *     build the full `depends_on` graph, keyed by numeric task id.
 *  2. Detect cycles across that full graph — reachable from any todo task —
 *     via DFS. A cycle is a hard error (`ok: false`), not a silently wrong
 *     or empty wave.
 *  3. Restrict candidates to tasks in the `todo` state (dispatchable).
 *  4. Two candidates conflict (cannot share a wave) when either:
 *       - a direct `depends_on` edge exists between them (either direction), or
 *       - any of their `touches` globs overlap (see `globsOverlap`).
 *     Tasks with no `touches` declared impose no glob-based conflict.
 *  5. Greedily assign candidates (in ascending task-id order) to the first
 *     wave with no conflicting member, opening a new wave otherwise.
 *
 * Returns `{ ok: true, project, waves: string[][] }` (array of arrays of
 * task id strings, e.g. `[["170","172"],["175"]]`) or
 * `{ ok: false, error }` on a missing project or a dependency cycle.
 */
export function computeWaves(project, { projectsRoot = 'projects' } = {}) {
	if (!project) return { ok: false, error: 'project is required' };

	const all = listAllTasks(projectsRoot);
	const entry = all.find((e) => e.project === project);
	if (!entry) return { ok: false, error: `project not found: ${project}` };

	const fileEntries = [
		...entry.todos.map((file) => ({ file, state: 'todo' })),
		...entry.inFlight,
		...entry.dones.map((file) => ({ file, state: 'done' })),
	];

	/** @type {Map<string, {id: string, file: string, state: string, dependsOn: string[], touches: string[]}>} */
	const nodes = new Map();

	for (const { file, state } of fileEntries) {
		const id = extractTaskId(file);
		if (!id) continue;

		const rootPath = path.join(entry.projectDir, file);
		const filePath = fs.existsSync(rootPath)
			? rootPath
			: path.join(doneTasksDir(entry.projectDir), file);
		if (!fs.existsSync(filePath)) continue;

		const raw = fs.readFileSync(filePath, 'utf-8');
		const { meta } = parseFrontmatter(raw);

		const dependsOnRaw = Array.isArray(meta.depends_on) ? meta.depends_on : [];
		const dependsOn = dependsOnRaw.map(extractTaskId).filter(Boolean);
		const touches = Array.isArray(meta.touches) ? meta.touches : [];

		nodes.set(id, { id, file, state, dependsOn, touches });
	}

	// Cycle detection over the full depends_on graph (WHITE/GRAY/BLACK DFS).
	const WHITE = 0,
		GRAY = 1,
		BLACK = 2;
	const color = new Map();
	for (const id of nodes.keys()) color.set(id, WHITE);

	function dfs(id, stack) {
		color.set(id, GRAY);
		stack.push(id);
		const node = nodes.get(id);
		if (node) {
			for (const depId of node.dependsOn) {
				if (!nodes.has(depId)) continue; // dangling reference: not a cycle risk
				if (color.get(depId) === GRAY) {
					const cycleStart = stack.indexOf(depId);
					return [...stack.slice(cycleStart), depId];
				}
				if (color.get(depId) === WHITE) {
					const found = dfs(depId, stack);
					if (found) return found;
				}
			}
		}
		stack.pop();
		color.set(id, BLACK);
		return null;
	}

	for (const id of nodes.keys()) {
		if (color.get(id) !== WHITE) continue;
		const cycle = dfs(id, []);
		if (cycle) {
			return {
				ok: false,
				error: `dependency cycle detected: ${cycle.map((c) => `task_${c}`).join(' -> ')}`,
			};
		}
	}

	// Candidates: dispatchable (todo) tasks only.
	const candidates = [...nodes.values()]
		.filter((n) => n.state === 'todo')
		.sort((a, b) => Number(a.id) - Number(b.id));

	if (candidates.length === 0) {
		return { ok: true, project, waves: [] };
	}

	function conflicts(a, b) {
		if (a.dependsOn.includes(b.id) || b.dependsOn.includes(a.id)) return true;
		for (const globA of a.touches) {
			for (const globB of b.touches) {
				if (globsOverlap(globA, globB)) return true;
			}
		}
		return false;
	}

	const waves = [];
	for (const candidate of candidates) {
		let placed = false;
		for (const wave of waves) {
			const hasConflict = wave.some((memberId) =>
				conflicts(candidate, nodes.get(memberId)),
			);
			if (!hasConflict) {
				wave.push(candidate.id);
				placed = true;
				break;
			}
		}
		if (!placed) waves.push([candidate.id]);
	}

	return { ok: true, project, waves };
}

/**
 * Build a focused dispatch prompt for a task file.
 * Skills declared in the frontmatter are listed by name only — the agent loads
 * them from its profile on demand rather than having content inlined here.
 *
 * Returns { meta, model, taskName, injectedSkills, missingSkills, prompt }
 */
export function buildDispatchPrompt(taskPath, skillsRoot) {
	const raw = fs.readFileSync(taskPath, 'utf-8');
	const { meta, body } = parseFrontmatter(raw);

	const skills = Array.isArray(meta.skills) ? meta.skills : [];
	const knownSkills = [];
	const missingSkills = [];

	for (const skillName of skills) {
		if (loadSkillContent(skillsRoot, skillName)) {
			knownSkills.push(skillName);
		} else {
			missingSkills.push(skillName);
		}
	}

	const agentLabel = [meta.agent, meta.mode].filter(Boolean).join(' / ');
	const model = meta.model ?? 'sonnet';
	const githubLine = meta.github ? `\n**GitHub:** \`${meta.github}\`` : '';
	const taskName = path.basename(taskPath);
	const skillsSummary = skills.length > 0 ? skills.join(', ') : 'none';
	const missingSummary =
		missingSkills.length > 0
			? ` | **Unknown skills:** ${missingSkills.join(', ')}`
			: '';

	const header =
		`<!-- DISPATCH -->\n` +
		`**Agent:** ${agentLabel || 'unspecified'} | **Model:** \`${model}\`${githubLine}\n` +
		`**Task:** \`${taskName}\`\n` +
		`**Skills required:** ${skillsSummary}${missingSummary}\n\n` +
		`---\n\n`;

	return {
		meta,
		model,
		taskName,
		injectedSkills: knownSkills,
		missingSkills,
		prompt: header + body,
	};
}
