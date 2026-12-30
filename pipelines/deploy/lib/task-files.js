/**
 * task-files.js — `task read`, `list`, `waves`, `update-field` and
 * `append-section`: the commands that only touch task files.
 */

import fs from 'node:fs';

import {
	parseFrontmatter,
	updateTaskFields,
	appendTaskSection,
	listAllTasks,
	computeWaves,
} from './tasks.js';
import { normalizeTicketField } from './status-fields.js';
import { readHubConfig } from './project-aliases.js';
import { discoverAgentIds } from './agent-discovery.js';
import { refuseText } from './handed-text.js';
import {
	DEFAULT_PROJECTS_ROOT,
	resolveTask,
	unresolvedResult,
} from './task-ids.js';
import {
	trackerFor,
	trackerRefusal,
	foreignRefusal,
	ownTrackerRefusal,
	trackerReport,
} from './task-tracker-ref.js';

const REFERENCE_FIELDS = ['github', 'github-issue', 'azure-devops'];

/** Why a write to this task file is refused for its reference, or null. */
function refuseForeign(hubRoot, project, taskPath, field) {
	// The reference fields stay writable: that is how a wrong one is fixed.
	if (REFERENCE_FIELDS.includes(field)) return null;
	let read;
	try {
		read = parseFrontmatter(fs.readFileSync(taskPath, 'utf-8'));
	} catch {
		return null; // the write below reports an unreadable file
	}
	return foreignRefusal(hubRoot, project, read.meta, read.body);
}

/** The field that holds the tracker's own link must hold one it can read. */
function linkRefusal(hubRoot, project, field, value) {
	const tracker = trackerFor(hubRoot, project);
	return tracker?.REF_FIELD === field && !tracker.parseRef(String(value))
		? `${field} must be a work item link, like https://dev.azure.com/<org>/<project>/_workitems/edit/<id>; nothing was changed`
		: null;
}

/**
 * `task read <id>` — read a single task file's frontmatter and body.
 */
export function readTask(id, opts = {}) {
	const resolved = resolveTask(id, opts);
	const taskPath = resolved.path;
	if (!taskPath || !fs.existsSync(taskPath)) {
		return unresolvedResult(id, resolved);
	}
	const raw = fs.readFileSync(taskPath, 'utf-8');
	const { meta, body } = parseFrontmatter(raw);
	return { ok: true, project: resolved.project, path: taskPath, meta, body };
}

/**
 * `task list <project> [--state S]` — list task files for a project,
 * optionally filtered by filename-infix state token (e.g. "todo",
 * "in-progress", "ready-for-qa").
 */
export function listTasks(
	project,
	{ state, projectsRoot = DEFAULT_PROJECTS_ROOT, hubRoot } = {},
) {
	if (!project) return { ok: false, error: 'project is required' };
	const all = listAllTasks(projectsRoot);
	const entry = all.find((e) => e.project === project);
	if (!entry) return { ok: false, error: `project not found: ${project}` };

	let tasks = [
		...entry.todos.map((file) => ({ file, state: 'todo' })),
		...entry.inFlight,
		...entry.dones.map((file) => ({ file, state: 'done' })),
		...entry.unrecognized.map((item) => ({
			file: item.file,
			state: 'unrecognized',
			status: item.status,
		})),
	];
	if (state) tasks = tasks.filter((t) => t.state === state);

	return { ok: true, project, tasks, ...trackerReport(hubRoot, project) };
}

const DEFAULT_MAX_BUILDERS = 2;

/**
 * The most Builders this hub may run at once: `batch.maxBuilders`, default 2.
 * A bad value falls back to the default and is reported.
 *
 * @returns {{ maxBuilders: number, warning?: string }}
 */
export function resolveMaxBuilders(config) {
	const v = config?.batch?.maxBuilders;
	if (v === undefined) return { maxBuilders: DEFAULT_MAX_BUILDERS };
	if (!Number.isInteger(v) || v < 1) {
		return {
			maxBuilders: DEFAULT_MAX_BUILDERS,
			warning: `workspace.config.json batch.maxBuilders must be a whole number of 1 or more; got ${JSON.stringify(v)}; using ${DEFAULT_MAX_BUILDERS}`,
		};
	}
	return { maxBuilders: v };
}

/**
 * `task waves <project>` — compute eligible parallel groups of `todo` tasks
 * for a project. Read/compute-only: never dispatches or
 * transitions state. See the module doc comment of task-cli.js for the confirmation-gate
 * contract this command feeds into. The result also carries the hub's Builder
 * cap; it does not change the groups.
 */
export function wavesCommand(
	project,
	{ projectsRoot = DEFAULT_PROJECTS_ROOT, hubRoot } = {},
) {
	return {
		...computeWaves(project, { projectsRoot }),
		...resolveMaxBuilders(hubRoot ? readHubConfig(hubRoot) : null),
	};
}

/** Why a field name or value must not be saved, or null. */
function refuseFieldText(field, value) {
	return (
		refuseText(field, 'field name') ?? refuseText(value ?? '', 'field value')
	);
}

/**
 * `task update-field <id> <field> <value>` — edit a single frontmatter
 * field without a state transition (no rename). Use `transition` for
 * state changes.
 */
export function updateField(id, field, value, opts = {}) {
	if (!field) return { ok: false, error: 'field is required' };
	// First: the messages below quote the field name and the value.
	const refusal = refuseFieldText(field, value);
	if (refusal) return { ok: false, error: refusal };
	// Any other name could read back as another field, `status` included.
	if (!/^[\w-]+$/.test(field)) {
		return {
			ok: false,
			error: `a field name takes only letters, digits, _ and -; got ${JSON.stringify(field)}. Nothing was changed`,
		};
	}
	// A missing value is not an empty one: leaving it off must not clear the
	// field. To clear, say so (an empty string, or null).
	if (value === undefined) {
		return {
			ok: false,
			error:
				'value is required (pass null to clear a field); nothing was changed',
		};
	}
	if (field === 'status') {
		return {
			ok: false,
			error:
				'status is changed with "task transition <id> <state>"; nothing was changed',
		};
	}
	const resolved = resolveTask(id, opts);
	const refused = trackerRefusal(opts.hubRoot, resolved.project);
	if (refused) return { ok: false, error: refused };
	const taskPath = resolved.path;
	if (!taskPath) return unresolvedResult(id, resolved);
	const { project } = resolved;

	// The optional status fields (queue, go, waiting_on, ask) are checked and
	// normalised first; an empty value clears one. A literal `null` clears any
	// field, rather than being stored as the text "null".
	const clear = String(value ?? '').trim() === 'null';
	const normalized = normalizeTicketField(field, clear ? '' : value, {
		agents: opts.hubRoot ? discoverAgentIds({ hubRoot: opts.hubRoot }) : [],
	});
	if (!normalized.ok) {
		return { ok: false, error: normalized.error, project, path: taskPath };
	}

	const foreign = refuseForeign(opts.hubRoot, project, taskPath, field);
	if (foreign) return { ok: false, error: foreign, project, path: taskPath };

	const badLink = clear
		? null
		: linkRefusal(opts.hubRoot, project, field, value);
	if (badLink) {
		return { ok: false, error: badLink, project, path: taskPath };
	}

	try {
		updateTaskFields(taskPath, {
			[field]:
				normalized.value === undefined
					? clear
						? null
						: value
					: normalized.value,
		});
	} catch (err) {
		return {
			ok: false,
			error: `update-field failed: ${err.message}`,
			project,
			path: taskPath,
		};
	}
	return { ok: true, project, path: taskPath, field, value };
}

/**
 * `task append-section <id> <section-name> <content>` — append markdown
 * content under a named `## <section-name>` heading in the task file's
 * body. Creates the heading if it doesn't already exist.
 */
export function appendSection(id, section, content, opts = {}) {
	if (!section) return { ok: false, error: 'section is required' };
	if (typeof content !== 'string' || content.trim() === '') {
		return { ok: false, error: 'content is required' };
	}
	const resolved = resolveTask(id, opts);
	const taskPath = resolved.path;
	if (!taskPath) return unresolvedResult(id, resolved);
	const { project } = resolved;
	const refused =
		ownTrackerRefusal(opts.hubRoot, project) ??
		refuseForeign(opts.hubRoot, project, taskPath);
	if (refused) return { ok: false, error: refused, project, path: taskPath };

	// Checked before writing, never partially writes the file. The section name
	// becomes a heading in the file, so it is checked too.
	const refusal =
		refuseText(section, 'section name') ?? refuseText(content, 'section text');
	if (refusal) {
		return { ok: false, error: refusal, project, path: taskPath };
	}

	try {
		appendTaskSection(taskPath, section, content);
	} catch (err) {
		return {
			ok: false,
			error: `append-section failed: ${err.message}`,
			project,
			path: taskPath,
		};
	}
	return { ok: true, project, path: taskPath, section };
}
