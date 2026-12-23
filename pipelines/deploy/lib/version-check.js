#!/usr/bin/env node
/**
 * version-check.js — compare local hub VERSION against deployed hub.
 *
 * Usage: node pipelines/deploy/lib/version-check.js [--hub <path>] [--text]
 *
 * Outputs JSON: { status, local, remote }, plus `changelog` when an update is
 * available: the public file's URL on a free hub, null on any other tier
 * Status values:
 *   "up-to-date"       — local matches remote
 *   "update-available" — remote is newer
 *   "local-ahead"      — local is newer (dev scenario)
 *   "offline"          — could not reach remote
 *   "no-local-version" — local VERSION file missing or unreadable
 *   "no-remote-version"— remote returned unparseable content
 *   "managed"          — the hub was built with the update check off; no
 *                        network request is made and remote is always null
 *
 * With --text and the check off, prints one human line saying updates are
 * managed by the hub's provider. Otherwise --text changes nothing.
 */
import { installCrashReporter } from './error-sources.js';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { parseVersion, compareVersions } from './version.js';
import { isUpdateCheckOff, readPackagedHubType } from './hub-type.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REMOTE_URL =
	'https://raw.githubusercontent.com/Agistra/agistra.dev/main/VERSION';

// The public repo carries the free tier's CHANGELOG.md, filtered to that tier.
// Only a free hub is pointed there; other tiers read their own file after
// updating, because this one hides their changes.
export const CHANGELOG_URL =
	'https://github.com/Agistra/agistra.dev/blob/main/CHANGELOG.md';

function isFreeHub(hubRoot) {
	try {
		return readPackagedHubType(hubRoot) === 'dev';
	} catch {
		return false;
	}
}

function readLocalVersion(hubRoot) {
	const versionPath = path.join(hubRoot, 'VERSION');
	try {
		const content = fs.readFileSync(versionPath, 'utf-8');
		return parseVersion(content);
	} catch {
		return null;
	}
}

function fetchRemoteVersion(url) {
	return new Promise((resolve) => {
		const req = https.get(url, { timeout: 5000 }, (res) => {
			let data = '';
			res.on('data', (chunk) => {
				data += chunk;
			});
			res.on('end', () => resolve(parseVersion(data)));
		});
		req.on('error', () => resolve(null));
		req.on('timeout', () => {
			req.destroy();
			resolve(null);
		});
	});
}

/**
 * Compute the version-check result for a given hub root. Extracted so other
 * callers (e.g. session-cli.js's `session init`) can reuse this
 * logic directly instead of shelling out to this script or duplicating it.
 *
 * Returns the same `{ status, local, remote }` shape this script prints.
 */
export async function computeVersionCheck(
	hubRoot = path.resolve(__dirname, '..', '..', '..'),
) {
	const local = readLocalVersion(hubRoot);
	if (!local) {
		return { status: 'no-local-version', local: null, remote: null };
	}

	// Built with the update check off: report the local version, ask nobody.
	if (isUpdateCheckOff(hubRoot)) {
		return { status: 'managed', local, remote: null };
	}

	let remote;
	try {
		remote = await fetchRemoteVersion(REMOTE_URL);
	} catch {
		remote = null;
	}

	if (remote === null) {
		// Distinguish offline from no-remote-version by whether we got a response
		return { status: 'offline', local, remote: null };
	}

	if (!remote) {
		return { status: 'no-remote-version', local, remote: null };
	}

	const cmp = compareVersions(local, remote);
	let status;
	if (cmp === 0) status = 'up-to-date';
	else if (cmp < 0) status = 'update-available';
	else status = 'local-ahead';

	if (status === 'update-available') {
		return {
			status,
			local,
			remote,
			changelog: isFreeHub(hubRoot) ? CHANGELOG_URL : null,
		};
	}
	return { status, local, remote };
}

async function main() {
	const args = process.argv.slice(2);
	const hubIdx = args.indexOf('--hub');
	const hubRoot =
		hubIdx !== -1
			? path.resolve(args[hubIdx + 1])
			: path.resolve(__dirname, '..', '..', '..');

	const result = await computeVersionCheck(hubRoot);
	if (args.includes('--text') && isUpdateCheckOff(hubRoot)) {
		console.log(
			result.local
				? `Hub version ${result.local}. Updates for this hub are managed by your Agistra provider.`
				: 'Hub version could not be read. Updates for this hub are managed by your Agistra provider.',
		);
	} else {
		console.log(JSON.stringify(result));
	}
	process.exit(0);
}

// Only run as a CLI when invoked directly, not when imported (e.g. by session-cli.js).
if (
	process.argv[1] &&
	fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
	installCrashReporter({ source: 'npm-run' });
	main();
}
