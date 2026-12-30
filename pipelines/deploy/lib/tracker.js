/**
 * tracker.js: the tracker interface. Every ticket and pull request call
 * the hub makes goes through the module the project's tracker setting (or the
 * hub's) in workspace.config.json selects; no other file runs a tracker CLI
 * itself.
 *
 *   selectTracker(config, { hubRoot?, project? }) -> { ok, name, tracker } | { ok: false, error }
 *   activeTracker({ hubRoot?, fsMod?, project? }) -> the selected module; throws TrackerSelectionError
 *   projectTrackers(config, { hubRoot? })        -> the selection of every configured project
 *   OPERATIONS                                    the names every module implements
 *
 * No `plugin` in the hub's `tracker` means GitHub. A name with no module fails with a
 * message that says what to change. `azure-devops` exists on the paid tiers. See tracker.README.md next to this file
 * for how a new module plugs in.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as github from './tracker-github.js';
import {
	hasProjectTrackers,
	readHubConfig,
	trackerProjectName,
} from './project-aliases.js';
import {
	trackerContractRelPath,
	trackerContractShips,
} from './tracker-contract.js';

/** The operations every tracker module exports (tracker.README.md describes each). */
export const OPERATIONS = Object.freeze([
	'detect',
	'createItem',
	'changeState',
	'addTag',
	'removeTag',
	'comment',
	'readComments',
	'describeCommentRead',
	'readItemState',
	'listItems',
	'findBranchPr',
	'latestBranchPr',
	'readPrState',
	'readDefaultBranch',
	'listOpenPrs',
	'commentOnPr',
	'createPr',
	'readRefState',
	'readStatus',
]);

/**
 * Operations only a tracker with labels implements. A module without labels
 * leaves all three out; the hub's label steps are then a no-op for it.
 */
export const LABEL_OPERATIONS = Object.freeze([
	'readRepoAccess',
	'listLabels',
	'createLabel',
]);

/** The tracker when it implements every label operation, else null. */
export function labelTracker(tracker) {
	return tracker &&
		LABEL_OPERATIONS.every((op) => typeof tracker[op] === 'function')
		? tracker
		: null;
}

export const DEFAULT_TRACKER = 'github';

/**
 * The Azure DevOps module ships to the paid tiers only. A hub of another tier
 * has no such file: the import fails with "module not found" for that file
 * alone and the module is simply absent. Any other failure is a real error.
 */
async function loadOptionalModule(specifier) {
	try {
		return await import(specifier);
	} catch (err) {
		if (
			err?.code === 'ERR_MODULE_NOT_FOUND' &&
			String(err.message).includes(specifier.replace('./', ''))
		) {
			return null;
		}
		throw err;
	}
}

const azureDevOps = await loadOptionalModule('./tracker-azure-devops.js');

const MODULES = Object.freeze({
	[github.NAME]: github,
	...(azureDevOps ? { [azureDevOps.NAME]: azureDevOps } : {}),
});

/** Plugin names that exist on some tiers only; absent from this hub's MODULES. */
const NOT_ON_THIS_HUB = Object.freeze(['azure-devops']);

/** The hub this file is deployed into: <hub>/pipelines/deploy/lib/. */
export const HUB_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..',
	'..',
);

export class TrackerSelectionError extends Error {
	constructor(message) {
		super(message);
		this.name = 'TrackerSelectionError';
	}
}

// ── lifecycle contract files ────────────────────────────────────────────────
// A tracker plugin is usable only when its lifecycle contract (create, update,
// lookup and verify procedures for agents) ships in the hub; see
// tracker-contract.js.
export { trackerContractRelPath, trackerContractShips };

// ── selection ───────────────────────────────────────────────────────────────

export { hasProjectTrackers };

/**
 * Pick the tracker module for one `plugin` value. `key` is the setting's name
 * in workspace.config.json and `remedy` what to remove to get rid of it; both
 * go into the message.
 */
function pickModule(plugin, { key, remedy, hubRoot, fsMod }) {
	if (plugin === undefined || plugin === null || plugin === '') {
		return {
			ok: true,
			name: DEFAULT_TRACKER,
			tracker: MODULES[DEFAULT_TRACKER],
		};
	}
	const fix = `Remove ${remedy}, or set ${remedy === key ? 'it' : key} to "${DEFAULT_TRACKER}"`;
	if (typeof plugin === 'string' && Object.hasOwn(MODULES, plugin)) {
		// A module other than GitHub is usable only when its lifecycle contract
		// ships too: without it agents have no procedure for the parts that are
		// not commands.
		if (
			plugin !== DEFAULT_TRACKER &&
			!trackerContractShips(hubRoot, plugin, fsMod)
		) {
			return {
				ok: false,
				error: `${key} "${plugin}" in workspace.config.json cannot be used: this hub does not ship its lifecycle contract (${trackerContractRelPath(plugin)} under skills/ticket-lifecycle-mode). ${fix}`,
			};
		}
		return { ok: true, name: plugin, tracker: MODULES[plugin] };
	}
	if (NOT_ON_THIS_HUB.includes(plugin)) {
		return {
			ok: false,
			error: `${key} "${plugin}" in workspace.config.json cannot be used: this hub's tier does not include it (Azure DevOps is on the paid tiers). ${fix}`,
		};
	}
	return {
		ok: false,
		error: `unknown ${key} ${JSON.stringify(plugin)} in workspace.config.json: the known trackers are ${Object.keys(MODULES).join(', ')}. ${fix}`,
	};
}

/**
 * The tracker of one project's own setting. It replaces the hub's `tracker` as
 * a whole, and one that cannot be used is an error, never another tracker.
 */
function pickOwn(own, project, { hubRoot, fsMod }) {
	const remedy = `projects.${project}.tracker`;
	const key = `${remedy}.plugin`;
	const fail = (error) => ({
		ok: false,
		error: `project "${project}": ${error}`,
	});
	if (typeof own?.plugin !== 'string' || own.plugin === '') {
		return fail(
			`${remedy} in workspace.config.json needs a plugin (${Object.keys(MODULES).join(', ')}). Set ${key}, or remove ${remedy}`,
		);
	}
	const picked = pickModule(own.plugin, { key, remedy, hubRoot, fsMod });
	if (!picked.ok) return fail(picked.error);
	if (typeof picked.tracker.bindSettings !== 'function') return picked;
	const bound = picked.tracker.bindSettings(own, { project, own: true });
	if (!bound.ok)
		return fail(`${remedy} in workspace.config.json: ${bound.error}`);
	return { ...picked, tracker: bound.tracker };
}

/**
 * Pick the tracker module for a parsed workspace config: the project's own
 * `projects.<name>.tracker`, else the hub's `tracker`, else GitHub. An earlier
 * name of a renamed project reads that project's setting.
 *
 * @returns {{ ok: true, name: string, tracker: object } | { ok: false, error: string }}
 */
export function selectTracker(
	config,
	{ hubRoot = HUB_ROOT, fsMod = fs, project } = {},
) {
	if (project) {
		const { name, matches } = trackerProjectName(config, project);
		if (matches) {
			return {
				ok: false,
				error: `project "${project}" matches several registered projects that differ only in letter case (${matches.join(', ')}): use the exact name`,
			};
		}
		const own = config?.projects?.[name]?.tracker;
		if (own !== undefined && own !== null) {
			return pickOwn(own, name, { hubRoot, fsMod });
		}
		return forProject(pickHub(config, { hubRoot, fsMod }), config, name);
	}
	return pickHub(config, { hubRoot, fsMod });
}

function pickHub(config, { hubRoot, fsMod }) {
	return pickModule(config?.tracker?.plugin, {
		key: 'tracker.plugin',
		remedy: 'tracker.plugin',
		hubRoot,
		fsMod,
	});
}

/**
 * The hub's tracker as one project without a setting of its own uses it: bound
 * to the project so a sign-in message can name it. Only when the hub has a
 * named sign-in or trackers per project; any other hub gets the module as is.
 */
function forProject(picked, config, project) {
	const signIn = config?.tracker?.azureDevOps?.signIn ?? undefined;
	if (
		!picked.ok ||
		typeof picked.tracker.bindSettings !== 'function' ||
		!Object.hasOwn(config?.projects ?? {}, project) ||
		(signIn === undefined && !hasProjectTrackers(config))
	) {
		return picked;
	}
	const bound = picked.tracker.bindSettings(config.tracker, {
		project,
		own: false,
	});
	if (bound.ok) return { ...picked, tracker: bound.tracker };
	// Without a sign-in an unusable hub setting is reported by the call itself.
	if (signIn === undefined) return picked;
	return {
		ok: false,
		error: `project "${project}": tracker in workspace.config.json: ${bound.error}`,
	};
}

/** The hub's own tracker in words, for a line a person reads. */
export function describeHubTracker(config, opts = {}) {
	const picked = selectTracker(config, opts);
	if (!picked.ok) return JSON.stringify(config?.tracker?.plugin);
	if (picked.name !== 'azure-devops') return 'GitHub';
	const { organization, project } = config.tracker.azureDevOps ?? {};
	return organization && project
		? `Azure DevOps: ${organization}, project ${project}`
		: 'Azure DevOps';
}

/**
 * The selection of every configured project, for the commands that cover
 * several of them.
 *
 * @returns {Array<{ project: string } & ReturnType<typeof selectTracker>>}
 */
export function projectTrackers(config, opts = {}) {
	return Object.keys(config?.projects ?? {}).map((project) => ({
		project,
		...selectTracker(config, { ...opts, project }),
	}));
}

// Keyed by project ('' for the hub's own default): one project's answer must
// never be given to another.
const cached = new Map();

/**
 * The tracker module for `project`, or the hub's default without one. The
 * deployed hub's own selection is read once per project and process; pass
 * `hubRoot` to read another hub's.
 *
 * @throws {TrackerSelectionError} when the setting names no usable module
 */
export function activeTracker({ hubRoot, fsMod = fs, project } = {}) {
	const useCache = hubRoot === undefined && fsMod === fs;
	const slot = project ?? '';
	if (useCache && cached.has(slot)) return cached.get(slot);
	const root = hubRoot ?? HUB_ROOT;
	const selected = selectTracker(readHubConfig(root, fsMod), {
		hubRoot: root,
		fsMod,
		project,
	});
	if (!selected.ok) throw new TrackerSelectionError(selected.error);
	if (useCache) cached.set(slot, selected.tracker);
	return selected.tracker;
}
