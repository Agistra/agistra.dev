#!/usr/bin/env node
/**
 * test-files.js — the single source of the unit-test file set.
 *
 * `npm test` and `npm run test:coverage` both run `tools/run-tests.js`, which
 * reads TEST_GLOBS from here. `npm run check:test-files` fails when a
 * `*.test.*` file under the repository is in neither TEST_GLOBS nor
 * EXCLUDED_GLOBS. To add a test location, edit this file only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Run by `npm test` and `npm run test:coverage`.
export const TEST_GLOBS = [
	'pipelines/deploy/test/**/*.test.js',
	'pipelines/release/test/**/*.test.js',
	'packages/vault/test/**/*.test.cjs',
	'pipelines/testing/test/*.test.js',
	'test/tools/*.test.js',
];

// Test files that are deliberately not in the unit run, with the script that runs them.
export const EXCLUDED_GLOBS = [
	'pipelines/testing/test/e2e/*.test.js', // npm run test:matrix:e2e
];

const IGNORED_DIRS = ['node_modules', '.git'];

export function expand(globs, root = ROOT) {
	const files = new Set();
	for (const pattern of globs) {
		for (const match of fs.globSync(pattern, {
			cwd: root,
			exclude: (name) => IGNORED_DIRS.includes(name),
		})) {
			files.add(match.split(path.sep).join('/'));
		}
	}
	return files;
}

export function findAllTestFiles(root = ROOT) {
	return new Set(
		fs
			.globSync('**/*.test.*', {
				cwd: root,
				exclude: (name) => IGNORED_DIRS.includes(name),
			})
			.map((file) => file.split(path.sep).join('/')),
	);
}

/** Test files found in the tree that are in neither the run set nor the exclusions. */
export function findOrphans(
	root = ROOT,
	globs = TEST_GLOBS,
	excluded = EXCLUDED_GLOBS,
) {
	const covered = expand([...globs, ...excluded], root);
	return [...findAllTestFiles(root)]
		.filter((file) => !covered.has(file))
		.sort();
}

function main() {
	const orphans = findOrphans();
	if (orphans.length > 0) {
		console.error(
			'Test files in neither TEST_GLOBS nor EXCLUDED_GLOBS (tools/test-files.js):',
		);
		for (const file of orphans) console.error(`  ${file}`);
		process.exit(1);
	}
	console.log(
		`check:test-files ok (${expand(TEST_GLOBS).size} unit test files, ${expand(EXCLUDED_GLOBS).size} excluded)`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
