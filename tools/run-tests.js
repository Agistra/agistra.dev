#!/usr/bin/env node
/**
 * run-tests.js — runs the unit tests from the one list in tools/test-files.js.
 *
 *   node tools/run-tests.js                run the tests
 *   node tools/run-tests.js --coverage     run with the coverage limits
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_GLOBS } from './test-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COVERAGE_ARGS = [
	'--experimental-test-coverage',
	'--test-coverage-lines=90',
	'--test-coverage-branches=80',
	'--test-coverage-functions=85',
];

function run(args) {
	return (
		spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' }).status ??
		1
	);
}

const coverage = process.argv.includes('--coverage');
const policy = run(['packages/vault/test-policy.cjs']);
if (policy !== 0) process.exit(policy);
process.exit(
	run(['--test', ...(coverage ? COVERAGE_ARGS : []), ...TEST_GLOBS]),
);
