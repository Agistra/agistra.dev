import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const IGNORE = new Set([
	'node_modules',
	'.git',
	'dist',
	'out',
	'build',
	'coverage',
	'.vscode-test',
	'.venv',
	'venv',
	'__pycache__',
	'.tox',
	'.mypy_cache',
	'.pytest_cache',
]);
export const SOURCE_EXTS = new Set([
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
	'.py',
]);

/** `skipDir(full)` leaves a folder out, with everything below it. */
export function walkDir(dir, fn, skipDir = () => false) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (IGNORE.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			// Every Python virtual environment has a pyvenv.cfg at its root.
			if (fs.existsSync(path.join(full, 'pyvenv.cfg'))) continue;
			if (!skipDir(full)) walkDir(full, fn, skipDir);
		} else fn(full);
	}
}

// ── What the scan leaves out ────────────────────────────────────────────────
//
// Paths here are relative to the project root, with forward slashes.

/** Bundled libraries: somebody else's code, kept in the project. */
const VENDOR_RE = /(^|\/)(vendor|third-party|wwwroot\/lib)(\/|$)/i;
const TEST_DIR_RE = /(^|\/)(tests?|__tests__|__mocks__|specs?|[^/]+\.Tests?)\//;
const TEST_FILE_RE =
	/(\.(test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]*\.py|_test\.py)$/;

export const isTestFile = (rel) => TEST_FILE_RE.test(rel);
export const isTestPath = (rel) => isTestFile(rel) || TEST_DIR_RE.test(rel);
export const isMinified = (rel) => /\.min\.[cm]?js$/i.test(rel);

function git(root, args) {
	// fsmonitor runs a command the project's own settings name: keep it off.
	return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
		cwd: root,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'ignore'],
		maxBuffer: 64 * 1024 * 1024,
		timeout: 30000,
		windowsHide: true,
	});
}

/**
 * The files and folders Git ignores under `root`; empty without Git. A root
 * that is itself ignored (a folder kept out of an outer repository) is read
 * as a project without Git, or nothing in it would be scanned.
 */
function gitIgnored(root) {
	try {
		git(root, ['check-ignore', '-q', '.']);
		return new Set();
	} catch (err) {
		if (err.status !== 1) return new Set();
	}
	try {
		const out = git(root, [
			'ls-files',
			'-z',
			'--others',
			'--ignored',
			'--exclude-standard',
			'--directory',
		]);
		return new Set(out.split('\0').filter(Boolean));
	} catch {
		return new Set();
	}
}

/**
 * The project's own files (not a bundled library, not ignored by Git), tests
 * included, and `skipped(rel)` for a path that came from somewhere else.
 */
export function projectFiles(root) {
	const ignored = gitIgnored(root);
	const toRel = (full) => path.relative(root, full).split(path.sep).join('/');
	const leftOut = (rel) => VENDOR_RE.test(rel) || ignored.has(rel);
	const files = [];
	walkDir(
		root,
		(full) => {
			const rel = toRel(full);
			if (!leftOut(rel)) files.push(rel);
		},
		(full) => leftOut(`${toRel(full)}/`),
	);
	const skipped = (rel) =>
		VENDOR_RE.test(rel) ||
		isTestPath(rel) ||
		isMinified(rel) ||
		ignored.has(rel) ||
		[...ignored].some((i) => i.endsWith('/') && rel.startsWith(i));
	return { files, skipped };
}

/** The source files the checks judge: no tests and nothing minified. */
export const codeFiles = ({ files }) =>
	files.filter(
		(rel) =>
			SOURCE_EXTS.has(path.extname(rel)) &&
			!isTestPath(rel) &&
			!isMinified(rel),
	);
