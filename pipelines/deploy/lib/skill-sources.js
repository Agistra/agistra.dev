import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { npmCommand } from './npm-command.js';

/**
 * Load the skill catalog from disk. The catalog is shipped as part of this
 * CLI's own code (a pointer registry of name/repo/path/ref) — it is never
 * vendored third-party content itself.
 *
 * @param {string} configPath absolute path to skill-catalog.json
 * @returns {{ name: string, repo: string, path: string, ref: string }[]}
 */
export function loadSkillCatalog(configPath) {
	if (!fs.existsSync(configPath)) return [];
	const raw = fs.readFileSync(configPath, 'utf-8');
	const parsed = JSON.parse(raw);
	return Array.isArray(parsed.skills) ? parsed.skills : [];
}

/**
 * Look up a single named entry in the catalog.
 *
 * @param {string} configPath absolute path to skill-catalog.json
 * @param {string} name catalog entry name
 * @returns {{ name: string, repo: string, path: string, ref: string } | undefined}
 */
export function findSkillCatalogEntry(configPath, name) {
	return loadSkillCatalog(configPath).find((entry) => entry.name === name);
}

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

const USER_AGENT = 'agistra-install-skill';

/** Hard bound for the `gh auth token` probe. */
const GH_TOKEN_TIMEOUT_MS = 10 * 1000;

/**
 * Find a GitHub token without ever printing or storing it: GITHUB_TOKEN, then
 * GH_TOKEN, then `gh auth token` when the GitHub CLI is installed and signed
 * in. Returns undefined when none is available.
 *
 * @param {object} [options]
 * @param {object} [options.env]
 * @param {function} [options.execFn] execFileSync-shaped, for tests.
 * @returns {string | undefined}
 */
export function resolveGithubToken({
	env = process.env,
	execFn = execFileSync,
} = {}) {
	for (const key of ['GITHUB_TOKEN', 'GH_TOKEN']) {
		const value = env?.[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	try {
		const out = execFn('gh', ['auth', 'token'], {
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: GH_TOKEN_TIMEOUT_MS,
			windowsHide: true,
		});
		const value = String(out ?? '').trim();
		return value || undefined;
	} catch {
		// gh missing, not signed in, or too slow: carry on unauthenticated.
		return undefined;
	}
}

/** Local wall-clock time for a rate-limit reset, from epoch seconds. */
export function formatRateLimitReset(epochSeconds) {
	const date = new Date(epochSeconds * 1000);
	const sameDay = date.toDateString() === new Date().toDateString();
	return sameDay ? date.toLocaleTimeString() : date.toLocaleString();
}

function header(res, name) {
	try {
		return res?.headers?.get?.(name) ?? null;
	} catch {
		return null;
	}
}

/**
 * When `res` is a GitHub rate-limit refusal, return the message to show;
 * otherwise null. Reads x-ratelimit-reset (epoch seconds) or retry-after.
 */
function rateLimitMessage(res, name) {
	if (res.status !== 403 && res.status !== 429) return null;
	const remaining = header(res, 'x-ratelimit-remaining');
	const reset = Number(header(res, 'x-ratelimit-reset'));
	const retryAfter = Number(header(res, 'retry-after'));
	const limited =
		res.status === 429 ||
		remaining === '0' ||
		(Number.isFinite(retryAfter) && retryAfter > 0);
	if (!limited) return null;
	let when = '';
	if (Number.isFinite(reset) && reset > 0) {
		when = `; resets at ${formatRateLimitReset(reset)}`;
	} else if (Number.isFinite(retryAfter) && retryAfter > 0) {
		when = `; resets at ${formatRateLimitReset(Date.now() / 1000 + retryAfter)}`;
	}
	return (
		`GitHub rate limit reached${when}. Set GITHUB_TOKEN or GH_TOKEN (or sign in ` +
		`with "gh auth login") to raise the limit, then retry: ${npmCommand()} run install-skill -- ${name}`
	);
}

const treeCache = new WeakMap();

/**
 * List the files under `subPath` with one git-trees request for the whole repo
 * (recursive=1), instead of one contents-API call per directory. The result is
 * kept per fetch function, repo and ref, so installing several skills from one
 * repo costs one request. Raw file downloads (raw.githubusercontent.com) do not
 * count against the REST API limit.
 *
 * @returns {Promise<{ path: string }[]>} files, paths relative to the repo root
 */
async function listFiles({ repo, subPath, ref, fetchFn, tokenFn, name }) {
	let perFetch = treeCache.get(fetchFn);
	if (!perFetch) {
		perFetch = new Map();
		treeCache.set(fetchFn, perFetch);
	}
	const key = `${repo}@${ref}`;
	let pending = perFetch.get(key);
	if (!pending) {
		pending = fetchTree({ repo, ref, fetchFn, tokenFn, name });
		perFetch.set(key, pending);
		// A failed lookup is not cached, so a retry in the same process works.
		pending.catch(() => perFetch.delete(key));
	}
	const tree = await pending;
	const prefix = `${subPath.replace(/\/+$/, '')}/`;
	return tree.filter(
		(entry) =>
			entry.type === 'blob' &&
			(entry.path === subPath || entry.path.startsWith(prefix)),
	);
}

/**
 * GET a GitHub REST URL with the token when one exists, retrying once without
 * it on a 401, and turning a non-OK answer into an Error (rate limits get the
 * friendly message).
 */
export async function githubApiGet({ url, fetchFn, tokenFn, name }) {
	const baseHeaders = {
		'User-Agent': USER_AGENT,
		Accept: 'application/vnd.github+json',
	};
	const token = tokenFn();
	let res = await fetchFn(url, {
		headers: token
			? { ...baseHeaders, Authorization: `Bearer ${token}` }
			: baseHeaders,
	});
	if (res.status === 401 && token) {
		// A stale or revoked token must not block a public repo: retry once without it.
		res = await fetchFn(url, { headers: baseHeaders });
	}
	if (!res.ok) {
		const limited = rateLimitMessage(res, name);
		if (limited) throw new Error(limited);
		throw new Error(`GitHub API ${res.status} for ${url}`);
	}
	return res;
}

async function fetchTree({ repo, ref, fetchFn, tokenFn, name }) {
	const url = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
	const res = await githubApiGet({ url, fetchFn, tokenFn, name });
	const body = await res.json();
	if (body.truncated) {
		throw new Error(
			`GitHub returned a truncated file list for ${repo}@${ref}; the repository is too large to list in one request`,
		);
	}
	return Array.isArray(body.tree) ? body.tree : [];
}

export function rawUrl(repo, ref, filePath) {
	const encoded = filePath.split('/').map(encodeURIComponent).join('/');
	return `https://raw.githubusercontent.com/${repo}/${ref}/${encoded}`;
}

/**
 * Fetch one catalog entry's declared source directly into destRoot/<name>/,
 * comparing content hashes to determine whether the result is added/updated/unchanged.
 * Nothing is written until every file has been downloaded.
 *
 * Caller controls destRoot entirely — this function never assumes or defaults
 * to the source repository's own skills/ directory.
 *
 * @param {object} options
 * @param {{ name: string, repo: string, path: string, ref: string }} options.entry
 * @param {string} options.destRoot absolute path to the invoking hub's own skills/ root
 * @param {typeof fetch} [options.fetchFn]
 * @param {() => string | undefined} [options.tokenFn] Token source; defaults to
 *   resolveGithubToken() (GITHUB_TOKEN, GH_TOKEN, `gh auth token`).
 * @param {(filename: string, content: string, relPath: string) => string} [options.fileTransform]
 *   Optional per-file transform applied to each fetched file's text content before
 *   writing to disk. Receives the filename (basename only, e.g. "SKILL.md"), the
 *   UTF-8 string content, and the file's path inside the skill folder with forward
 *   slashes (e.g. "references/data-sources.md"); returns the modified string. Callers use this to apply
 *   skill-specific modifications at fetch time without keeping a local modified copy
 *   in the source repo. When omitted, content is written as-is.
 * @returns {Promise<{ name: string, status: 'added'|'updated'|'unchanged'|'error', filesWritten: string[], error?: string }>}
 */
export async function installSkillFromCatalog({
	entry,
	destRoot,
	fetchFn = fetch,
	tokenFn = () => resolveGithubToken(),
	fileTransform,
}) {
	const { name, repo, path: subPath, ref = 'main' } = entry;
	const destSkillDir = path.join(destRoot, name);

	try {
		const files = await listFiles({
			repo,
			subPath,
			ref,
			fetchFn,
			tokenFn,
			name,
		});
		if (files.length === 0) {
			return {
				name,
				status: 'error',
				filesWritten: [],
				error: `no files found at ${repo}:${subPath}@${ref}`,
			};
		}

		// Download and transform every file before writing any: a failed download
		// must not leave half a skill that looks installed.
		const fetched = [];

		for (const file of files) {
			const relPath = path
				.relative(subPath, file.path)
				.split('/')
				.join(path.sep);

			const fileRes = await fetchFn(rawUrl(repo, ref, file.path), {
				headers: { 'User-Agent': USER_AGENT },
			});
			if (!fileRes.ok) {
				const limited = rateLimitMessage(fileRes, name);
				if (limited) throw new Error(limited);
				throw new Error(
					`failed to download ${file.path}: HTTP ${fileRes.status}`,
				);
			}
			let newContent = Buffer.from(await fileRes.arrayBuffer());

			// Apply the caller's per-file transform when one is provided. The transform
			// receives the filename (e.g. "SKILL.md") and UTF-8 string content, and
			// returns modified content. Used by the marketing-skills installer to apply
			// its documented install-time transforms, without keeping a local modified
			// copy in the source repo.
			if (fileTransform) {
				const filename = path.basename(file.path);
				newContent = Buffer.from(
					fileTransform(
						filename,
						newContent.toString('utf-8'),
						relPath.split(path.sep).join('/'),
					),
					'utf-8',
				);
			}

			fetched.push({ relPath, newContent });
		}

		const existedBefore = fs.existsSync(destSkillDir);
		let anyChanged = false;
		const filesWritten = [];

		for (const { relPath, newContent } of fetched) {
			const destPath = path.join(destSkillDir, relPath);
			const existed = fs.existsSync(destPath);
			const changed =
				!existed || sha256(fs.readFileSync(destPath)) !== sha256(newContent);

			if (changed) {
				fs.mkdirSync(path.dirname(destPath), { recursive: true });
				fs.writeFileSync(destPath, newContent);
				anyChanged = true;
			}
			filesWritten.push(relPath);
		}

		const status = !existedBefore
			? 'added'
			: anyChanged
				? 'updated'
				: 'unchanged';
		return { name, status, filesWritten };
	} catch (err) {
		return { name, status: 'error', filesWritten: [], error: err.message };
	}
}

// ── Licence rules for optional skills ────────────────────────────────────────
/**
 * Licence rules for the optional third-party skills in skill-catalog.json.
 *
 * Only an entry whose `licence` is exactly one of the permissive identifiers
 * below is offered or installable. Matching is on the whole string: an SPDX
 * expression ("MIT OR Apache-2.0", "Apache-2.0 WITH Commons-Clause"), a
 * lowercase variant, `none`, or a missing field is not on the list.
 */

/** The permissive licences setup may install. */
export const PERMISSIVE_LICENCES = Object.freeze([
	'MIT',
	'Apache-2.0',
	'BSD-2-Clause',
	'BSD-3-Clause',
	'ISC',
]);

const norm = (text) =>
	String(text ?? '')
		.toLowerCase()
		.replace(/\s+/g, ' ');

const RIDERS =
	/commons clause|non-?commercial|noncommercial|gnu (affero |lesser )?general public/;

const BSD_BASE =
	'redistribution and use in source and binary forms, with or without modification, are permitted';

/** One recognisable-text check per allowed licence. */
const TEXT_CHECKS = {
	MIT: (t) =>
		t.includes('permission is hereby granted, free of charge') &&
		t.includes('the above copyright notice and this permission notice') &&
		t.includes('without warranty of any kind'),
	'Apache-2.0': (t) =>
		t.includes('apache license') &&
		t.includes('version 2.0, january 2004') &&
		t.includes('terms and conditions for use, reproduction, and distribution'),
	'BSD-2-Clause': (t) =>
		t.includes(BSD_BASE) && !t.includes('neither the name'),
	'BSD-3-Clause': (t) => t.includes(BSD_BASE) && t.includes('neither the name'),
	ISC: (t) =>
		t.includes(
			'permission to use, copy, modify, and/or distribute this software for any purpose with or without fee',
		),
};

/**
 * Is `text` recognisably the licence `spdx`? A simple phrase check, not a
 * legal comparison; it catches an upstream file that changed licence or a
 * wrong path. Text carrying a Commons Clause or non-commercial rider fails.
 *
 * @returns {boolean}
 */
export function licenceTextMatches(spdx, text) {
	if (!PERMISSIVE_LICENCES.includes(spdx)) return false;
	const t = norm(text);
	if (!t || RIDERS.test(t)) return false;
	return TEXT_CHECKS[spdx](t);
}

/**
 * Whether a catalog entry may be offered and installed, and why not.
 *
 * @param {object} entry
 * @returns {{ offered: boolean, licence: string, reason?: string }}
 */
export function licenceVerdict(entry) {
	const licence = typeof entry?.licence === 'string' ? entry.licence : '';
	const name = entry?.name ?? '(unnamed)';
	if (!licence) {
		return {
			offered: false,
			licence: 'none',
			reason: `"${name}" is not offered: the catalog records no licence for it.`,
		};
	}
	if (!PERMISSIVE_LICENCES.includes(licence)) {
		return {
			offered: false,
			licence,
			reason: `"${name}" is not offered: its licence "${licence}" is not on the permissive list (${PERMISSIVE_LICENCES.join(', ')}).`,
		};
	}
	if (typeof entry.licencePath !== 'string' || !entry.licencePath.trim()) {
		return {
			offered: false,
			licence,
			reason: `"${name}" is not offered: the catalog does not say where its licence file is.`,
		};
	}
	return { offered: true, licence };
}

/** The catalog entries setup may offer. */
export function offerableSkills(catalog) {
	return catalog.filter((entry) => licenceVerdict(entry).offered);
}

/**
 * Problems in a catalog, one string each: a missing or off-list licence, a
 * missing licence path. An empty array means every entry is installable.
 */
export function catalogLicenceProblems(catalog) {
	return catalog
		.map((entry) => licenceVerdict(entry))
		.filter((v) => !v.offered)
		.map((v) => v.reason);
}

// ── Licence-checked install (optional skills) ────────────────────────────────

/** A full 40-character commit SHA; a branch, tag or short SHA does not match. */
export const FULL_SHA = /^[0-9a-f]{40}$/i;

/**
 * Problems in a catalog's pins, one string each: an entry with no `commit`, or
 * one that is not a full 40-character SHA. An empty array means every entry
 * installs from a fixed commit.
 */
export function catalogPinProblems(catalog) {
	return catalog
		.filter(
			(entry) =>
				typeof entry?.commit !== 'string' || !FULL_SHA.test(entry.commit),
		)
		.map(
			(entry) =>
				`"${entry?.name ?? '(unnamed)'}" is not pinned to a full 40-character commit SHA (commit: ${JSON.stringify(entry?.commit ?? null)}).`,
		);
}

function legalNotice({ entry, sha, licenceFile }) {
	return (
		[
			'# NOTICE — Third-party skill attribution',
			'',
			`**Skill:** ${entry.name}`,
			`**Upstream repository:** https://github.com/${entry.repo}`,
			`**Source path:** ${entry.path}`,
			`**Commit:** ${sha}`,
			`**Licence:** ${entry.licence} (full text in \`${licenceFile}\`)`,
			'',
			'Installed unmodified by `npm run setup` or `install-skill`, fetched from the commit above. A refresh rewrites this notice and the licence file.',
		].join('\n') + '\n'
	);
}

/**
 * Install one catalog skill under the licence rules: the entry must carry a
 * permissive `licence`, a `licencePath` and a full-SHA `commit` pin (the `ref`
 * branch is never fetched, so upstream moving on changes nothing); the licence file is fetched from that commit and must look like the
 * declared licence; only then are the skill files fetched from the same commit.
 * The licence text goes beside the skill (unless it is already inside the skill
 * folder) with a short NOTICE.md. A failure before the skill files are fetched
 * leaves any existing copy untouched.
 *
 * @param {object} options  Same as installSkillFromCatalog, minus fileTransform.
 * @returns {Promise<{ name: string, status: 'added'|'updated'|'unchanged'|'error', filesWritten: string[], error?: string, commit?: string }>}
 */
export async function installOptionalSkill({
	entry,
	destRoot,
	fetchFn = fetch,
	tokenFn = () => resolveGithubToken(),
}) {
	const { name, repo, path: subPath } = entry;
	const verdict = licenceVerdict(entry);
	if (!verdict.offered) {
		return { name, status: 'error', filesWritten: [], error: verdict.reason };
	}
	const [pinProblem] = catalogPinProblems([entry]);
	if (pinProblem) {
		return {
			name,
			status: 'error',
			filesWritten: [],
			error: `${pinProblem} Nothing was installed.`,
		};
	}
	try {
		const sha = entry.commit.toLowerCase();
		const licenceRes = await fetchFn(rawUrl(repo, sha, entry.licencePath), {
			headers: { 'User-Agent': USER_AGENT },
		});
		if (!licenceRes.ok) {
			const limited = rateLimitMessage(licenceRes, name);
			if (limited) throw new Error(limited);
			throw new Error(
				`could not fetch the licence file ${entry.licencePath} (HTTP ${licenceRes.status})`,
			);
		}
		const licenceBytes = Buffer.from(await licenceRes.arrayBuffer());
		if (!licenceTextMatches(entry.licence, licenceBytes.toString('utf-8'))) {
			throw new Error(
				`${repo}:${entry.licencePath}@${sha.slice(0, 7)} does not read as ${entry.licence}, the licence the catalog declares; the upstream licence may have changed. Nothing was installed.`,
			);
		}

		const result = await installSkillFromCatalog({
			entry: { ...entry, ref: sha },
			destRoot,
			fetchFn,
			tokenFn,
		});
		if (result.status === 'error') return result;

		const destDir = path.join(destRoot, name);
		const insideSkill = entry.licencePath.startsWith(
			`${subPath.replace(/\/+$/, '')}/`,
		);
		const licenceFile = insideSkill
			? path.posix.relative(subPath, entry.licencePath)
			: 'LICENSE';
		const legal = [
			...(insideSkill ? [] : [['LICENSE', licenceBytes]]),
			['NOTICE.md', Buffer.from(legalNotice({ entry, sha, licenceFile }))],
		];
		let legalChanged = false;
		for (const [file, bytes] of legal) {
			// An upstream file of the same name wins; it is already in place.
			if (result.filesWritten.includes(file)) continue;
			const dest = path.join(destDir, file);
			if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(bytes)) {
				fs.writeFileSync(dest, bytes);
				legalChanged = true;
			}
			result.filesWritten.push(file);
		}
		if (legalChanged && result.status === 'unchanged')
			result.status = 'updated';
		return { ...result, commit: sha };
	} catch (err) {
		return { name, status: 'error', filesWritten: [], error: err.message };
	}
}
