import fs from 'node:fs';
import path from 'node:path';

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
export const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.py']);
export const MAX_FILE_LINES = 300;
export const MAX_DIR_FILES = 20;

export function r(n) {
	return Math.round(n * 100) / 100;
}

export function walkDir(dir, fn) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (IGNORE.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			// Every Python virtual environment has a pyvenv.cfg at its root.
			if (fs.existsSync(path.join(full, 'pyvenv.cfg'))) continue;
			walkDir(full, fn);
		} else fn(full);
	}
}

/**
 * Line count of a file; 0 when it cannot be read. `onError(err)` is called
 * with the read error, so a caller can count the files it could not read.
 */
export function countLines(filePath, onError) {
	try {
		return fs.readFileSync(filePath, 'utf-8').split('\n').length;
	} catch (err) {
		onError?.(err);
		return 0;
	}
}

export function collectSourceFiles(root) {
	const files = [];
	walkDir(root, (f) => {
		if (SOURCE_EXTS.has(path.extname(f))) files.push(f);
	});
	return files;
}
