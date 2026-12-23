#!/usr/bin/env node
/**
 * resolve-path.js — absolute-path resolver for the Memory/Task/Document/
 * Learnings stores defined by the Storage Plugin Contract
 * (agents/skills/agent-foundations/reference/stores.md).
 *
 * Usage: node tools/resolve-path.js <store> <arg> [--hub-root <path>] [--json]
 *   store: memory | rules | task | document | learnings
 *   arg:   agent id (memory, rules) | project id (task) | collection (document) | store name (learnings)
 *          A project id may be an earlier name of a renamed project
 *          (`projects.<name>.aliases` in workspace.config.json).
 *
 * Run from the hub root, or pass --hub-root <path> when the cwd is somewhere else
 * (a subagent started in a code worktree): the hub is then the path given, never
 * the cwd. Detects the active storage plugin by checking for
 * `skills/agent-foundations/storage/obsidian.md` (vault-backed tiers) vs its
 * absence (repo-files default — the free-tier shape), then maps the store +
 * arg to an absolute path using that plugin's documented folder table. This
 * replaces the by-hand path computation the Memory Path Resolution protocol
 * previously asked every agent to perform inline.
 *
 * Output: one JSON object on stdout, always.
 *   success: { ok: true, store, plugin, path }
 *            memory adds `shape`: single-note | migrated | absent | mixed.
 *            A migrated agent (keyed entry files, no single note) resolves to
 *            its HOT index, Memory/<agent>/<agent>-hot.md; every other shape
 *            keeps Memory/<agent>.md.
 *            rules returns `paths` instead of `path`: the files the agent reads for its
 *            permanent rules, team rules first, each `{ scope, path, exists }`. A file that
 *            does not exist means no rules, not an error.
 *   failure: { ok: false, code, error }
 * Exit code: 0 on success, 1 on any failure (bad usage, invalid arg, or a
 * plugin file present with an unresolvable vault root).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STORES = ['memory', 'rules', 'task', 'document', 'learnings'];
const HUB_WIDE_DOC_COLLECTIONS = [
	'decisions',
	'architecture',
	'reports',
	'proposals',
];
const LEARNINGS_STORES = ['LEARNINGS', 'ERRORS', 'FEATURE_REQUESTS'];

function fail(code, error) {
	return { ok: false, code, error };
}

/**
 * Reject names that could escape the hub root (path separators, "..",
 * drive prefixes) or are not plain strings. Shared across every store's
 * `<arg>` — none of them are meant to be anything but a single path
 * segment.
 */
function assertSafeName(label, value) {
	if (typeof value !== 'string' || value.length === 0) {
		return fail('invalid-arg', `${label} is required`);
	}
	if (
		value.includes('/') ||
		value.includes('\\') ||
		value.includes('..') ||
		path.isAbsolute(value)
	) {
		return fail(
			'invalid-arg',
			`${label} ${JSON.stringify(value)} must be a plain name, not a path`,
		);
	}
	return { ok: true };
}

/**
 * Detect the active storage plugin by presence of its file under
 * `skills/agent-foundations/storage/`, per the Memory Path Resolution
 * protocol's own step 1. `obsidian.md` present → vault-backed hub;
 * otherwise (no storage directory, or only `repo-files.md`) → repo-files
 * default, matching every free-tier hub shipping no plugin file at all.
 *
 * @param {string} hubRoot
 * @param {object} fsMod
 * @returns {'obsidian' | 'repo-files'}
 */
export function detectPlugin(hubRoot, fsMod = fs) {
	const obsidianPath = path.join(
		hubRoot,
		'skills',
		'agent-foundations',
		'storage',
		'obsidian.md',
	);
	return fsMod.existsSync(obsidianPath) ? 'obsidian' : 'repo-files';
}

/**
 * Resolve the memory/task root segments via the hub's own
 * `pipelines/deploy/lib/memory-root.js` — the single source of truth for
 * those two segments, already shipped to every deployed hub. A synthetic
 * hubType ('dev:sub' for obsidian, 'dev' for repo-files) selects the
 * correct branch without reading workspace.config.json — detection here is
 * plugin-file-presence based, per the ticket's own resolution rule, not
 * hubType-based.
 *
 * @param {string} hubRoot
 * @returns {Promise<{ resolveMemoryRoot: Function, resolveTasksRoot: Function } | null>}
 */
export async function loadMemoryRootModule(hubRoot) {
	const modPath = path.resolve(hubRoot, 'pipelines/deploy/lib/memory-root.js');
	try {
		return await import(pathToFileURL(modPath).href);
	} catch {
		return null;
	}
}

/**
 * Load the vault layout resolver (`pipelines/deploy/lib/vault-layout.js`),
 * which ships beside memory-root.js. Null when the hub predates it; callers
 * then keep the legacy paths.
 *
 * @param {string} hubRoot
 * @returns {Promise<object | null>}
 */
export async function loadVaultLayoutModule(hubRoot) {
	const modPath = path.resolve(hubRoot, 'pipelines/deploy/lib/vault-layout.js');
	try {
		return await import(pathToFileURL(modPath).href);
	} catch {
		return null;
	}
}

/**
 * A project id as the project it names now: an earlier name listed in
 * `projects.<name>.aliases` (workspace.config.json, set by `npm run project --
 * rename`) gives the current one. Unchanged when the hub predates
 * `pipelines/deploy/lib/project-aliases.js` or has no readable config.
 *
 * @param {string} hubRoot
 * @param {string} project
 * @param {object} fsMod
 * @returns {Promise<string>}
 */
export async function canonicalProjectId(hubRoot, project, fsMod = fs) {
	const modPath = path.resolve(
		hubRoot,
		'pipelines/deploy/lib/project-aliases.js',
	);
	try {
		const mod = await import(pathToFileURL(modPath).href);
		return mod.canonicalProjectNameForHub(hubRoot, project, fsMod);
	} catch {
		return project;
	}
}

/**
 * Load the layout resolver and report the layout of a vault-backed hub
 * (always the projects layout). Null module: the hub predates the resolver.
 *
 * @param {string} hubRoot
 * @returns {Promise<{ layoutMod: object | null, layout: string }>}
 */
async function resolveVaultLayoutFor(hubRoot) {
	const layoutMod = await loadVaultLayoutModule(hubRoot);
	return {
		layoutMod,
		layout: layoutMod?.resolveVaultLayout('dev:sub') ?? 'projects',
	};
}

/**
 * Shape of an agent's memory under `root`, judged with the shared helpers in
 * pipelines/deploy/lib/memory-scaffold.js (shipped to every tier). When that
 * module cannot be loaded the single note alone decides.
 *
 * @param {string} hubRoot
 * @param {string} root absolute memory root
 * @param {string} agent
 * @param {object} fsMod
 * @returns {Promise<'single-note' | 'migrated' | 'absent' | 'mixed'>}
 */
async function memoryShape(hubRoot, root, agent, fsMod) {
	const hasNote = fsMod.existsSync(path.join(root, `${agent}.md`));
	let scaffold = null;
	try {
		scaffold = await import(
			pathToFileURL(
				path.resolve(hubRoot, 'pipelines/deploy/lib/memory-scaffold.js'),
			).href
		);
	} catch {
		// Fall through: the note alone decides.
	}
	// The shared definition (a keyed tree with empty tiers is still `migrated`).
	if (scaffold?.memoryShape)
		return scaffold.memoryShape({ memoryRoot: root, agentId: agent, fsMod });
	// An older scaffold module without the shared definition: entries alone decide.
	const keyed =
		scaffold?.hasKeyedEntries?.({ memoryRoot: root, agentId: agent, fsMod }) ??
		false;
	if (hasNote) return keyed ? 'mixed' : 'single-note';
	return keyed ? 'migrated' : 'absent';
}

/**
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {string} options.store
 * @param {string} options.arg
 * @param {object} [options.fsMod]
 * @returns {Promise<{ ok: true, store: string, plugin: string, path: string, shape?: string } | { ok: false, code: string, error: string }>}
 */
export async function resolvePath({ hubRoot, store, arg, fsMod = fs }) {
	if (!STORES.includes(store)) {
		return fail(
			'invalid-store',
			`store must be one of ${STORES.join(', ')}; got ${JSON.stringify(store)}`,
		);
	}

	const plugin = detectPlugin(hubRoot, fsMod);
	const vaultRoot = path.join(hubRoot, 'vault');
	if (plugin === 'obsidian' && !fsMod.existsSync(vaultRoot)) {
		return fail(
			'vault-root-missing',
			`storage plugin "obsidian" is active but ${vaultRoot} does not exist`,
		);
	}

	if (store === 'memory') {
		const safe = assertSafeName('agent id', arg);
		if (!safe.ok) return safe;
		const mod = await loadMemoryRootModule(hubRoot);
		if (!mod)
			return fail(
				'memory-root-unavailable',
				'could not load pipelines/deploy/lib/memory-root.js',
			);
		const root = mod.resolveMemoryRoot(
			hubRoot,
			plugin === 'obsidian' ? 'dev:sub' : 'dev',
		);
		const shape = await memoryShape(hubRoot, root, arg, fsMod);
		// A vault-backed agent has no single note: with no memory yet, its first
		// `memory add` creates the keyed tree, so the path is the HOT index it will have.
		const keyed =
			shape === 'migrated' || (shape === 'absent' && plugin === 'obsidian');
		const file = keyed
			? path.join(root, arg, `${arg}-hot.md`)
			: path.join(root, `${arg}.md`);
		return { ok: true, store, plugin, path: file, shape };
	}

	if (store === 'rules') {
		const safe = assertSafeName('agent id', arg);
		if (!safe.ok) return safe;
		const mod = await loadMemoryRootModule(hubRoot);
		let scaffold = null;
		try {
			scaffold = await import(
				pathToFileURL(
					path.resolve(hubRoot, 'pipelines/deploy/lib/memory-scaffold.js'),
				).href
			);
		} catch {
			// reported below
		}
		if (!mod || typeof scaffold?.rulesReadFiles !== 'function')
			return fail(
				'rules-unavailable',
				'could not load the rules helpers from pipelines/deploy/lib/memory-scaffold.js',
			);
		const vault = plugin === 'obsidian';
		const root = mod.resolveMemoryRoot(hubRoot, vault ? 'dev:sub' : 'dev');
		const paths = scaffold
			.rulesReadFiles({ memoryRoot: root, agentId: arg, vault })
			.map((f) => ({ ...f, exists: fsMod.existsSync(f.path) }));
		return { ok: true, store, plugin, paths };
	}

	if (store === 'task') {
		const safe = assertSafeName('project id', arg);
		if (!safe.ok) return safe;
		arg = await canonicalProjectId(hubRoot, arg, fsMod);
		const mod = await loadMemoryRootModule(hubRoot);
		if (!mod)
			return fail(
				'memory-root-unavailable',
				'could not load pipelines/deploy/lib/memory-root.js',
			);
		if (plugin === 'obsidian') {
			const { layoutMod, layout } = await resolveVaultLayoutFor(hubRoot);
			return {
				ok: true,
				store,
				plugin,
				path: layoutMod
					? layoutMod.projectPaths(hubRoot, layout, arg).tasks
					: path.join(mod.resolveTasksRoot(hubRoot, 'dev:sub'), arg, 'Tasks'),
			};
		}
		const root = mod.resolveTasksRoot(hubRoot, 'dev');
		return { ok: true, store, plugin, path: path.join(root, arg) };
	}

	if (store === 'document') {
		const safe = assertSafeName('collection', arg);
		if (!safe.ok) return safe;
		if (plugin === 'obsidian') {
			// Documents are per project: a project name resolves to that
			// project's Docs folder; a cross-project collection resolves to
			// its Workspace folder.
			const { layoutMod, layout } = await resolveVaultLayoutFor(hubRoot);
			if (!layoutMod)
				return fail(
					'layout-unavailable',
					'could not load pipelines/deploy/lib/vault-layout.js',
				);
			const project = layoutMod.projectPaths(
				hubRoot,
				layout,
				await canonicalProjectId(hubRoot, arg, fsMod),
			);
			if (fsMod.existsSync(project.dir)) {
				return { ok: true, store, plugin, path: project.docs };
			}
			const workspace = layoutMod.workspacePaths(hubRoot, layout);
			const shared = { adrs: workspace.adrs, reports: workspace.reports };
			if (Object.hasOwn(shared, arg.toLowerCase())) {
				return { ok: true, store, plugin, path: shared[arg.toLowerCase()] };
			}
			return fail(
				'unknown-collection',
				`document ${JSON.stringify(arg)} is neither a project under ${path.dirname(project.dir)} nor a Workspace collection (adrs, reports)`,
			);
		}
		if (HUB_WIDE_DOC_COLLECTIONS.includes(arg)) {
			return { ok: true, store, plugin, path: path.join(hubRoot, 'docs', arg) };
		}
		return {
			ok: true,
			store,
			plugin,
			path: path.join(
				hubRoot,
				'projects',
				await canonicalProjectId(hubRoot, arg, fsMod),
				'docs',
			),
		};
	}

	// store === 'learnings'
	if (
		typeof arg !== 'string' ||
		!LEARNINGS_STORES.includes(arg.toUpperCase())
	) {
		return fail(
			'invalid-arg',
			`learnings store must be one of ${LEARNINGS_STORES.join(', ')}; got ${JSON.stringify(arg)}`,
		);
	}
	const storeName = arg.toUpperCase();
	if (plugin === 'obsidian') {
		const { layoutMod, layout } = await resolveVaultLayoutFor(hubRoot);
		if (!layoutMod)
			return fail(
				'layout-unavailable',
				'could not load pipelines/deploy/lib/vault-layout.js',
			);
		return {
			ok: true,
			store,
			plugin,
			path: path.join(
				vaultRoot,
				layoutMod.workspaceFolderRel(layout, 'learnings'),
				`${storeName}.md`,
			),
		};
	}
	return {
		ok: true,
		store,
		plugin,
		path: path.join(hubRoot, '.learnings', `${storeName}.md`),
	};
}

async function main() {
	const args = process.argv.slice(2);
	let hubRoot = process.cwd();
	const hubFlag = args.indexOf('--hub-root');
	if (hubFlag !== -1) {
		const value = args[hubFlag + 1];
		if (!value || value.startsWith('--')) {
			process.stderr.write('--hub-root needs a path\n');
			process.exit(1);
			return;
		}
		hubRoot = path.resolve(value);
		args.splice(hubFlag, 2);
	}
	const [store, arg] = args;
	if (!store || !arg) {
		process.stderr.write(
			'Usage: node tools/resolve-path.js <memory|rules|task|document|learnings> <arg> [--hub-root <path>] [--json]\n',
		);
		process.exit(1);
		return;
	}

	const result = await resolvePath({ hubRoot, store, arg });
	process.stdout.write(`${JSON.stringify(result)}\n`);
	process.exit(result.ok ? 0 : 1);
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	main();
}
