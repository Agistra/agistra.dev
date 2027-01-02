import fs from 'node:fs';
import path from 'node:path';
import {
	execWithTimeout,
	formatTimeout,
	installExecOptions,
	isInstallTimeout,
	removePartialInstall,
	replaceInstall,
	settleKeptInstall,
} from './npm-install.js';
import { npmCommand } from './npm-command.js';
import {
	describeDifferences,
	describeLockfileDifferences,
	findInstalledDifferences,
	findLockfileDifferences,
	lockfileBackThenSetupHint,
} from './installed-packages.js';

/**
 * Setup-time install of the hub root's own npm dependencies.
 *
 * buildPackageJson() (lib/extras.js) writes outputRoot/package.json
 * unconditionally on every hub tier (it declares @modelcontextprotocol/sdk,
 * the runtime dependency pipelines/deploy/relay/mcp/server.js and a
 * vault-backed tier's stdio MCP proxy script (the vault write guard)
 * both need), and deploy copies the package-lock.json made for exactly those
 * dependencies next to it (pipelines/deploy/templates/hub-root/, kept current
 * with tools/hub-lockfiles.js) — but nothing in the deploy pipeline ever ran
 * `npm ci`/`npm install` at the hub root to materialise node_modules/ from that
 * lockfile.
 * Confirmed on a real hub: the vault write guard crashed with MODULE_NOT_FOUND
 * ("Cannot find module '@modelcontextprotocol/sdk/server/stdio.js'") until
 * node_modules/ was installed by hand — its MCP server connected immediately
 * afterward.
 *
 * This module is generic: it reads whichever dependencies the hub's own
 * package.json actually declares (never hardcodes a package name), so it
 * keeps working unchanged if that dependency set ever grows or shrinks.
 *
 * Idempotency mirrors the presence-check-before-acting precedent
 * lib/nightly-dreaming.js's isNightlyDreamingTaskRegistered() established for
 * setup.js's other early steps: real on-disk presence of every declared
 * dependency is checked before running an install, so a re-run of
 * `npm run setup` on a hub whose node_modules/ is already current never
 * blindly reinstalls.
 *
 * An update replaces both files, so `npm ci` installs what the release asks
 * for. A hub that kept a lockfile made for another package.json is repaired
 * with `npm install` instead, because `npm ci` refuses that pair.
 */

/**
 * Real on-disk presence check: does node_modules/<dep> exist for every
 * dependency declared in the hub root's package.json `dependencies` block?
 * A scoped package name (e.g. "@modelcontextprotocol/sdk") is checked at its
 * real nested directory (node_modules/@modelcontextprotocol/sdk), not a
 * single flattened path segment.
 *
 * Never throws: an absent or unparseable package.json is treated as
 * "nothing declared, nothing missing" (current: true) — there is nothing
 * this step could usefully install in that case, and it must not block the
 * rest of setup/doctor.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot  Absolute path to the hub root.
 * @param {object} [opts.fsMod]  Injectable fs module (real fs or an in-memory mock).
 * @returns {{ declared: string[], missing: string[], current: boolean,
 *   differences: ReturnType<typeof findInstalledDifferences>,
 *   lockDifferences: ReturnType<typeof findLockfileDifferences> }}
 *   `differences` compares node_modules/ with package-lock.json,
 *   `lockDifferences` package-lock.json with package.json. Each is null when
 *   package-lock.json could not be compared.
 */
export function checkHubRootDepsCurrent({ hubRoot, fsMod = fs }) {
	const pkgPath = path.join(hubRoot, 'package.json');
	const none = {
		declared: [],
		missing: [],
		differences: [],
		lockDifferences: [],
		current: true,
	};
	if (!fsMod.existsSync(pkgPath)) {
		return none;
	}
	let pkg;
	try {
		pkg = JSON.parse(fsMod.readFileSync(pkgPath, 'utf-8'));
	} catch {
		return none;
	}
	const declared = Object.keys(pkg.dependencies ?? {}).sort();
	const missing = declared.filter(
		(dep) =>
			!fsMod.existsSync(path.join(hubRoot, 'node_modules', ...dep.split('/'))),
	);
	const differences = declared.length
		? findInstalledDifferences({ root: hubRoot, fsMod })
		: [];
	const lockDifferences = declared.length
		? findLockfileDifferences({ root: hubRoot, fsMod })
		: [];
	const current =
		missing.length === 0 && !differences?.length && !lockDifferences?.length;
	return { declared, missing, differences, lockDifferences, current };
}

/**
 * Remembers package-lock.json as it is now. `npm install` rewrites it, so a
 * failed one must not leave the hub with a lockfile its packages do not match.
 *
 * @returns {() => string}  Puts the remembered state back. Never throws: what it
 *   returns goes after the failure message, and is empty when all went well.
 */
function rememberLockfile(hubRoot, fsMod) {
	const lockPath = path.join(hubRoot, 'package-lock.json');
	const before = fsMod.existsSync(lockPath)
		? fsMod.readFileSync(lockPath, 'utf-8')
		: null;
	return () => {
		try {
			if (before === null) {
				fsMod.rmSync?.(lockPath, { force: true });
			} else if (
				!fsMod.existsSync(lockPath) ||
				fsMod.readFileSync(lockPath, 'utf-8') !== before
			) {
				fsMod.writeFileSync(lockPath, before, 'utf-8');
			}
			return '';
		} catch (err) {
			return `. package-lock.json could not be put back (${err.code ?? err.message})`;
		}
	};
}

/**
 * Real npm install at the hub root — `npm ci` when a package-lock.json is
 * present (reproducible install matching the shipped lockfile), falling
 * back to `npm install` when it is absent (e.g. a hand-rolled hub without a
 * committed lockfile) or was made for another package.json, which `npm ci`
 * refuses. An install that fails leaves the packages and the lockfile the hub
 * had.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot  Absolute path to the hub root (also the npm cwd).
 * @param {object} [opts.fsMod]  Injectable fs module.
 * @param {function} [opts.execFn]  Injectable execFileSync(cmd, args, options) —
 *   defaults to the real child_process.execFileSync so this actually spawns
 *   npm in production. Overridable so unit tests can verify wiring without
 *   spawning a real npm process.
 * @returns {{ ran: true, command: 'ci'|'install' } | { ran: false, command: 'ci'|'install', error: string }}
 */
export function installHubRootDeps({
	hubRoot,
	fsMod = fs,
	execFn = execWithTimeout,
}) {
	const { missing, lockDifferences } = checkHubRootDepsCurrent({
		hubRoot,
		fsMod,
	});
	const useCi =
		fsMod.existsSync(path.join(hubRoot, 'package-lock.json')) &&
		!lockDifferences?.length;
	const command = useCi ? 'ci' : 'install';
	const options = installExecOptions({ cwd: hubRoot });
	// `npm ci` never writes the lockfile.
	const putLockfileBack = useCi ? () => '' : rememberLockfile(hubRoot, fsMod);
	if (fsMod.existsSync(path.join(hubRoot, 'node_modules'))) {
		const outcome = replaceInstall({
			root: hubRoot,
			install: () => execFn('npm', [command], options),
			isGood: () => checkHubRootDepsCurrent({ hubRoot, fsMod }).current,
			fsMod,
			log: (line) => process.stdout.write(`  ${line}\n`),
		});
		if (outcome.done) return { ran: true, command };
		return {
			ran: false,
			command,
			repairFailed: true,
			error: outcome.reason + putLockfileBack(),
		};
	}
	try {
		// shell: true on Windows — same precedent this pipeline's other
		// setup-time `npm ci` install helpers already established: npm resolves
		// to npm.cmd on Windows, and execFileSync without a shell cannot
		// resolve/execute a .cmd shim directly.
		// Bounded and detached from setup's stdin: see npm-install.js.
		execFn('npm', [command], options);
		return { ran: true, command };
	} catch (err) {
		const lockfileNote = putLockfileBack();
		if (isInstallTimeout(err)) {
			// Remove what the stopped install may have half-written, so the
			// presence check cannot treat a partial dependency as installed.
			for (const dep of missing) {
				removePartialInstall(
					path.join(hubRoot, 'node_modules', ...dep.split('/')),
					fsMod,
				);
			}
			return {
				ran: false,
				command,
				timedOut: true,
				timeoutMs: options.timeout,
				lockfileNote,
				error: err.message + lockfileNote,
			};
		}
		return { ran: false, command, error: err.message + lockfileNote };
	}
}

/**
 * Idempotent, presence-checked entry point — the step setup.js runs early on
 * every `npm run setup` invocation. Skips the real install entirely when
 * checkHubRootDepsCurrent() already reports every declared dependency
 * present on disk, so a re-run of `npm run setup` against an
 * already-installed hub never blindly reinstalls.
 *
 * Never throws on install failure — a failed npm install here must not abort
 * the rest of the setup wizard (the same non-fatal posture setup.js already
 * uses for e.g. the statusline install and nightly-dreaming Scheduled Task
 * registration steps). Callers that need to know whether the install
 * actually succeeded should check the returned `ran`/`error` fields.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot  Absolute path to the hub root.
 * @param {object} [opts.fsMod]  Injectable fs module.
 * @param {function} [opts.execFn]  Injectable execFileSync, forwarded to installFn.
 * @param {function(string): void} [opts.log]  Injectable logger.
 * @param {function} [opts.installFn]  Injectable installHubRootDeps() — defaults to
 *   the real implementation. Overridable so unit tests can verify this step's
 *   own wiring (presence-check, skip-vs-run decision) without spawning a real
 *   npm install.
 * @returns {{ skipped: true, declared: string[] } |
 *   { skipped: false, ran: boolean, command: 'ci'|'install', error?: string }}
 */
export function ensureHubRootDepsInstalled({
	hubRoot,
	fsMod = fs,
	execFn = execWithTimeout,
	log = (s) => process.stdout.write(s),
	installFn = installHubRootDeps,
}) {
	settleKeptInstall({
		root: hubRoot,
		isCurrent: () => checkHubRootDepsCurrent({ hubRoot, fsMod }).current,
		fsMod,
		log: (line) => log(`  ${line}\n`),
	});
	const { declared, missing, differences, lockDifferences, current } =
		checkHubRootDepsCurrent({ hubRoot, fsMod });
	if (declared.length === 0) {
		// No package.json, or no dependencies declared — nothing to install.
		return { skipped: true, declared };
	}
	if (current) {
		log(
			`  Hub-root dependencies already installed (${declared.length} present in node_modules/).\n`,
		);
		return { skipped: true, declared };
	}
	let why = `missing: ${missing.join(', ')}`;
	if (lockDifferences?.length) {
		why = `package-lock.json was made for another package.json: ${describeLockfileDifferences(lockDifferences)}`;
	} else if (missing.length === 0) {
		why = `differs from package-lock.json: ${describeDifferences(differences)}`;
	}
	// `npm ci` refuses an unreadable lockfile every time, so setup again is not enough.
	const lockfileDamaged =
		lockDifferences === null &&
		fsMod.existsSync(path.join(hubRoot, 'package-lock.json'));
	log(`  Installing hub-root dependencies (${why})...\n`);
	const result = installFn({ hubRoot, fsMod, execFn });
	if (result.ran) {
		log(
			`  Hub-root dependencies installed via ${npmCommand()} ${result.command}.\n`,
		);
	} else if (result.repairFailed) {
		log(
			`  WARNING: hub-root dependencies were not updated: ${result.error}. Then ${lockfileDamaged ? lockfileBackThenSetupHint() : `run "${npmCommand()} run setup" again.`}\n`,
		);
	} else if (result.timedOut) {
		log(
			`  WARNING: hub-root dependency install (${npmCommand()} ${result.command}) timed out after ${formatTimeout(result.timeoutMs)} and was stopped${result.lockfileNote ?? ''}. ${lockfileDamaged ? `First ${lockfileBackThenSetupHint()}` : `Retry: ${npmCommand()} run setup`}\n`,
		);
	} else {
		log(`  WARNING: hub-root dependency install failed: ${result.error}\n`);
		log(
			lockfileDamaged
				? `  First ${lockfileBackThenSetupHint()}\n`
				: `  Re-run ${npmCommand()} run setup to retry.\n`,
		);
	}
	return { skipped: false, ...result };
}
