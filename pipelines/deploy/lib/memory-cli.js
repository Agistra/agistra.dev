/**
 * memory-cli.js — WAL memory-file scaffolding.
 *
 * The `dreaming` skill's Consolidation Rules previously described, in
 * prose, a scaffolding step every agent had to hand-execute on first touch
 * of a fresh hub: "if the live repo memory file does not exist, create it
 * with HOT / WARM / COLD headings" and "if the archive directory does not
 * exist, create memory/archive/". That step is identical every time — a
 * template write plus a directory-existence check, no judgment involved —
 * so it is implemented here as a standalone command rather than folded
 * into `task-cli.js` (kept a separate file/entry point deliberately, to
 * avoid colliding with concurrent work inside task-cli.js's own `runCli`).
 *
 * `ensure <agent>`:
 *   - Creates `memory/<agent>.md` with the `# <Agent> — Live Memory` +
 *     `## HOT` / `## WARM` / `## COLD` skeleton if it does not exist yet.
 *   - Never overwrites or truncates a file that already exists. Its one edit:
 *     the `_(nothing yet)_` line of an older starter note is removed from a
 *     section that has an entry by now.
 *   - Creates `memory/archive/` if it does not exist.
 *   - Idempotent: running it twice produces no diff on the second run.
 *
 * On a vault-backed tier (dev:sub/ops) there is no single note: `ensure <agent>`
 * creates the agent's empty keyed tree instead, the `hot/`, `warm/` and `cold/`
 * folders and the generated indexes (lib/memory-tier-index.js ensureKeyedTree),
 * and never `<agent>.md`. It is create-if-absent and idempotent there too. An agent
 * that still has its single note gets no tree and only the one edit above:
 * `memory migrate` converts it.
 *
 * This intentionally does NOT perform any HOT/WARM/COLD compaction, decay,
 * or archival — that remains `dreaming`'s judgment-driven territory. This
 * command only covers the existence/skeleton step described above.
 *
 * Memory root resolution is hubType-aware via lib/memory-root.js's
 * resolveMemoryRootForHub() — the single source of truth shared with
 * doctor.js and lib/session-cli.js. Vault-backed tiers (dev:sub/ops)
 * resolve to `vault/Memory`; free/customer-archive tiers (dev/dev:graph, or
 * unset hubType) resolve to the pre-existing `memory` default.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	dropStarterPlaceholder,
	isMigratedAgent,
	memoryShape,
} from './memory-scaffold.js';
import {
	isVaultBackedHubType,
	resolveMemoryRootForHub,
} from './memory-root.js';
import { effectiveHubType, HubConfigError } from './hub-type.js';
import { readJsonSafe } from '../wizard.js';
import { installCrashReporter, reportMemoryResult } from './error-sources.js';

/**
 * True when `err` says the module at `moduleUrl` itself is not there. A module
 * that is present but imports something that is missing raises the same
 * ERR_MODULE_NOT_FOUND code, so the missing file is compared, not the code
 * alone.
 *
 * @param {unknown} err
 * @param {string} moduleUrl  file: URL of the module that was imported
 * @returns {boolean}
 */
export function isModuleItselfMissing(err, moduleUrl) {
	if (err?.code !== 'ERR_MODULE_NOT_FOUND') return false;
	const wanted = path.resolve(fileURLToPath(moduleUrl));
	let missing = null;
	if (typeof err.url === 'string' && err.url.startsWith('file:')) {
		missing = fileURLToPath(err.url);
	} else {
		const quoted = /Cannot find module '([^']+)'/.exec(err.message ?? '');
		if (quoted) missing = quoted[1];
	}
	if (missing === null) return false;
	const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	return norm(path.resolve(missing)) === norm(wanted);
}

/**
 * Import an optional module. Only "this exact module is absent" counts as
 * absent; any other failure (a syntax error, a broken import inside it) is
 * returned as `error` so it can be reported as it is.
 *
 * @param {string} moduleUrl  file: URL of the module
 * @param {(url: string) => Promise<object>} [importFn]
 * @returns {Promise<{ module: object } | { missing: true } | { error: Error }>}
 */
export async function loadOptionalModule(
	moduleUrl,
	importFn = (url) => import(url),
) {
	try {
		return { module: await importFn(moduleUrl) };
	} catch (err) {
		if (isModuleItselfMissing(err, moduleUrl)) return { missing: true };
		return { error: err instanceof Error ? err : new Error(String(err)) };
	}
}

// The keyed memory modules ship to vault-backed tiers only, so they are loaded
// when present and never imported statically. A load failure is kept, not
// thrown, so free-tier hubs are unaffected; vault-backed tiers report it.
const keyedLoad = await loadOptionalModule(
	new URL('./memory-tier-index.js', import.meta.url).href,
);

/** Capitalises the first letter of an agent id for the memory file title (architect -> Architect). */
function displayName(agentId) {
	if (!agentId) return agentId;
	return agentId.charAt(0).toUpperCase() + agentId.slice(1);
}

function memorySkeleton(agentId) {
	return `# ${displayName(agentId)} — Live Memory\n\n## HOT\n\n## WARM\n\n## COLD\n`;
}

/**
 * Tidy an existing single note. Read and written as latin1, which keeps every
 * byte: the line to remove is plain ASCII. A note beside keyed entries is
 * never written. A note that cannot be read or written stays as it is: the
 * tidy is no reason for `ensure` to fail.
 *
 * @returns {{ placeholderRemoved: boolean, warning?: string }}
 */
function tidyStarterNote({ memoryRoot, agentId, fsMod }) {
	if (memoryShape({ memoryRoot, agentId, fsMod }) !== 'single-note')
		return { placeholderRemoved: false };
	const file = path.join(memoryRoot, `${agentId}.md`);
	try {
		const before = fsMod.readFileSync(file, 'latin1');
		const after = dropStarterPlaceholder(before);
		if (after === before) return { placeholderRemoved: false };
		fsMod.writeFileSync(file, after, 'latin1');
		return { placeholderRemoved: true };
	} catch (err) {
		return {
			placeholderRemoved: false,
			warning: `could not remove the "nothing yet" line from ${file}: ${err.message}`,
		};
	}
}

/**
 * Ensures `<memory-root>/<agent>.md` exists with the HOT/WARM/COLD skeleton
 * and that `<memory-root>/archive/` exists, without touching either if
 * already present. `repoRoot` defaults to cwd; `fsMod` is injectable for
 * tests. The memory root itself is hubType-aware — resolved via
 * `resolveMemoryRootForHub()` (vault-backed tiers get `vault/Memory`,
 * everything else keeps the pre-existing `memory` default).
 */
export function ensureMemoryFile(
	agentId,
	{ repoRoot = process.cwd(), fsMod = fs, keyedModules = keyedLoad } = {},
) {
	if (!agentId) {
		return {
			ok: false,
			error: 'agent id is required. Usage: memory ensure <agent>',
		};
	}

	let memoryDir;
	try {
		memoryDir = resolveMemoryRootForHub(repoRoot, { fsMod });
	} catch (err) {
		if (err instanceof HubConfigError) {
			return { ok: false, code: 'invalid-config', error: err.message };
		}
		throw err;
	}
	const archiveDir = path.join(memoryDir, 'archive');
	const memoryFile = path.join(memoryDir, `${agentId}.md`);

	let memoryFileCreated = false;
	let archiveDirCreated = false;

	if (!fsMod.existsSync(memoryDir)) {
		fsMod.mkdirSync(memoryDir, { recursive: true });
	}

	const hubType = effectiveHubType(
		repoRoot,
		readJsonSafe(path.join(repoRoot, 'workspace.config.json'), fsMod),
		fsMod,
	);
	if (isVaultBackedHubType(hubType)) {
		if (keyedModules.error) {
			return {
				ok: false,
				code: 'unexpected-error',
				error: `the keyed memory modules (lib/memory-tier-index.js or a file it imports) failed to load: ${keyedModules.error.message}. Fix: restore the damaged file from the files of the hub release you installed (the same version).`,
			};
		}
		if (!keyedModules.module?.ensureKeyedTree) {
			return {
				ok: false,
				error:
					'the keyed memory modules (lib/memory-tier-index.js) are missing from this hub',
			};
		}
		const tree = keyedModules.module.ensureKeyedTree({
			paths: { ok: true, hubRoot: repoRoot, hubType, memoryRoot: memoryDir },
			agent: agentId,
			fsMod,
		});
		if (!tree.ok) return { ok: false, code: tree.code, error: tree.error };
		if (!fsMod.existsSync(archiveDir)) {
			fsMod.mkdirSync(archiveDir, { recursive: true });
			archiveDirCreated = true;
		}
		return {
			ok: true,
			agent: agentId,
			memoryFile: null,
			archiveDir,
			memoryFileCreated: false,
			archiveDirCreated,
			...tidyStarterNote({ memoryRoot: memoryDir, agentId, fsMod }),
			keyedTree: tree.created.length > 0,
			created: tree.created,
		};
	}

	// A migrated agent (keyed entries, no single note) keeps it that way.
	if (
		!fsMod.existsSync(memoryFile) &&
		!isMigratedAgent({ memoryRoot: memoryDir, agentId, fsMod })
	) {
		fsMod.writeFileSync(memoryFile, memorySkeleton(agentId), 'utf-8');
		memoryFileCreated = true;
	}

	if (!fsMod.existsSync(archiveDir)) {
		fsMod.mkdirSync(archiveDir, { recursive: true });
		archiveDirCreated = true;
	}

	return {
		ok: true,
		agent: agentId,
		memoryFile,
		archiveDir,
		memoryFileCreated,
		archiveDirCreated,
		...tidyStarterNote({ memoryRoot: memoryDir, agentId, fsMod }),
	};
}

export function runCli(argv, { repoRoot = process.cwd(), fsMod = fs } = {}) {
	const [cmd, ...rest] = argv;

	switch (cmd) {
		case 'ensure':
			return ensureMemoryFile(rest[0], { repoRoot, fsMod });
		default:
			return {
				ok: false,
				error: `unknown command: ${cmd ?? '(none)'}. Usage: memory <ensure> <agent>`,
			};
	}
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	installCrashReporter({ source: 'npm-run' });
	let output;
	try {
		const argv = process.argv.slice(2);
		output = runCli(argv);
	} catch (err) {
		output = { ok: false, error: err.message };
	}
	process.stdout.write(JSON.stringify(output, null, 2) + '\n');
	await reportMemoryResult(output, { hubRoot: process.cwd() });
	process.exit(output.ok ? 0 : 1);
}
