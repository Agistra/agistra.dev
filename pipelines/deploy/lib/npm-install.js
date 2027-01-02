import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Bounded, stdin-detached child-process execution for setup-time installs.
 *
 * Before this module, setup's `npm ci` calls used `execFileSync` with
 * `stdio: 'inherit'` and no timeout: one stalled install hung the whole
 * `npm run setup` forever, and the install inherited setup's stdin (a pipe
 * when setup is driven by a script).
 */

/** Generous default for one setup-time install: 10 minutes. */
export const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Upper bound for quick presence/version probes (`gh --version`, `schtasks /query`, ...). */
export const PROBE_TIMEOUT_MS = 30 * 1000;

/** Env var that overrides the install timeout (milliseconds). */
export const INSTALL_TIMEOUT_ENV = 'SETUP_INSTALL_TIMEOUT_MS';

/** Exit status the supervisor uses to say "I killed the install on timeout". */
export const SUPERVISOR_TIMEOUT_EXIT = 124;

// Extra time the parent gives the supervisor to kill the tree and exit before
// it gives up on it and kills the supervisor itself.
const SUPERVISOR_GRACE_MS = 20 * 1000;

const SUPERVISOR_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	'npm-install-supervisor.js',
);

/**
 * Resolve the install timeout: SETUP_INSTALL_TIMEOUT_MS when it is a positive
 * integer, otherwise the 10-minute default.
 *
 * @param {object} [env]
 * @returns {number}
 */
export function resolveInstallTimeoutMs(env = process.env) {
	const raw = env?.[INSTALL_TIMEOUT_ENV];
	if (raw === undefined || raw === '') return DEFAULT_INSTALL_TIMEOUT_MS;
	const parsed = Number(raw);
	return Number.isInteger(parsed) && parsed > 0
		? parsed
		: DEFAULT_INSTALL_TIMEOUT_MS;
}

/**
 * Options every setup-time install passes to its execFn: no stdin (an install
 * never prompts), output still visible, and a hard timeout.
 *
 * @param {object} opts
 * @param {string} opts.cwd
 * @param {object} [opts.env]
 */
export function installExecOptions({ cwd, env = process.env }) {
	return {
		cwd,
		stdio: ['ignore', 'inherit', 'inherit'],
		shell: process.platform === 'win32',
		timeout: resolveInstallTimeoutMs(env),
	};
}

const SAFE_ARG_WIN32 = /^[A-Za-z0-9_.:\\/=@+,-]+$/;
// A backslash is an escape character to /bin/sh, so it is not bare-safe there.
const SAFE_ARG_POSIX = /^[A-Za-z0-9_.:/=@+,-]+$/;

/**
 * Quote one argument for the shell that `shell: true` selects: cmd.exe on
 * Windows, /bin/sh elsewhere. Arguments made only of safe characters are left
 * bare.
 *
 * @param {string} arg
 * @param {string} [platform]
 * @returns {string}
 */
export function quoteShellArg(arg, platform = process.platform) {
	const value = String(arg);
	const safe = platform === 'win32' ? SAFE_ARG_WIN32 : SAFE_ARG_POSIX;
	if (safe.test(value)) return value;
	if (platform === 'win32') return `"${value.replace(/"/g, '""')}"`;
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Join a command and its arguments into one pre-quoted string for
 * `spawn(command, { shell: true })`. Passing an `args` array together with
 * `shell: true` makes Node print the DEP0190 deprecation warning (the shell
 * would only concatenate the arguments unescaped); a single string keeps the
 * shell's `.cmd` shim resolution on Windows and avoids the warning.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} [platform]
 * @returns {string}
 */
export function buildShellCommand(cmd, args, platform = process.platform) {
	return [cmd, ...args].map((part) => quoteShellArg(part, platform)).join(' ');
}

/** True when `err` came from an install that exceeded its timeout. */
export function isInstallTimeout(err) {
	return Boolean(err) && (err.code === 'ETIMEDOUT' || err.timedOut === true);
}

/** Seconds, for the one-line warning. */
export function formatTimeout(ms) {
	return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/**
 * Drop-in `execFileSync(cmd, args, options)` replacement for setup-time
 * installs. Runs the command under a small supervisor process that, when
 * `options.timeout` elapses, kills the command's whole process tree
 * (`taskkill /T /F` on Windows, where npm runs through a shell and a plain
 * `child.kill()` would orphan the real npm node process; a process-group
 * SIGKILL elsewhere) and exits with SUPERVISOR_TIMEOUT_EXIT. This function then
 * throws an error with `code: 'ETIMEDOUT'` and `timedOut: true`.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [options]  cwd, stdio, shell, timeout (ms), env
 * @param {function} [execFn]  Injectable execFileSync for the supervisor spawn.
 */
export function execWithTimeout(
	cmd,
	args,
	options = {},
	execFn = execFileSync,
) {
	const timeoutMs = options.timeout ?? DEFAULT_INSTALL_TIMEOUT_MS;
	const payload = JSON.stringify({
		cmd,
		args,
		timeoutMs,
		shell: Boolean(options.shell),
	});
	try {
		return execFn(process.execPath, [SUPERVISOR_PATH, payload], {
			cwd: options.cwd,
			env: options.env,
			stdio: options.stdio ?? ['ignore', 'inherit', 'inherit'],
			// Backstop only: the supervisor enforces `timeoutMs` itself.
			timeout: timeoutMs + SUPERVISOR_GRACE_MS,
		});
	} catch (err) {
		if (err?.status === SUPERVISOR_TIMEOUT_EXIT || err?.code === 'ETIMEDOUT') {
			const timeoutErr = new Error(
				`${cmd} ${args.join(' ')} timed out after ${formatTimeout(timeoutMs)}`,
				{ cause: err },
			);
			timeoutErr.code = 'ETIMEDOUT';
			timeoutErr.timedOut = true;
			throw timeoutErr;
		}
		throw err;
	}
}

/**
 * Remove a directory a timed-out install may have half-written, so a later
 * presence check cannot mistake it for an installed runtime. Never throws;
 * returns whether the directory is gone.
 *
 * @param {string} dir
 * @param {object} [fsMod]
 * @returns {boolean}
 */
export function removePartialInstall(dir, fsMod = fs) {
	try {
		fsMod.rmSync?.(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	} catch {
		// Fall through to the existence check below.
	}
	try {
		return !fsMod.existsSync(dir);
	} catch {
		return false;
	}
}

/**
 * Repairing an install without losing the one that works. `npm ci` deletes
 * before it installs, so the old node_modules is renamed aside first and comes
 * back when the new install fails.
 */

/** The old install while its replacement is installed. */
export const KEPT_DIR = 'node_modules.kept';
/** An old install that was replaced: only ever deleted, never put back. */
export const REMOVE_DIR = 'node_modules.remove';

const attempt = (fn) => {
	try {
		fn();
		return null;
	} catch (err) {
		return err;
	}
};

/** True once npm has finished: it writes this record after install scripts. */
export function npmFinished(root, fsMod = fs) {
	return Boolean(
		fsMod.existsSync?.(path.join(root, 'node_modules', '.package-lock.json')),
	);
}

/** Marks the kept folder as replaced, then deletes it. True when it is gone. */
function discardKept(root, fsMod) {
	const kept = path.join(root, KEPT_DIR);
	const remove = path.join(root, REMOVE_DIR);
	if (fsMod.existsSync(kept)) {
		// An earlier old copy may still be held: this one goes inside it.
		const target = fsMod.existsSync(remove)
			? path.join(remove, `older-${Date.now()}`)
			: remove;
		if (attempt(() => fsMod.renameSync(kept, target))) return false;
	}
	return removePartialInstall(remove, fsMod);
}

/**
 * Run at the start of a setup step, before node_modules is looked at. Deletes
 * what an earlier repair replaced, and settles a kept folder that a killed run
 * left: put back when node_modules is not a finished, matching install,
 * discarded when it is.
 *
 * @param {object} opts
 * @param {string} opts.root  Folder holding node_modules.
 * @param {() => boolean} opts.isCurrent  node_modules matches the lock file.
 * @param {object} [opts.fsMod]
 * @param {(line: string) => void} [opts.log]
 */
export function settleKeptInstall({ root, isCurrent, fsMod = fs, log }) {
	const nodeModules = path.join(root, 'node_modules');
	const kept = path.join(root, KEPT_DIR);
	if (fsMod.existsSync?.(kept)) {
		if (npmFinished(root, fsMod) && isCurrent()) {
			discardKept(root, fsMod);
		} else if (
			removePartialInstall(nodeModules, fsMod) &&
			!attempt(() => fsMod.renameSync(kept, nodeModules))
		) {
			log(
				`Put back the install an interrupted run had set aside: ${nodeModules}`,
			);
		} else {
			log(
				`WARNING: could not put ${kept} back. Close programs using ${root}, then run setup again.`,
			);
		}
	}
	if (fsMod.existsSync?.(path.join(root, REMOVE_DIR))) {
		removePartialInstall(path.join(root, REMOVE_DIR), fsMod);
	}
}

/**
 * Replace an existing node_modules. Never throws.
 *
 * @param {object} opts
 * @param {string} opts.root
 * @param {() => void} opts.install  Runs npm; node_modules is absent then.
 * @param {() => boolean} opts.isGood  The new install matches the lock file.
 * @param {object} [opts.fsMod]
 * @param {(line: string) => void} [opts.log]
 * @returns {{ done: true } | { done: false, reason: string, timedOut: boolean }}
 *   When not done, the old install is in node_modules (or, if even the rename
 *   back failed, still in the kept folder for the next setup).
 */
export function replaceInstall({ root, install, isGood, fsMod = fs, log }) {
	const nodeModules = path.join(root, 'node_modules');
	const kept = path.join(root, KEPT_DIR);
	const refused = attempt(() => fsMod.renameSync(nodeModules, kept));
	if (refused) {
		return {
			done: false,
			timedOut: false,
			reason: ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(refused.code)
				? `a program is using files in ${nodeModules} (${refused.code}). Close other agent sessions and any running search index`
				: `${nodeModules} could not be set aside (${refused.code ?? refused.message})`,
		};
	}
	let good = false;
	const failed = attempt(() => {
		install();
		good = isGood();
	});
	if (good) {
		if (!discardKept(root, fsMod)) {
			log(
				'An old copy of the packages is still in use; the next setup removes it.',
			);
		}
		return { done: true };
	}
	const timedOut = isInstallTimeout(failed);
	const back =
		removePartialInstall(nodeModules, fsMod) &&
		!attempt(() => fsMod.renameSync(kept, nodeModules));
	const why = timedOut
		? 'the install timed out'
		: failed
			? 'the install failed (npm says why above)'
			: 'the new install still differs from the lock file';
	return {
		done: false,
		timedOut,
		reason: `${why}. ${back ? 'The install you had is back in place' : `The install you had is in ${kept}; the next setup puts it back`}`,
	};
}
