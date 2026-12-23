/**
 * hub-type.js — the hub tier before `npm run setup` has written
 * workspace.config.json.
 *
 * Release tier branches do not track workspace.config.json (the hub
 * .gitignore excludes it), so a fresh clone has only the packaged sentinel,
 * pipelines/deploy/.hub-config.json, to say which tier it is. Every reader
 * that can run before setup resolves the tier through this module:
 * workspace.config.json's hubType wins when it is set; the sentinel fills the
 * gap otherwise. Its only import is tier-descriptor.js (also dependency-free,
 * shipped with it), so any lib file can import it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ALL_HUB_TYPE_NAMES } from './tier-descriptor.js';

// A line name is a short lowercase slug; anything else in the sentinel is ignored.
const LINE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const SENTINEL_REL = path.join('pipelines', 'deploy', '.hub-config.json');

/**
 * The packaged tier sentinel exists but cannot be trusted: unreadable, empty,
 * not valid JSON, not an object, or naming a tier this release does not know.
 * `message` names the file, says what is wrong and gives one step to fix it; it
 * never carries the file's contents. A missing sentinel is not this error.
 */
export class HubConfigError extends Error {
	constructor(file, problem) {
		super(
			`${file} ${problem}. Fix: restore it from the files of the hub release you installed (the same version).`,
		);
		this.name = 'HubConfigError';
		this.code = 'HUB_CONFIG_DAMAGED';
		this.problem = problem;
		this.file = file;
	}
}

/**
 * Read and check a tier sentinel file.
 *
 * @param {string} file  absolute path of the sentinel
 * @param {object} [fsMod]
 * @returns {{ state: 'missing' }
 *          | { state: 'ok', config: object }
 *          | { state: 'damaged', error: HubConfigError }}
 */
export function inspectHubConfigFile(file, fsMod = fs) {
	const damaged = (problem) => ({
		state: 'damaged',
		error: new HubConfigError(file, problem),
	});
	let raw;
	try {
		raw = fsMod.readFileSync(file, 'utf-8');
	} catch (err) {
		// Node's own messages start with the code too ("ENOENT: no such file"),
		// which covers a stubbed fs that throws a bare Error.
		if (
			err?.code === 'ENOENT' ||
			err?.code === 'ENOTDIR' ||
			/^ENOENT\b/.test(String(err?.message))
		) {
			return { state: 'missing' };
		}
		return damaged(
			`cannot be read${typeof err?.code === 'string' ? ` (${err.code})` : ''}`,
		);
	}
	if (typeof raw !== 'string') return damaged('cannot be read');
	// A byte-order mark is harmless; editors on Windows add one.
	const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
	if (text.trim() === '') return damaged('is empty');
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return damaged('is not valid JSON');
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return damaged('is not a JSON object');
	}
	if (Object.hasOwn(parsed, 'hubType')) {
		if (typeof parsed.hubType !== 'string' || parsed.hubType === '') {
			return damaged('has a hubType that is not a tier name');
		}
		if (!ALL_HUB_TYPE_NAMES.includes(parsed.hubType)) {
			return damaged('names a hub type this release does not know');
		}
	}
	return { state: 'ok', config: parsed };
}

/**
 * The packaged sentinel of a hub, checked: missing, ok or damaged.
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 */
export function inspectPackagedHubConfig(hubRoot, fsMod = fs) {
	return inspectHubConfigFile(path.join(hubRoot, SENTINEL_REL), fsMod);
}

/**
 * The tier recorded by the packaging profile, or undefined when the sentinel
 * is absent or has no hubType (source checkout, hand-built hub).
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {string|undefined}
 * @throws {HubConfigError} the sentinel exists but is damaged
 */
export function readPackagedHubType(hubRoot, fsMod = fs) {
	const found = inspectPackagedHubConfig(hubRoot, fsMod);
	if (found.state === 'damaged') throw found.error;
	return found.state === 'ok' ? found.config.hubType : undefined;
}

/**
 * The support line recorded by the packaging profile, or undefined when the
 * sentinel is absent, unreadable or names no line (a main-line build records
 * none; callers treat that as `main`). It is kept only in hub files (doctor
 * output and diagnostics); users see a plain version. Lenient on purpose: the
 * line is a label, not a tier gate, so a damaged sentinel gives undefined
 * here and is reported by readPackagedHubType and doctor.
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {string|undefined}
 */
export function readPackagedHubLine(hubRoot, fsMod = fs) {
	const found = inspectPackagedHubConfig(hubRoot, fsMod);
	const line = found.state === 'ok' ? found.config.line : undefined;
	return typeof line === 'string' && LINE_PATTERN.test(line) ? line : undefined;
}

/**
 * True when the packaging profile switched the update check off. Absent,
 * unreadable or any other value means the default: check the public address.
 * Lenient on purpose, like readPackagedHubLine: it gates a read-only network
 * check, not a tier.
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {boolean}
 */
export function isUpdateCheckOff(hubRoot, fsMod = fs) {
	const found = inspectPackagedHubConfig(hubRoot, fsMod);
	return found.state === 'ok' && found.config.updateCheck === 'off';
}

/**
 * hubType from an already-parsed workspace.config.json, else from the
 * sentinel. A config hubType never reads the sentinel, so a damaged sentinel
 * cannot affect a hub that has been through setup.
 *
 * @param {string} hubRoot
 * @param {object|null|undefined} config  parsed workspace.config.json, if any
 * @param {object} [fsMod]
 * @returns {string|undefined}
 * @throws {HubConfigError} the config has no hubType and the sentinel is damaged
 */
export function effectiveHubType(hubRoot, config, fsMod = fs) {
	return config?.hubType || readPackagedHubType(hubRoot, fsMod);
}

/**
 * `config` with hubType filled from the sentinel when it has none. A missing
 * config (null) becomes `{ hubType }` when the sentinel names a tier, and stays
 * null otherwise. A config that already has a hubType is returned as is.
 *
 * @param {string} hubRoot
 * @param {object|null|undefined} config
 * @param {object} [fsMod]
 * @returns {object|null}
 * @throws {HubConfigError} the config has no hubType and the sentinel is damaged
 */
export function withHubType(hubRoot, config, fsMod = fs) {
	if (config?.hubType) return config;
	const packaged = readPackagedHubType(hubRoot, fsMod);
	if (!packaged) return config ?? null;
	return { ...(config ?? {}), hubType: packaged };
}

/**
 * True when `dir` is a hub root: it has a workspace.config.json, or it is a
 * packaged hub that has not been through setup yet (tier sentinel present).
 *
 * @param {string} dir
 * @param {object} [fsMod]
 * @returns {boolean}
 */
export function isHubRoot(dir, fsMod = fs) {
	if (fsMod.existsSync(path.join(dir, 'workspace.config.json'))) return true;
	const found = inspectPackagedHubConfig(dir, fsMod);
	// A damaged sentinel still marks a hub: the tier readers then report it.
	if (found.state === 'damaged') return true;
	return found.state === 'ok' && found.config.hubType !== undefined;
}

/**
 * The tier for callers that must carry on when the sentinel is damaged
 * (doctor, status, hooks): never throws.
 *
 * @param {string} hubRoot
 * @param {object|null|undefined} config
 * @param {object} [fsMod]
 * @returns {{ hubType: string|undefined, problem: string|null }}
 *   `problem` is the HubConfigError message, or null when the tier is sound.
 */
export function tryHubType(hubRoot, config, fsMod = fs) {
	try {
		return { hubType: effectiveHubType(hubRoot, config, fsMod), problem: null };
	} catch (err) {
		if (err instanceof HubConfigError) {
			return { hubType: undefined, problem: err.message };
		}
		throw err;
	}
}
