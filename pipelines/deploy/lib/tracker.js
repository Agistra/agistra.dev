/**
 * tracker.js: the tracker interface. Every ticket and pull request call
 * the hub makes goes through the module `tracker.plugin` in
 * workspace.config.json selects; no other file runs a tracker CLI itself.
 *
 *   selectTracker(config, { hubRoot?, fsMod? })  -> { ok, name, tracker } | { ok: false, error }
 *   activeTracker({ hubRoot?, fsMod? })          -> the selected module; throws TrackerSelectionError
 *   OPERATIONS                                    the names every module implements
 *
 * `tracker.plugin` missing means GitHub. A name with no module fails with a
 * message that says what to change. `azure-devops` exists on the paid tiers. See tracker.README.md next to this file
 * for how a new module plugs in.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as github from './tracker-github.js';
import {
	trackerContractRelPath,
	trackerContractPath,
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
export { trackerContractRelPath, trackerContractPath, trackerContractShips };

// ── selection ───────────────────────────────────────────────────────────────

/**
 * Pick the tracker module for a parsed workspace config.
 *
 * @returns {{ ok: true, name: string, tracker: object } | { ok: false, error: string }}
 */
export function selectTracker(config, { hubRoot = HUB_ROOT, fsMod = fs } = {}) {
	const plugin = config?.tracker?.plugin;
	if (plugin === undefined || plugin === null || plugin === '') {
		return {
			ok: true,
			name: DEFAULT_TRACKER,
			tracker: MODULES[DEFAULT_TRACKER],
		};
	}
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
				error: `tracker.plugin "${plugin}" in workspace.config.json cannot be used: this hub does not ship its lifecycle contract (${trackerContractRelPath(plugin)} under skills/ticket-lifecycle-mode). Remove tracker.plugin, or set it to "${DEFAULT_TRACKER}"`,
			};
		}
		return { ok: true, name: plugin, tracker: MODULES[plugin] };
	}
	if (NOT_ON_THIS_HUB.includes(plugin)) {
		return {
			ok: false,
			error: `tracker.plugin "${plugin}" in workspace.config.json cannot be used: this hub's tier does not include it (Azure DevOps is on the paid tiers). Remove tracker.plugin, or set it to "${DEFAULT_TRACKER}"`,
		};
	}
	return {
		ok: false,
		error: `unknown tracker.plugin ${JSON.stringify(plugin)} in workspace.config.json: the known trackers are ${Object.keys(MODULES).join(', ')}. Remove tracker.plugin, or set it to "${DEFAULT_TRACKER}"`,
	};
}

/**
 * The parsed workspace.config.json in `hubRoot`, or null when there is none
 * or it cannot be read. A broken file is reported by the commands that need
 * its other settings; for tracker selection it means "nothing selected".
 */
function readHubConfig(hubRoot, fsMod) {
	try {
		return JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		);
	} catch {
		return null;
	}
}

let cached = null;

/**
 * The tracker module this hub selected. The deployed hub's own selection is
 * read once per process; pass `hubRoot` to read another hub's.
 *
 * @throws {TrackerSelectionError} when tracker.plugin names no usable module
 */
export function activeTracker({ hubRoot, fsMod = fs } = {}) {
	const useCache = hubRoot === undefined && fsMod === fs;
	if (useCache && cached) return cached;
	const root = hubRoot ?? HUB_ROOT;
	const selected = selectTracker(readHubConfig(root, fsMod), {
		hubRoot: root,
		fsMod,
	});
	if (!selected.ok) throw new TrackerSelectionError(selected.error);
	if (useCache) cached = selected.tracker;
	return selected.tracker;
}
