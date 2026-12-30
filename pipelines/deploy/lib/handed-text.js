/**
 * handed-text.js — the text a user hands to a `task` command: read, decode,
 * refuse NUL characters and scan for secrets, in one place, so no command can
 * leave a step out before it sends or saves the text.
 */

import fs from 'node:fs';

import {
	SECRET_PATTERNS,
	scanForSecrets,
	formatSecretScanError,
} from './secret-scan.js';

const NUL_ERROR = 'has NUL characters, so it is not plain text';
const SAVE_AS = 'save it as UTF-8 and try again';
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The refusal for a secret in `text`, or null. Never quotes the text. */
function secretError(text, what) {
	const match = scanForSecrets(text);
	return match
		? formatSecretScanError(match, `line ${match.line} of the ${what}`)
		: null;
}

/**
 * Why `text` must not be sent or saved, or null: it holds a secret, or a NUL
 * character, which can hide one from the scan.
 */
export function refuseText(text, what) {
	const value = String(text);
	const bare = value.replaceAll('\0', '');
	const secret = secretError(value, what) ?? secretError(bare, what);
	if (secret) return secret;
	return bare === value ? null : `the ${what} ${NUL_ERROR}; ${SAVE_AS}`;
}

const isBigEndian = (bytes) => bytes[0] === 0xfe && bytes[1] === 0xff;
const hasUtf16Mark = (bytes) =>
	isBigEndian(bytes) || (bytes[0] === 0xff && bytes[1] === 0xfe);

/**
 * The text of `bytes`, by their byte order mark: Windows PowerShell 5.1 writes
 * UTF-16 with `>`. `clean` is false for UTF-16 with half a character or an
 * unpaired surrogate, which is not text.
 */
function decodeText(bytes) {
	if (!hasUtf16Mark(bytes)) {
		return { text: new TextDecoder('utf-8').decode(bytes), clean: true };
	}
	const even = bytes.length - (bytes.length % 2);
	// a copy: swap16 changes the bytes in place
	const units = Buffer.from(bytes.subarray(2, even));
	if (isBigEndian(bytes)) units.swap16();
	const text = units.toString('utf16le');
	return { text, clean: even === bytes.length && !LONE_SURROGATE.test(text) };
}

/**
 * The patterns without the rule that a secret starts a word: in a UTF-16 file
 * the byte before an appended secret belongs to another character, and can
 * look like a letter.
 */
const ANYWHERE = SECRET_PATTERNS.map(({ category, regex }) => ({
	category,
	regex: new RegExp(regex.source.replace(/^(?:\\b|\(\?<![^)]*\))/, '')),
}));

/**
 * The refusal for a secret in the plain bytes someone appended to a UTF-16
 * file (`cmd ... >>`), or null. UTF-16 Latin text has a NUL in every pair of
 * bytes, so a run of pairs without one is appended text, or another script.
 */
function appendedSecretError(bytes, what) {
	if (!hasUtf16Mark(bytes)) return null;
	let runs = '';
	for (let i = 2; i < bytes.length; i += 2) {
		const pair = bytes.subarray(i, i + 2);
		runs += pair.includes(0) ? '\n' : pair.toString('latin1');
	}
	const readings = [runs, decodeUtf7(runs)];
	const hit = ANYWHERE.find(({ regex }) => readings.some((r) => regex.test(r)));
	return hit
		? formatSecretScanError(hit, `text appended to the ${what}`)
		: null;
}

/**
 * `raw` with its UTF-7 stretches (`+AF8-` is an underscore) as text:
 * `Out-File -Encoding utf7` writes them, and a pattern would miss them.
 */
function decodeUtf7(raw) {
	return raw.replace(/\+([A-Za-z0-9+/]{3,})-?/g, (_, code) => {
		const units = Buffer.from(code, 'base64');
		return units
			.subarray(0, units.length - (units.length % 2))
			.swap16()
			.toString('utf16le');
	});
}

/**
 * A file (or `0`, standard input) the user hands over. It is scanned as every
 * text it can be read as, not only the one that is sent: the text its byte
 * order mark says, the bytes one to a character without their NULs, the plain
 * bytes appended to UTF-16, and UTF-7.
 *
 * @param {string|number} file
 * @param {string} what  what the text is, for messages: "findings file"
 * @returns {{ text: string } | { error: string, unread?: true }}
 */
export function readHandedText(file, what, fsMod = fs) {
	let read;
	try {
		read = fsMod.readFileSync(file);
	} catch (err) {
		return {
			unread: true,
			error: `the ${what} could not be read (${err.code ?? 'error'}): ${file}`,
		};
	}
	// A test's file system may hand back a string.
	const bytes = Buffer.from(read);
	const { text, clean } = decodeText(bytes);
	const raw = bytes.toString('latin1');
	const error =
		secretError(raw.replaceAll('\0', ''), what) ??
		appendedSecretError(bytes, what) ??
		secretError(decodeUtf7(raw), what) ??
		refuseText(text, what) ??
		(clean
			? null
			: `the ${what} starts as UTF-16 but does not decode as UTF-16; ${SAVE_AS}`);
	return error ? { error } : { text };
}
