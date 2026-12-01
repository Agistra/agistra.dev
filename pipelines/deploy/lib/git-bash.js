/**
 * Locate the Git Bash that Claude Code uses for its Bash tool on Windows.
 *
 * Mirrors the lookup order Claude Code documents (troubleshoot-install):
 *   1. CLAUDE_CODE_GIT_BASH_PATH, from the process env or a settings.json `env` block
 *   2. the default install folders under Program Files
 *   3. each `git` on PATH: walk up from git.exe (at most 4 parents) to the first
 *      Git for Windows root with `bin\bash.exe`. Wider than Claude Code's own
 *      one-level lookup, so a `mingw64\bin\git.exe` first on PATH still resolves.
 *
 * Windows paths are built with path.win32 so the lookup is the same wherever the
 * code runs. Everything touching the machine is injected.
 */
import path from 'node:path';
import { readSettingsForMerge } from '../wizard.js';

export const GIT_BASH_ENV_VAR = 'CLAUDE_CODE_GIT_BASH_PATH';

const win = path.win32;

function envGet(env, name) {
	const key = Object.keys(env).find(
		(k) => k.toLowerCase() === name.toLowerCase(),
	);
	return key ? env[key] : undefined;
}

function settingsEnvValue(file, fsMod) {
	const read = readSettingsForMerge(file, { fsMod });
	if (read.status !== 'ok') return undefined;
	const value = read.settings?.env?.[GIT_BASH_ENV_VAR];
	return typeof value === 'string' && value ? value : undefined;
}

const MAX_WALK_UP = 4;

/**
 * Walk up from the folder holding git.exe (at most MAX_WALK_UP parents) and return the
 * first `<ancestor>\bin\bash.exe` that exists inside a Git for Windows root, or null.
 * A root holds `git-bash.exe` or `cmd\git.exe`; that rejects WSL's System32\bash.exe.
 */
function bashAboveGit(gitDir, fsMod) {
	let ancestor = gitDir;
	for (let i = 0; i < MAX_WALK_UP; i++) {
		const parent = win.dirname(ancestor);
		if (parent === ancestor) break;
		ancestor = parent;
		const candidate = win.join(ancestor, 'bin', 'bash.exe');
		if (!fsMod.existsSync(candidate)) continue;
		const isGitRoot =
			fsMod.existsSync(win.join(ancestor, 'git-bash.exe')) ||
			fsMod.existsSync(win.join(ancestor, 'cmd', 'git.exe'));
		if (isGitRoot) return candidate;
	}
	return null;
}

/**
 * @param {object} opts
 * @param {object} opts.env      process.env stand-in
 * @param {object} opts.fsMod    fs stand-in (existsSync, readFileSync)
 * @param {string} opts.hubRoot
 * @param {string} opts.homeDir
 * @returns {{found: true, source: string, path: string} |
 *   {found: false, configuredPath: string|null}}
 */
export function findGitBash({ env, fsMod, hubRoot, homeDir }) {
	const configured = [];
	const fromEnv = envGet(env, GIT_BASH_ENV_VAR);
	if (fromEnv) configured.push({ source: 'env', path: fromEnv });
	const settingsFiles = [
		homeDir && win.join(homeDir, '.claude', 'settings.json'),
		hubRoot && win.join(hubRoot, '.claude', 'settings.json'),
		hubRoot && win.join(hubRoot, '.claude', 'settings.local.json'),
	].filter(Boolean);
	for (const file of settingsFiles) {
		const value = settingsEnvValue(file, fsMod);
		if (value) configured.push({ source: 'settings', path: value });
	}
	for (const c of configured) {
		if (fsMod.existsSync(c.path)) return { found: true, ...c };
	}

	const roots = [
		envGet(env, 'ProgramFiles') || 'C:\\Program Files',
		envGet(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)',
	];
	for (const root of roots) {
		const candidate = win.join(root, 'Git', 'bin', 'bash.exe');
		if (fsMod.existsSync(candidate))
			return { found: true, source: 'default-location', path: candidate };
	}

	const pathValue = envGet(env, 'PATH') || '';
	for (const dir of pathValue.split(';').filter(Boolean)) {
		if (!fsMod.existsSync(win.join(dir, 'git.exe'))) continue;
		const candidate = bashAboveGit(dir, fsMod);
		if (candidate)
			return { found: true, source: 'git-on-path', path: candidate };
	}

	return { found: false, configuredPath: configured[0]?.path ?? null };
}
