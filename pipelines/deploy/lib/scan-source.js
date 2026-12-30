/**
 * scan-source.js - how the scan reads one JS/TS file.
 *
 * A small tokenizer splits the text into code and comments, so that a check for
 * code never matches a string or a comment, and a check for a note never
 * matches a string. It is not a parser: it knows comments, strings, template
 * literals, regular expression literals and JSX, which is what the checks need.
 */
import { DYNAMIC_IMPORT_RE, REQUIRE_RE } from './dep-graph.js';

/** Words after which a `/` starts a regular expression, not a division. */
const BEFORE_REGEX = new Set(
	'await case default delete do else in instanceof new of return throw typeof void yield'.split(
		' ',
	),
);
const CONTROL_WORDS = new Set([
	'if',
	'for',
	'while',
	'switch',
	'catch',
	'with',
]);
const REGEX_LITERAL_RE = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//y;
const STRING_RE = {
	"'": /'(?:\\[\s\S]|[^'\\\n])*'/y,
	'"': /"(?:\\[\s\S]|[^"\\\n])*"/y,
};
const TAG_RE = /<([A-Za-z_$][\w$.:-]*)?/y;
/** What can follow a tag name; a `,`, `=` or `extends` makes it a generic. */
const AFTER_NAME_RE = /\s*(?:\/>|>|\{|\/[/*]|(?!extends\b)[A-Za-z_$])|</y;
const CLOSING_TAG_RE = /<\/\s*([\w$.:-]*)\s*>/g;

/** Whether a file of this name can hold JSX. */
const holdsJsx = (file) => !/\.([mc]?ts|[mc]js)$/.test(file);

const matchAt = (re, text, at) => {
	re.lastIndex = at;
	return re.exec(text)?.[0] ?? null;
};

const lineEnd = (source, from) => {
	const end = source.indexOf('\n', from);
	return end === -1 ? source.length : end;
};

/**
 * The end of the `<...>` that starts at `from`; an arrow's `>` is not one. A
 * `<` that was a comparison never closes, so the search is short.
 */
function angleEnd(source, from) {
	let depth = 0;
	const limit = Math.min(source.length, from + 2000);
	for (let i = from; i < limit; i++) {
		if (source[i] === '<') depth++;
		else if (source[i] === '>' && source[i - 1] !== '=' && --depth === 0)
			return i + 1;
	}
	return from + 1;
}

/**
 * One pass over a file. `stack` holds what is open: a brace, a template's
 * `${`, a JSX tag, or the text between a tag and its closing tag.
 */
class Reader {
	constructor(source, jsx) {
		this.source = source;
		this.jsx = jsx;
		this.code = source.split('');
		this.noComments = source.split('');
		this.comments = [];
		this.stack = [];
		this.parens = []; // whether each open `(` belongs to `if`, `while`, ...
		this.cutShort = false; // an unclosed comment or template
		this.last = ''; // the last character of code that is not a space
		this.lastAt = 0;
		this.word = ''; // and the word it ends, if any
		this.afterCondition = false;
		this.line = 1;
		this.counted = 0;
		this.closers = null;
	}

	lineAt(at) {
		for (; this.counted < at; this.counted++)
			if (this.source[this.counted] === '\n') this.line++;
		return this.line;
	}

	blank(chars, from, to) {
		for (let i = from; i < to; i++) if (chars[i] !== '\n') chars[i] = ' ';
	}

	/** Code stands at `at` after something that is a value, or an opener. */
	saw(last, at) {
		this.last = last;
		this.lastAt = at;
		this.word = '';
		this.afterCondition = false;
	}

	comment(from, to) {
		const text = this.source.slice(from, to);
		const line = this.lineAt(from);
		const endLine = this.lineAt(to);
		this.comments.push({ at: from, end: to, line, endLine, text });
		this.blank(this.code, from, to);
		this.blank(this.noComments, from, to);
		return to;
	}

	/** The end of the comment that starts at `i`, or null. */
	commentAt(i) {
		if (this.source.startsWith('//', i))
			return this.comment(i, lineEnd(this.source, i));
		if (!this.source.startsWith('/*', i)) return null;
		const close = this.source.indexOf('*/', i + 2);
		if (close !== -1) return this.comment(i, close + 2);
		this.cutShort = true;
		return this.comment(i, this.source.length);
	}

	/** Template text from `from` up to its closing backtick or the next `${`. */
	template(from) {
		const { source } = this;
		let i = from;
		while (i < source.length && source[i] !== '`') {
			if (source.startsWith('${', i)) {
				this.stack.push({ kind: '`' });
				this.blank(this.code, from, i);
				this.saw('{', i + 1);
				return i + 2;
			}
			i += source[i] === '\\' ? 2 : 1;
		}
		if (i >= source.length) this.cutShort = true;
		this.blank(this.code, from, Math.min(i, source.length));
		this.saw('`', i);
		return i + 1;
	}

	/** Whether what starts at `at` is an expression, not an operator. */
	expressionAt(at) {
		const { last, source } = this;
		if (BEFORE_REGEX.has(this.word) || last === '') return true;
		if (last === ')') return this.afterCondition;
		const before = source[this.lastAt - 1] ?? '';
		// `x++ / 2`, `x-- / 2` and TypeScript's `x! / 2`
		if ((last === '+' || last === '-') && before === last) return false;
		if (last === '!' && /[\w$)\]]/.test(before)) return false;
		// `{...props} />` in JSX
		if (last === '}' && source[at + 1] === '>') return false;
		return '(,=:[!&|?{};+-*%^~>}'.includes(last);
	}

	/** The end of the string or regular expression at `i`, or null. */
	literalAt(i) {
		const c = this.source[i];
		let token = null;
		if (c === "'" || c === '"') token = matchAt(STRING_RE[c], this.source, i);
		else if (c === '/' && this.expressionAt(i))
			token = matchAt(REGEX_LITERAL_RE, this.source, i);
		if (!token) return null;
		this.blank(this.code, i + 1, i + token.length - 1);
		this.saw(c === '/' ? ']' : c, i + token.length - 1);
		return i + token.length;
	}

	/** The end of the start of a tag at `i` (name and type arguments), or null. */
	openTag(i) {
		TAG_RE.lastIndex = i;
		const found = TAG_RE.exec(this.source);
		if (!found) return null;
		const name = found[1] ?? '';
		const end = i + found[0].length;
		const follows = name
			? matchAt(AFTER_NAME_RE, this.source, end) !== null
			: this.source[end] === '>';
		if (!follows) return null;
		this.stack.push({ kind: 'tag', name });
		return this.source[end] === '<' ? angleEnd(this.source, end) : end;
	}

	/** A generic such as `<T>(` has no closing tag anywhere after it. */
	isClosed(name, at) {
		this.closers ??= new Map(
			[...this.source.matchAll(CLOSING_TAG_RE)].map((m) => [m[1], m.index]),
		);
		return (this.closers.get(name) ?? -1) > at;
	}

	inTag(i) {
		const { source, stack } = this;
		const c = source[i];
		if (source.startsWith('/>', i)) {
			stack.pop();
			this.saw(']', i + 1);
			return i + 2;
		}
		if (c === '>') {
			const tag = stack.at(-1);
			if (this.isClosed(tag.name, i)) tag.kind = 'text';
			else stack.pop();
			this.saw('>', i);
			return i + 1;
		}
		if (c === '{') return this.open(i);
		if (c === '"' || c === "'") {
			// An attribute value takes no escapes and may run over lines.
			const close = source.indexOf(c, i + 1);
			const end = close === -1 ? source.length : close;
			this.blank(this.code, i + 1, end);
			return end + 1;
		}
		return this.commentAt(i) ?? (c === '<' ? this.openTag(i) : null) ?? i + 1;
	}

	inText(i) {
		const c = this.source[i];
		if (c === '{') return this.open(i);
		if (c === '<') {
			if (this.source[i + 1] !== '/') {
				const end = this.openTag(i);
				if (end !== null) return end;
			} else {
				const close = this.source.indexOf('>', i);
				this.stack.pop();
				this.saw(']', close);
				return close === -1 ? this.source.length : close + 1;
			}
		}
		this.blank(this.code, i, i + 1);
		return i + 1;
	}

	open(i) {
		this.stack.push({ kind: '{' });
		this.saw('{', i);
		return i + 1;
	}

	/** A character of code that starts nothing longer. */
	plain(i) {
		const c = this.source[i];
		if (/\s/.test(c)) return;
		if (/[\w$]/.test(c)) {
			const more = /[\w$]/.test(this.source[i - 1] ?? '');
			const word = more ? this.word + c : c;
			this.saw(c, i);
			this.word = word;
			return;
		}
		const control = c === '(' && CONTROL_WORDS.has(this.word);
		this.saw(c, i);
		if (c === '(') this.parens.push(control);
		if (c === ')') this.afterCondition = this.parens.pop() === true;
	}

	inCode(i) {
		const c = this.source[i];
		if (c === '`') return this.template(i + 1);
		if (c === '<' && this.jsx && this.expressionAt(i)) {
			const end = this.openTag(i);
			if (end !== null) return end;
		}
		const end = this.commentAt(i) ?? this.literalAt(i);
		if (end !== null) return end;
		if (c === '{') this.stack.push({ kind: '{' });
		if (c === '}' && this.stack.pop()?.kind === '`')
			return this.template(i + 1);
		this.plain(i);
		return i + 1;
	}

	read() {
		const { source } = this;
		let i = source.startsWith('#!') ? this.comment(0, lineEnd(source, 0)) : 0;
		while (i < source.length) {
			const kind = this.stack.at(-1)?.kind;
			if (kind === 'tag') i = this.inTag(i);
			else if (kind === 'text') i = this.inText(i);
			else i = this.inCode(i);
		}
		return {
			code: this.code.join(''),
			noComments: this.noComments.join(''),
			comments: this.comments,
			misread: this.cutShort || this.stack.some((f) => f.kind !== '{'),
		};
	}
}

/**
 * `code` is the source with comments, JSX text and the insides of strings,
 * templates and regular expressions blanked; `noComments` blanks only the
 * comments. Both keep every offset and line break. `comments` is each comment
 * with its place. `misread` says the file ended inside a comment, template or
 * tag, so part of it was probably not seen as code. `file` tells whether the
 * source can hold JSX.
 */
export const splitSource = (source, file = '') =>
	new Reader(source, holdsJsx(file)).read();

/** A function that gives the 1-based line of an offset. */
function lineFinder(text) {
	const starts = [0];
	for (let i = 0; i < text.length; i++)
		if (text[i] === '\n') starts.push(i + 1);
	return (at) => {
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (starts[mid] <= at) low = mid;
			else high = mid - 1;
		}
		return low + 1;
	};
}

/** True when the text says something: a word, not just punctuation. */
const says = (text) => /\p{L}{2,}/u.test(text);

/** A comment that only switches a tool off gives no reason. */
const isReason = (comment) =>
	says(comment.text) && !/eslint-disable|@ts-/.test(comment.text);

// ── Silent errors ───────────────────────────────────────────────────────────

const EMPTY_PROMISE_CATCH_RE =
	/\.catch\s*\(\s*(?:async\s+)?(?:\([^()]*\)|[\w$]+)?\s*=>\s*\{\s*\}/g;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^()]*\))?\s*\{\s*\}/g;

/**
 * Lines of the empty catch blocks and handlers. A comment inside the braces, or
 * after them on the same line, is the reason, and the catch is left out.
 */
export function silentCatchLines({ code, comments }) {
	const lineOf = lineFinder(code);
	const reasons = comments.filter(isReason);
	// Where the last reason on each line starts.
	const lastOnLine = new Map(reasons.map((c) => [c.line, c.at]));
	const lines = [];
	for (const re of [EMPTY_PROMISE_CATCH_RE, EMPTY_CATCH_RE]) {
		for (const m of code.matchAll(re)) {
			const open = m.index + m[0].lastIndexOf('{');
			const close = m.index + m[0].length - 1;
			const inside = reasons[firstAfter(reasons, (c) => c.at, open)];
			const explained =
				inside?.at < close || lastOnLine.get(lineOf(close)) > close;
			if (!explained) lines.push(lineOf(m.index));
		}
	}
	return [...new Set(lines)].sort((a, b) => a - b);
}

// ── Notes ───────────────────────────────────────────────────────────────────

const NOTE_RE = /\/\/\s*(TODO|FIXME|HACK|BUG|XXX)\b/i;

/** TODO, FIXME and the like in line comments. */
export function todoNotes({ comments }) {
	return comments.flatMap((c) => {
		const type = c.text.startsWith('//') && c.text.match(NOTE_RE)?.[1];
		return type ? [{ line: c.line, type: type.toUpperCase() }] : [];
	});
}

// ── Type and lint exceptions ────────────────────────────────────────────────

/**
 * Lines of the exceptions that give no reason. `as any` and `@ts-` are explained
 * by a comment on the line or the line above (for `@ts-` also by text after the
 * directive); `eslint-disable` by ESLint's own `-- reason`.
 */
export function unexplainedExceptionLines({ code, comments }) {
	const lineOf = lineFinder(code);
	// The comments, two at most, that explain each line.
	const explaining = new Map();
	for (const c of comments.filter(isReason)) {
		for (let line = c.line; line <= c.endLine + 1; line++) {
			const found = explaining.get(line) ?? [];
			if (found.length < 2) explaining.set(line, [...found, c]);
		}
	}
	const explainedAt = (line, self) =>
		explaining.get(line)?.some((c) => c !== self) === true;
	const lines = [];
	for (const m of code.matchAll(/\bas\s+any\b/g)) {
		const line = lineOf(m.index);
		if (!explainedAt(line)) lines.push(line);
	}
	for (const c of comments) {
		const body = c.text.replace(/^\/[/*]+\s*/, '').replace(/\s*\*+\/$/, '');
		const ts = body.match(/^@ts-(?:ignore|nocheck)\b([\s\S]*)$/);
		if (ts && !says(ts[1]) && !explainedAt(c.line, c)) lines.push(c.line);
		if (
			/^eslint-disable(?:-next-line|-line)?(?![\w-])/.test(body) &&
			!/\s--\s+\S/.test(body)
		)
			lines.push(c.line);
	}
	return [...new Set(lines)].sort((a, b) => a - b);
}

// ── Imports ─────────────────────────────────────────────────────────────────

/**
 * `import` and `export ... from`, by the shape of the clause, so that a match
 * never starts at an earlier statement. Group 1 is `type`, group 2 the module.
 */
const STATIC_IMPORT_RE =
	/\b(?:import|export)\b(\s+type\b(?!\s*(?:from\b|,|=)))?\s*(?:(?:(?:[\w$]+\s*,\s*)?(?:\{[^{}]*\}|\*(?:\s*as\s+[\w$]+)?)|[\w$]+)\s*from\b\s*)?['"]([^'"\n]+)['"]/g;

/** The index of the first item whose `at` is past `value`; items are sorted. */
function firstAfter(items, at, value) {
	let low = 0;
	let high = items.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (at(items[mid]) <= value) low = mid + 1;
		else high = mid;
	}
	return low;
}

/** Words after which a type is still to come. */
const TYPE_PREFIX = new Set(
	'abstract asserts extends import infer is keyof new readonly typeof unique'.split(
		' ',
	),
);
/** The only words that carry a complete type on: `x is T`, `A extends B`. */
const AFTER_TYPE = new Set(['extends', 'is']);
const CLOSER = { '{': '}', '(': ')', '[': ']' };
const WORD_AT_RE = /[\w$]+/y;

/** Where the name or literal type at `i` ends, or null when none can be there. */
function namedPartEnd(code, i, type) {
	const c = code[i];
	const quoted = c === "'" || c === '"' || c === '`';
	const word = quoted ? null : matchAt(WORD_AT_RE, code, i);
	if (!quoted && !word) return null;
	if (!type.due && !AFTER_TYPE.has(word)) return null;
	type.due = TYPE_PREFIX.has(word);
	if (word === 'extends') type.condition = true;
	if (!quoted) return i + word.length;
	const close = code.indexOf(c, i + 1);
	return close === -1 ? code.length : close + 1;
}

/** Where the part of a type at `i` ends, or null when it cannot carry it on. */
function typePartEnd(code, i, ends, type) {
	const c = code[i];
	// `<T>` before `(` leaves the type due; after a name it completes it.
	if (c === '<') return angleEnd(code, i);
	if (CLOSER[c]) {
		if (c === '(' && !type.due) return null; // a call, not a type
		type.due = false;
		return (ends.get(i) ?? code.length) + 1;
	}
	if (code.startsWith('=>', i)) {
		if (type.previous !== '(') return null; // only a function type has one
		type.due = true;
		return i + 2;
	}
	if (!'|&.?:'.includes(c)) return namedPartEnd(code, i, type);
	// Before a type, `?` is Flow's maybe type. After one it opens a conditional
	// type, which needs an `extends`; any other `?` is a ternary of the code.
	if (c === '?' && !type.due) {
		if (!type.condition) return null;
		type.condition = false;
		type.ternaries++;
	}
	if (c === ':') {
		if (type.ternaries-- === 0) return null;
		type.condition = false;
	}
	type.due = true;
	return i + 1;
}

/**
 * The `{` that opens the body after a return type starting at `from`, or null
 * when no body follows. The type may itself hold braces and arrows. The read
 * stops at the first thing that cannot carry the type on, so that the code
 * after it is never taken for part of it.
 *
 * `passed` holds where earlier reads went on after a `:`. A read for a `):`
 * there starts in the same state, so it can only find the body that the
 * earlier read found, or none. It is skipped, and no stretch is read twice.
 */
function bodyAfterType(code, from, ends, passed) {
	if (passed.has(from)) return null;
	// `ternaries`: each `?` of a conditional type whose `:` is still to come.
	// `condition`: an `extends` still waits for its `?`.
	// `previous`: how the last part read begins.
	const type = { due: true, ternaries: 0, condition: false, previous: '' };
	let i = from;
	while (i !== null && i < code.length) {
		const c = code[i];
		if (/\s/.test(c)) i++;
		else if (c === '{' && !type.due) return i;
		else {
			i = typePartEnd(code, i, ends, type);
			type.previous = c;
			if (c === ':' && i !== null) passed.add(i);
		}
	}
	return null;
}

/** Where each bracket closes, and whether each `)` ends a parameter list. */
function brackets(code) {
	const open = [];
	const ends = new Map();
	const params = new Set();
	for (let i = 0; i < code.length; i++) {
		if (CLOSER[code[i]]) open.push(i);
		else if (code[i] === '}' || code[i] === ')' || code[i] === ']') {
			const from = open.pop();
			if (from === undefined) continue;
			ends.set(from, i);
			if (code[i] !== ')') continue;
			let j = from - 1;
			while (j >= 0 && /\s/.test(code[j])) j--;
			let start = j;
			while (start >= 0 && /[\w$]/.test(code[start])) start--;
			if (!CONTROL_WORDS.has(code.slice(start + 1, j + 1))) params.add(i);
		}
	}
	return { ends, params };
}

const skipSpace = (code, from) => {
	let i = from;
	while (/\s/.test(code[i] ?? '')) i++;
	return i;
};

/** Whether the line break at `at` ends an expression (no semicolon needed). */
function breaksStatement(code, at, lastSeen) {
	if ('=>(&|?:+-*/.,<'.includes(lastSeen)) return false;
	return !'.?:&|+-*/>='.includes(code[skipSpace(code, at)] ?? ';');
}

/** The body of every function in braces, and of every arrow without them. */
function functionSpans(code) {
	const { ends, params } = brackets(code);
	const bodies = new Set();
	const passed = new Set(); // by the reads of the return types
	for (const at of params) {
		const colon = skipSpace(code, at + 1);
		const next =
			code[colon] === ':'
				? bodyAfterType(code, colon + 1, ends, passed)
				: colon;
		if (next !== null && code[next] === '{') bodies.add(next);
	}
	const spans = [];
	const arrows = []; // open concise bodies, the deepest last
	let depth = 0;
	let seen = '';
	const endArrows = (level, at) => {
		while (arrows.length > 0 && arrows.at(-1).depth >= level)
			spans.push([arrows.pop().from, at]);
	};
	const arrow = (at) => {
		const body = skipSpace(code, at + 1);
		if (code[body] === '{') bodies.add(body);
		else arrows.push({ depth, from: at });
	};
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (c === '\n') {
			if (arrows.length > 0 && breaksStatement(code, i, seen))
				endArrows(depth, i);
			continue;
		}
		if (/\s/.test(c)) continue;
		if (CLOSER[c]) {
			if (bodies.has(i)) spans.push([i, ends.get(i) ?? code.length]);
			depth++;
		} else if ('})]'.includes(c)) endArrows(depth--, i);
		else if (c === ',' || c === ';') endArrows(depth, i);
		else if (c === '>' && code[i - 1] === '=') arrow(i);
		seen = c;
	}
	endArrows(0, code.length);
	return spans;
}

/** A test for "is this offset inside a function", over merged spans. */
function insideFunction(code) {
	const merged = [];
	for (const [from, to] of functionSpans(code).sort((a, b) => a[0] - b[0])) {
		const previous = merged.at(-1);
		if (previous && from <= previous[1])
			previous[1] = Math.max(previous[1], to);
		else merged.push([from, to]);
	}
	return (at) => {
		const next = firstAfter(merged, (span) => span[0], at - 1);
		return next > 0 && at < merged[next - 1][1];
	};
}

/**
 * Every module a file imports, as `{ spec, line, onDemand }`. An import is on
 * demand when nothing is loaded as the file loads: `import()`, a type-only
 * import, or a `require` inside a function.
 */
export function importsOf(source, file) {
	const { code, noComments } = splitSource(source, file);
	const lineOf = lineFinder(source);
	let inFunction = null;
	const found = [];
	for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
		for (const m of noComments.matchAll(re)) {
			// The keyword itself is inside a string.
			if (code[m.index] !== m[0][0]) continue;
			const spec = m[re === STATIC_IMPORT_RE ? 2 : 1];
			let onDemand = re === DYNAMIC_IMPORT_RE;
			if (re === STATIC_IMPORT_RE) onDemand = m[1] !== undefined;
			if (re === REQUIRE_RE) {
				inFunction ??= insideFunction(code);
				onDemand = inFunction(m.index);
			}
			const line = lineOf(m.index + m[0].lastIndexOf(spec));
			found.push({ spec, line, onDemand });
		}
	}
	return found.sort((a, b) => a.line - b.line);
}
