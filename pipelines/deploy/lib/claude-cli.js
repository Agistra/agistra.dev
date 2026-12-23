/**
 * Cross-platform Claude Code CLI helpers.
 *
 * On Windows, `claude` is either a real `.exe` (native installer) or an npm
 * `.cmd` shim. Node refuses to spawn a `.cmd` without a shell (EINVAL on
 * patched versions), and a shell re-parses every argument, which would turn a
 * prompt holding quotes, `%VAR%`, `&`, `|` or `^` into commands. So the
 * launch never hands the prompt to a shell:
 *
 *   1. `claude.exe` on PATH: spawned directly.
 *   2. An npm `.cmd` shim: the executable or node script it points at is
 *      spawned directly.
 *   3. Any other `.cmd`/`.bat`: run through the shell with the prompt on stdin
 *      (`claude -p` reads its prompt from stdin) and every remaining argument
 *      limited to a plain-token charset.
 *
 * These helpers centralise that for doctor, auto-dispatch, and dispatch.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_SHELL_ARG = /^[A-Za-z0-9_.:=@/-]+$/;
const UNSAFE_SHELL_PATH = /["%^&|<>]/;

function findOnPath(env, fsMod) {
	const pathKey =
		Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
	const dirs = String(env[pathKey] ?? '')
		.split(';')
		.map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
		.filter(Boolean);
	for (const dir of dirs) {
		for (const ext of ['.exe', '.cmd', '.bat']) {
			const candidate = path.win32.join(dir, `claude${ext}`);
			if (fsMod.existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/** Pull the program an npm `.cmd` shim runs out of its text. */
function targetOfShim(shimPath, fsMod) {
	let text;
	try {
		text = fsMod.readFileSync(shimPath, 'utf8');
	} catch {
		return null;
	}
	// The shim names node.exe in its own "is there a local node" line; the
	// program it runs is the last match that is not node itself.
	const re = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js|cjs|mjs))"/gi;
	const targets = [...text.matchAll(re)]
		.map((m) => path.win32.resolve(path.win32.dirname(shimPath), m[1]))
		.filter((t) => !/[\\/]node\.exe$/i.test(t) && fsMod.existsSync(t));
	return targets.at(-1) ?? null;
}

/**
 * Decide how to launch the Claude CLI with `args` so that no argument is ever
 * parsed by a shell, except the plain-token ones in the last-resort route.
 *
 * @param {string[]} args
 * @param {object} [deps]
 * @param {string} [deps.platform]
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {Pick<typeof fs, 'existsSync'|'readFileSync'>} [deps.fsMod]
 * @returns {{command: string, args: string[], shell: boolean, stdin?: string}}
 */
export function resolveClaudeInvocation(args, deps = {}) {
	const { platform = process.platform, env = process.env, fsMod = fs } = deps;
	if (platform !== 'win32') return { command: 'claude', args, shell: false };

	const found = findOnPath(env, fsMod);
	if (!found) return { command: 'claude', args, shell: false }; // ENOENT surfaces to the caller
	if (/\.exe$/i.test(found)) return { command: found, args, shell: false };

	const target = targetOfShim(found, fsMod);
	if (target && /\.exe$/i.test(target)) {
		return { command: target, args, shell: false };
	}
	if (target) {
		return {
			command: process.execPath,
			args: [target, ...args],
			shell: false,
		};
	}

	// Last resort: an unrecognised shim needs a shell. Keep the prompt out of
	// the command line.
	if (UNSAFE_SHELL_PATH.test(found)) {
		throw new Error(`Cannot launch claude through a shell from "${found}".`);
	}
	const rest = [...args];
	let stdin;
	const flag = rest.findIndex((a) => a === '-p' || a === '--print');
	if (flag !== -1 && flag + 1 < rest.length) {
		stdin = rest.splice(flag + 1, 1)[0];
	}
	const bad = rest.find((a) => !SAFE_SHELL_ARG.test(a));
	if (bad !== undefined) {
		throw new Error(
			`Cannot pass argument "${bad}" to claude through a shell; install the native claude.exe or the npm package.`,
		);
	}
	return { command: `"${found}"`, args: rest, shell: true, stdin };
}

/** A stdio setting that keeps the caller's choices but opens a pipe for stdin. */
function withStdinPipe(stdio) {
	if (Array.isArray(stdio)) return ['pipe', ...stdio.slice(1)];
	return ['pipe', stdio ?? 'pipe', stdio ?? 'pipe'];
}

/**
 * Probe that the Claude CLI is available. Throws when not found or non-zero exit.
 *
 * @param {object} [options]
 * @param {function(string, string[], object): void} [options.execFn]
 *   Injectable probe for tests — receives (cmd, args, opts).
 */
export function probeClaudeCli({ execFn } = {}) {
	const run = execFn ?? defaultProbeClaude;
	run('claude', ['--version'], { stdio: 'pipe' });
}

function defaultProbeClaude(cmd, args, opts) {
	const inv = resolveClaudeInvocation(args);
	const result = spawnSync(inv.command, inv.args, {
		...opts,
		shell: inv.shell,
		...(inv.stdin !== undefined ? { input: inv.stdin } : {}),
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			`claude --version exited with code ${result.status ?? 'unknown'}`,
		);
	}
}

/**
 * Spawn the Claude CLI with cross-platform PATH resolution. The prompt is
 * never given to a shell (see the file header).
 *
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} [options]
 * @param {typeof spawn} [spawnFn]
 * @param {object} [deps]  Resolution inputs, for tests (see resolveClaudeInvocation).
 * @returns {import('node:child_process').ChildProcess}
 */
export function spawnClaude(args, options = {}, spawnFn = spawn, deps) {
	const inv = resolveClaudeInvocation(args, deps);
	const opts = { ...options, shell: inv.shell };
	if (inv.stdin !== undefined) opts.stdio = withStdinPipe(options.stdio);
	const child = spawnFn(inv.command, inv.args, opts);
	if (inv.stdin !== undefined && child?.stdin) {
		child.stdin.on?.('error', () => {});
		child.stdin.end(inv.stdin);
	}
	return child;
}

/**
 * Synchronous spawn for interactive dispatch flows.
 *
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions} [options]
 * @param {typeof spawnSync} [spawnFn]
 * @param {object} [deps]  Resolution inputs, for tests (see resolveClaudeInvocation).
 * @returns {import('node:child_process').SpawnSyncReturns<string | Buffer>}
 */
export function spawnClaudeSync(args, options = {}, spawnFn = spawnSync, deps) {
	const inv = resolveClaudeInvocation(args, deps);
	const opts = { ...options, shell: inv.shell };
	if (inv.stdin !== undefined) {
		opts.input = inv.stdin;
		opts.stdio = withStdinPipe(options.stdio);
	}
	return spawnFn(inv.command, inv.args, opts);
}
