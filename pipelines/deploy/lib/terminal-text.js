/**
 * terminal-text.js: make text from files and GitHub safe to print.
 *
 * Ticket titles, activity text and waiting messages are data, not ours. These
 * two functions remove escape sequences, control characters (C0 and C1) and
 * the invisible bidirectional controls that can reorder text. The live
 * terminal view and the status summary both use them.
 */

const ESC = 0x1b;
const BEL = 0x07;

// Format and bidirectional controls that draw nothing but can reorder or hide text.
function isInvisible(cp) {
	return (
		cp === 0x00ad ||
		cp === 0x200b ||
		(cp >= 0x200e && cp <= 0x200f) ||
		(cp >= 0x202a && cp <= 0x202e) ||
		(cp >= 0x2060 && cp <= 0x2064) ||
		(cp >= 0x2066 && cp <= 0x2069) ||
		cp === 0xfeff
	);
}

function isControl(cp) {
	return (
		cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029
	);
}

/**
 * Remove escape sequences (CSI, OSC, DCS and the other string types, and two-character
 * escapes) and replace every other control character with a space. White space is kept.
 */
export function stripControls(value) {
	const cps = Array.from(String(value ?? ''), (ch) => ch.codePointAt(0));
	let out = '';
	for (let i = 0; i < cps.length; i++) {
		const cp = cps[i];
		if (cp === ESC) {
			const next = cps[i + 1];
			if (next === 0x5b) {
				// CSI: parameters, then one final byte 0x40 to 0x7e
				i += 2;
				while (i < cps.length && !(cps[i] >= 0x40 && cps[i] <= 0x7e)) i++;
			} else if (
				next === 0x5d || // OSC
				next === 0x50 || // DCS
				next === 0x58 || // SOS
				next === 0x5e || // PM
				next === 0x5f // APC
			) {
				// string types: end at BEL or at ESC \
				i += 2;
				while (i < cps.length) {
					if (cps[i] === BEL) break;
					if (cps[i] === ESC && cps[i + 1] === 0x5c) {
						i++;
						break;
					}
					i++;
				}
			} else {
				i += 1; // ESC and the one character after it
			}
			out += ' ';
			continue;
		}
		if (isInvisible(cp)) continue;
		out += isControl(cp) ? ' ' : String.fromCodePoint(cp);
	}
	return out;
}

/** One safe line of text: no escapes, no control characters, white space collapsed. */
export function sanitize(value) {
	return stripControls(value).replace(/\s+/g, ' ').trim();
}
