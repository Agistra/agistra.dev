/**
 * Rewrite the paths and links inside a canvas file (JSON Canvas 1.0,
 * https://jsoncanvas.org/spec/1.0/) without re-serialising it.
 *
 * What a canvas holds that can name a vault file:
 *  - a file node: `file` (a vault path);
 *  - a group node: `background` (the path of an image);
 *  - a text node: `text` (Markdown, so it can hold [[wikilinks]]).
 * Groups' labels, edges, link nodes and `subpath` hold no path and are never
 * touched.
 *
 * The text is scanned, not parsed and printed again: only the string tokens
 * that change are replaced, so key order, indentation, line endings, escapes
 * and every other byte of the file stay as the vault viewer wrote them.
 */

const BOM = '\uFEFF';

class NotJson extends Error {}

/**
 * Read `text` as JSON and return the tree with the span of every string:
 * `{ str, start, end, value }` for a string, `{ obj: [[key, node], ...] }` for
 * an object, `{ arr: [node, ...] }` for an array, `null` for anything else.
 * Throws NotJson on invalid JSON.
 */
function scan(text) {
	let i = 0;
	const fail = () => {
		throw new NotJson(`invalid JSON at offset ${i}`);
	};
	const ws = () => {
		while (i < text.length && ' \t\r\n'.includes(text[i])) i += 1;
	};
	const string = () => {
		const start = i;
		i += 1;
		while (i < text.length && text[i] !== '"') {
			if (text[i] === '\\') i += 1;
			else if (text[i] < ' ') fail();
			i += 1;
		}
		if (i >= text.length) fail();
		i += 1;
		let value;
		try {
			value = JSON.parse(text.slice(start, i));
		} catch {
			fail();
		}
		return { str: true, start, end: i, value };
	};
	const value = (depth) => {
		if (depth > 200) fail();
		ws();
		const c = text[i];
		if (c === '"') return string();
		if (c === '{') {
			i += 1;
			const obj = [];
			ws();
			if (text[i] === '}') {
				i += 1;
				return { obj };
			}
			for (;;) {
				ws();
				if (text[i] !== '"') fail();
				const key = string().value;
				ws();
				if (text[i] !== ':') fail();
				i += 1;
				obj.push([key, value(depth + 1)]);
				ws();
				if (text[i] === ',') {
					i += 1;
					continue;
				}
				if (text[i] === '}') {
					i += 1;
					return { obj };
				}
				fail();
			}
		}
		if (c === '[') {
			i += 1;
			const arr = [];
			ws();
			if (text[i] === ']') {
				i += 1;
				return { arr };
			}
			for (;;) {
				arr.push(value(depth + 1));
				ws();
				if (text[i] === ',') {
					i += 1;
					continue;
				}
				if (text[i] === ']') {
					i += 1;
					return { arr };
				}
				fail();
			}
		}
		const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(
			text.slice(i, i + 64),
		);
		if (!m) fail();
		i += m[0].length;
		return null;
	};
	const root = value(0);
	ws();
	if (i !== text.length) fail();
	return root;
}

const field = (node, key) => node.obj.find(([k]) => k === key)?.[1] ?? null;
const stringField = (node, key) => {
	const f = field(node, key);
	return f?.str ? f : null;
};

/**
 * Rewrite one canvas. `fixPath(path)` returns the new path (or the same one);
 * `fixText(markdown)` returns `{ text, count }`. Returns
 * `{ ok: true, text, count }`, or `{ ok: false, reason }` for text that is not
 * valid JSON (it is then left alone by the caller).
 */
export function rewriteCanvas(source, fixPath, fixText) {
	const bom = source.startsWith(BOM) ? BOM : '';
	const text = source.slice(bom.length);
	let root;
	try {
		root = scan(text);
	} catch (err) {
		if (err instanceof NotJson) return { ok: false, reason: err.message };
		throw err;
	}
	const edits = [];
	const nodes = root?.obj ? field(root, 'nodes') : null;
	for (const node of nodes?.arr ?? []) {
		if (!node?.obj) continue;
		const type = stringField(node, 'type')?.value;
		const targets =
			type === 'file'
				? [['file', fixPath]]
				: type === 'group'
					? [['background', fixPath]]
					: type === 'text'
						? [['text', fixText]]
						: [];
		for (const [key, fix] of targets) {
			const tok = stringField(node, key);
			if (!tok) continue;
			const r = fix === fixText ? fixText(tok.value) : null;
			const next = r ? r.text : fix(tok.value);
			if (next === tok.value) continue;
			edits.push({ tok, next, count: r ? r.count : 1 });
		}
	}
	let out = text;
	let count = 0;
	for (const e of edits.sort((a, b) => b.tok.start - a.tok.start)) {
		out =
			out.slice(0, e.tok.start) + JSON.stringify(e.next) + out.slice(e.tok.end);
		count += e.count;
	}
	return { ok: true, text: bom + out, count };
}
