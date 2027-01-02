import fs from 'node:fs';
import path from 'node:path';
import { npmCommand } from './npm-command.js';

/**
 * Compares what is installed under `<root>/node_modules` with
 * `<root>/package-lock.json`. Setup reinstalls and doctor warns on a
 * difference: the main package keeping its version says nothing about the
 * packages under it.
 */

const PREFIX = 'node_modules/';
/** Names shown in one message before the rest is only counted. */
const MAX_NAMED = 5;

function readJson(filePath, fsMod) {
	try {
		return JSON.parse(fsMod.readFileSync(filePath, 'utf-8'));
	} catch {
		return null;
	}
}

/** npm's `os` / `cpu` rule: no `!value` match, and one of the plain values if any. */
function allows(list, value) {
	if (!Array.isArray(list)) return true;
	if (list.includes(`!${value}`)) return false;
	const wanted = list.filter((item) => !item.startsWith('!'));
	return wanted.length === 0 || wanted.includes(value);
}

/** The C library `libc` entries are matched against; Linux only. */
function detectLibc(platform) {
	if (platform !== 'linux') return null;
	return process.report.getReport().header.glibcVersionRuntime
		? 'glibc'
		: 'musl';
}

/** True when npm may rightly leave this lockfile entry out on this computer. */
function mayBeAbsent(entry, { platform, arch, libc }) {
	return Boolean(
		entry.optional ||
		entry.devOptional ||
		entry.dev ||
		!allows(entry.os, platform) ||
		!allows(entry.cpu, arch) ||
		(entry.libc &&
			(platform !== 'linux' ||
				!allows(entry.libc, libc ?? detectLibc(platform)))),
	);
}

/**
 * Every lockfile entry is checked against that package's own package.json.
 * Packages installed on top of the lockfile are not looked for.
 *
 * @param {object} opts
 * @param {string} opts.root  Folder holding package-lock.json and node_modules.
 * @param {object} [opts.fsMod]
 * @param {string} [opts.platform]
 * @param {string} [opts.arch]
 * @param {string} [opts.libc]  'glibc' or 'musl'; detected on Linux when needed.
 * @returns {{ name: string, installed: string|null, locked: string }[]|null}
 *   Empty when they match; null when there is no readable lockfile, so nothing
 *   was compared.
 */
export function findInstalledDifferences({
	root,
	fsMod = fs,
	platform = process.platform,
	arch = process.arch,
	libc,
}) {
	const locked = readJson(
		path.join(root, 'package-lock.json'),
		fsMod,
	)?.packages;
	if (!locked) return null;
	const differences = [];
	for (const [key, entry] of Object.entries(locked)) {
		if (!key.startsWith(PREFIX) || entry.link || entry.inBundle) continue;
		if (!entry.version) continue;
		const installed =
			readJson(path.join(root, ...key.split('/'), 'package.json'), fsMod)
				?.version ?? null;
		if (installed === entry.version) continue;
		if (installed === null && mayBeAbsent(entry, { platform, arch, libc })) {
			continue;
		}
		differences.push({
			name: key.slice(key.lastIndexOf(PREFIX) + PREFIX.length),
			installed,
			locked: entry.version,
		});
	}
	return differences;
}

/**
 * The dependencies a package-lock.json was made for, against the ones the
 * package.json beside it asks for. `npm ci` refuses when they differ, and the
 * lockfile then says nothing about what the package.json wants.
 *
 * @param {object} pkg   Parsed package.json.
 * @param {object} lock  Parsed package-lock.json.
 * @returns {{ name: string, asked: string|null, locked: string|null }[]|null}
 *   Empty when they match; null when the lockfile has no root entry, so nothing
 *   was compared.
 */
export function compareLockfile(pkg, lock) {
	const rootEntry = lock?.packages?.[''];
	if (!rootEntry) return null;
	const asked = pkg?.dependencies ?? {};
	const locked = rootEntry.dependencies ?? {};
	return Object.keys({ ...asked, ...locked })
		.sort()
		.filter((name) => asked[name] !== locked[name])
		.map((name) => ({
			name,
			asked: asked[name] ?? null,
			locked: locked[name] ?? null,
		}));
}

/** `compareLockfile` for the two files in `root`; null when either is unreadable. */
export function findLockfileDifferences({ root, fsMod = fs }) {
	const pkg = readJson(path.join(root, 'package.json'), fsMod);
	if (!pkg) return null;
	return compareLockfile(
		pkg,
		readJson(path.join(root, 'package-lock.json'), fsMod),
	);
}

/** What doctor says when `findInstalledDifferences` returned null. */
export function notComparedNote(folder) {
	return `${folder}: package-lock.json missing or unreadable, so installed versions were not compared`;
}

/**
 * What doctor and setup say about a damaged hub root lockfile. Setup does not
 * put the file back: an install without it picks newer versions.
 */
export const LOCKFILE_BACK_HINT =
	'get package-lock.json back: git checkout -- package-lock.json in a hub kept in git, or copy it from the release this hub was made from';

/** The same when packages must be installed too; setup alone cannot do that. */
export function lockfileBackThenSetupHint() {
	return `${LOCKFILE_BACK_HINT}; then run: ${npmCommand()} run setup`;
}

function nameSome(differences, describe) {
	const named = differences.slice(0, MAX_NAMED).map(describe).join(', ');
	const rest = differences.length - MAX_NAMED;
	return rest > 0 ? `${named}, and ${rest} more` : named;
}

/** "tar (installed 8.1.2, lockfile 8.1.5), and 2 more" */
export function describeDifferences(differences) {
	return nameSome(
		differences,
		({ name, installed, locked }) =>
			`${name} (installed ${installed ?? 'none'}, lockfile ${locked})`,
	);
}

/** "d3-force (package.json 3.0.1, lockfile none), and 2 more" */
export function describeLockfileDifferences(differences) {
	return nameSome(
		differences,
		({ name, asked, locked }) =>
			`${name} (package.json ${asked ?? 'none'}, lockfile ${locked ?? 'none'})`,
	);
}
