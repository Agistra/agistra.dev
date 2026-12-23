/**
 * tracker-contract.js: where a tracker plugin's lifecycle contract lives and
 * whether the hub ships it. Split from tracker.js so a tracker module can use
 * these without importing the file that loads it.
 */
import fs from 'node:fs';
import path from 'node:path';

// ── lifecycle contract files ────────────────────────────────────────────────
// A tracker plugin is usable only when its lifecycle contract (create, update,
// lookup and verify procedures for agents) ships in the hub.

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Hub-relative path of a plugin's contract, shown in messages. */
export const trackerContractRelPath = (plugin) => `trackers/${plugin}.md`;

/** Absolute path of the contract file, or null when `plugin` is not a plain name. */
export function trackerContractPath(hubRoot, plugin) {
	if (typeof plugin !== 'string' || !PLUGIN_NAME.test(plugin)) return null;
	return path.join(
		hubRoot,
		'skills',
		'ticket-lifecycle-mode',
		'trackers',
		`${plugin}.md`,
	);
}

/** True when the hub ships a non-empty contract file for `plugin`. */
export function trackerContractShips(hubRoot, plugin, fsMod = fs) {
	const file = trackerContractPath(hubRoot, plugin);
	if (!file) return false;
	try {
		return fsMod.readFileSync(file, 'utf-8').trim().length > 0;
	} catch {
		return false;
	}
}

// ── text read from a tracker ────────────────────────────────────────────────

// C0 and C1 controls (ESC, BEL, CSI), soft hyphen, Arabic letter mark, the
// zero-width and directional marks (ZWSP, ZWNJ, ZWJ, LRM, RLM), the bidi
// embeddings, overrides and isolates, the invisible operators and the byte
// order mark. None of them belongs in a title.
const UNSAFE_CHARS =
	// eslint-disable-next-line no-control-regex -- the point is to match control characters
	/[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

/**
 * Text from a tracker or a command line as one clean line: white space
 * (including line breaks) collapsed to single spaces first, then control
 * characters, bidi controls and zero-width characters removed, then trimmed.
 * Use it before printing such text or writing it into a heading.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function cleanLine(text) {
	return String(text ?? '')
		.replace(/\s+/g, ' ')
		.replace(UNSAFE_CHARS, '')
		.replace(/ {2,}/g, ' ')
		.trim();
}
