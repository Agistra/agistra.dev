#!/usr/bin/env node
/**
 * ticket-state-gate.js — hooks that keep ticket moves on `task transition`.
 *
 *   pretooluse     deny an Edit or Write that changes a ticket file's
 *                  `status:`; ask before `gh issue edit` adds or removes a
 *                  `state:` label or `az boards` changes a state; deny a
 *                  `--override` run by a subagent other than Architect.
 *   session-start  run the quick drift check and print its one line.
 *
 * Fail-open like secret-scan-gate.js: any error is no decision. It stops
 * mistakes; it is not a wall against a determined agent (a shell can still
 * rewrite a file).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { installCrashReporter, reportHookFailure } from './error-sources.js';
import { parseFrontmatter, taskIdOf } from './tasks.js';
import { resolveTasksRoot } from './memory-root.js';
import { isHubRoot, tryHubType } from './hub-type.js';
import { readJsonSafe } from '../wizard.js';

export const DRIFT_TIMEOUT_MS = 4000;

const decision = (permissionDecision, permissionDecisionReason) => ({
	hookSpecificOutput: {
		hookEventName: 'PreToolUse',
		permissionDecision,
		permissionDecisionReason,
	},
});

const USE_SCRIPT =
	"Change a ticket's state with: npm run task -- transition <project>#task_N <state>";

/** True when `filePath` is a task file under the hub's tasks folder. */
function isTicketFile(filePath, hubRoot) {
	if (!taskIdOf(filePath) || !filePath.endsWith('.md')) return false;
	if (!isHubRoot(hubRoot)) return false;
	const config = readJsonSafe(path.join(hubRoot, 'workspace.config.json'));
	const root = resolveTasksRoot(hubRoot, tryHubType(hubRoot, config).hubType);
	const rel = path.relative(root, path.resolve(hubRoot, filePath));
	return !rel.startsWith('..') && !path.isAbsolute(rel);
}

const lf = (text) => String(text ?? '').replace(/\r\n/g, '\n');

const statusOf = (content) =>
	String(parseFrontmatter(content).meta.status ?? '').replace(/["']/g, '');

/** The file's text after the call, or null when it cannot be worked out. */
function textAfter(toolName, input, before) {
	if (toolName === 'Write') return lf(input.content);
	const from = lf(input.old_string);
	if (!from || !before.includes(from)) return null;
	const to = lf(input.new_string);
	return input.replace_all
		? before.split(from).join(to)
		: before.replace(from, () => to);
}

function checkFileCall(toolName, input, hubRoot) {
	if (!input.file_path || !isTicketFile(input.file_path, hubRoot)) return null;
	// A new file is a new ticket, not a move.
	if (!fs.existsSync(input.file_path)) return null;
	const before = lf(fs.readFileSync(input.file_path, 'utf-8'));
	const after = textAfter(toolName, input, before);
	if (after === null || statusOf(before) === statusOf(after)) return null;
	return decision('deny', `This edit changes a ticket's status. ${USE_SCRIPT}`);
}

// ── Masking ──────────────────────────────────────────────────────────────────
//
// One pass, left to right, turns a command into the text the rules below read:
// a quoted string becomes one word (its spaces and separators become _, its
// quotes go), and comments, heredoc bodies and here-string bodies are removed.
// Each reader takes the position i and returns where to go on, or nothing when
// it does not apply there.

const HEREDOC_WORD = /<<-?[ \t]*\\?(['"]?)([A-Za-z_][\w.-]*)\1/y;
const HERE_STRING_OPEN = /@(['"])[ \t\r]*\n/y;

/** The index of the quote that closes the one at `open`, or -1. */
function closingQuote(text, open, powershell) {
	const quote = text[open];
	const escape = powershell ? '`' : '\\';
	// Nothing escapes in single quotes, except in Bash's $'...'.
	const escapes = quote === '"' || (!powershell && text[open - 1] === '$');
	for (let i = open + 1; i < text.length; i++) {
		if (escapes && text[i] === escape) i++;
		else if (text[i] === quote) {
			// PowerShell writes a quote inside a string by doubling it.
			if (powershell && text[i + 1] === quote) i++;
			else return i;
		}
	}
	return -1;
}

function readEscape(state, i) {
	const { text, powershell, out } = state;
	const next = text[i + 1] ?? '';
	// A continued line is one command, with either shell's mark.
	const mark = text[i] === '\\' || text[i] === '`';
	if (mark && (next === '\n' || text.startsWith('\r\n', i + 1))) {
		out.push(' ');
		return text.indexOf('\n', i) + 1;
	}
	if (text[i] !== (powershell ? '`' : '\\')) return;
	if (/[\s;&|]/.test(next)) out.push('_');
	else if (/["'\\$`]/.test(next)) out.push(text[i], next);
	else return;
	return i + 2;
}

function readQuoted(state, i) {
	const { text, powershell, out, unclosed } = state;
	const quote = text[i];
	if (quote !== '"' && quote !== "'") return;
	// A quote that never closes is an ordinary character. Looked for once, so a
	// long run of them is not searched again and again.
	const close = unclosed.has(quote) ? -1 : closingQuote(text, i, powershell);
	if (close < 0) {
		unclosed.add(quote);
		return;
	}
	out.push(text.slice(i + 1, close).replace(/[\s;&|]/g, '_'));
	return close + 1;
}

/** PowerShell's @'...'@ and <# ... #>. */
function readBlock(state, i) {
	const { text, powershell, out, unclosed } = state;
	if (!powershell) return;
	HERE_STRING_OPEN.lastIndex = i;
	const here = HERE_STRING_OPEN.exec(text);
	let close = '';
	if (here) close = `\n${here[1]}@`;
	else if (text.startsWith('<#', i)) close = '#>';
	if (!close || unclosed.has(close)) return;
	const end = text.indexOf(close, i + 2);
	if (end < 0) {
		unclosed.add(close);
		return;
	}
	out.push(here ? '_' : ' ');
	return end + close.length;
}

/** A # that starts a word opens a comment to the end of the line. */
function readComment(state, i) {
	const { text, powershell, arithmetic } = state;
	if (text[i] !== '#' || arithmetic > 0) return;
	const before = powershell ? /[\s;|&(){}]/ : /[\s;|&()]/;
	if (i > 0 && !before.test(text[i - 1])) return;
	const end = text.indexOf('\n', i);
	return end < 0 ? text.length : end;
}

/** Bash: $(( )), where << is a shift, and the start of a heredoc. */
function readRedirect(state, i) {
	const { text, powershell, out } = state;
	if (powershell) return;
	const pair = text.slice(i, i + 2);
	if (pair === '((' || (pair === '))' && state.arithmetic > 0)) {
		state.arithmetic += pair === '((' ? 1 : -1;
		out.push(pair);
		return i + 2;
	}
	if (pair !== '<<') return;
	// <<< passes a string: no body follows.
	if (text[i + 2] === '<') {
		out.push('<<<');
		return i + 3;
	}
	if (state.arithmetic > 0) return;
	HEREDOC_WORD.lastIndex = i;
	const found = HEREDOC_WORD.exec(text);
	if (!found) return;
	state.heredocs.push(found[2]);
	out.push('<<', found[2]);
	return HEREDOC_WORD.lastIndex;
}

/** Where each line that could end a heredoc is, by its trimmed text. */
function lineIndex(text) {
	const index = new Map();
	let start = 0;
	for (const line of text.split('\n')) {
		const key = line.trim();
		if (!index.has(key)) index.set(key, []);
		index.get(key).push({ start, end: start + line.length });
		start += line.length + 1;
	}
	return index;
}

/** The first of `lines` (in order) that starts at `from` or later. */
function firstFrom(lines, from) {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (lines[middle].start < from) low = middle + 1;
		else high = middle;
	}
	return lines[low];
}

/** At the line break after a heredoc's first line, its body is dropped. */
function readBodies(state, i) {
	const { text, out, heredocs } = state;
	if (text[i] !== '\n' || heredocs.length === 0) return;
	state.lines ??= lineIndex(text);
	let at = i + 1;
	for (const word of heredocs.splice(0)) {
		// A heredoc with no end line is read as ordinary text.
		const end = firstFrom(state.lines.get(word) ?? [], at);
		if (end) at = end.end + 1;
	}
	out.push('\n');
	return at;
}

const READERS = [
	readEscape,
	readBlock,
	readQuoted,
	readComment,
	readRedirect,
	readBodies,
];

function maskCommand(text, powershell) {
	const state = {
		text,
		powershell,
		out: [],
		unclosed: new Set(),
		heredocs: [],
		arithmetic: 0,
		lines: null,
	};
	let i = 0;
	while (i < text.length) {
		let next;
		for (const read of READERS) {
			next = read(state, i);
			if (next !== undefined) break;
		}
		if (next === undefined) {
			state.out.push(text[i]);
			next = i + 1;
		}
		i = next;
	}
	return state.out.join('');
}

// ── Rules ────────────────────────────────────────────────────────────────────

/**
 * True when the patterns are found one after the other. Each search starts
 * where the last one ended, so a long command is not read over and over.
 */
function inOrder(text, ...patterns) {
	let from = 0;
	return patterns.every((pattern) => {
		const search = new RegExp(pattern.source, 'g');
		search.lastIndex = from;
		const found = search.test(text);
		from = search.lastIndex;
		return found;
	});
}

// The commands that take an override: `task transition`, `npm run advance`, and
// `dispatch --advance` run through npm or index.js.
const OVERRIDE = /\s--override\b/;
const DISPATCH = /(\bindex\.js|\brun)\s+dispatch\b/;
const overridesMove = (text) =>
	inOrder(
		text,
		/\btask\s+(--\s|(?=transition\b))|task-cli\.js/,
		/\btransition\b/,
		OVERRIDE,
	) ||
	inOrder(text, /\bnpm(\.cmd)?\s+run\s+(-\S+\s+)*advance\b/, OVERRIDE) ||
	(inOrder(text, DISPATCH, OVERRIDE) &&
		inOrder(text, DISPATCH, /\s--advance\b/));

// Each value is matched whole, so a long word is read once.
const LABEL_VALUE = /--(?:add|remove)-label(?:\s+|=)([^\s;|&]*)/g;
const AZ_STATE = /\s--state(\s|=)|System\.State[\s_]*=/i;

const changesTrackerState = (part) =>
	(/\bgh(\.exe)?\s+issue\s+edit\b/.test(part) &&
		[...part.matchAll(LABEL_VALUE)].some((m) => m[1].includes('state:'))) ||
	(/\baz(\.cmd)?\s+boards\s+work-item\s+update\b/.test(part) &&
		AZ_STATE.test(part));

/**
 * A command handed to another shell as text (`bash -c "..."`) is quoted text
 * here, so it is not read.
 */
function checkCommand(command, tool, { agent_id: id, agent_type: type }) {
	const text = maskCommand(String(command ?? ''), tool === 'PowerShell');
	if (id && type && type.toLowerCase() !== 'architect' && overridesMove(text)) {
		return decision(
			'deny',
			'Only the Architect or the team lead may override a ticket move.',
		);
	}
	if (text.split(/\r?\n|;|&&|\|/).some(changesTrackerState)) {
		return decision(
			'ask',
			`This changes a ticket's state on the tracker only. ${USE_SCRIPT}`,
		);
	}
	return null;
}

/**
 * @param {object} hookInput  Claude Code PreToolUse hook input.
 * @param {string} hubRoot
 * @returns {object|null} the deny or ask payload, or null for no decision
 */
export function decidePreToolUse(hookInput, hubRoot) {
	const tool = hookInput?.tool_name;
	const input = hookInput?.tool_input ?? {};
	if (tool === 'Edit' || tool === 'Write') {
		return checkFileCall(tool, input, hubRoot);
	}
	if (tool === 'Bash' || tool === 'PowerShell') {
		return checkCommand(input.command, tool, hookInput);
	}
	return null;
}

/** The drift check in its own process, stopped after a short time limit. */
function driftLine(hubRoot) {
	const script = fileURLToPath(new URL('./ticket-drift.js', import.meta.url));
	const run = spawnSync(
		process.execPath,
		[script, '--quick', '--hub-root', hubRoot],
		{
			encoding: 'utf-8',
			timeout: DRIFT_TIMEOUT_MS,
			stdio: ['ignore', 'pipe', 'ignore'],
			windowsHide: true,
		},
	);
	return run.status === 0 ? run.stdout : '';
}

if (
	process.argv[1] &&
	fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
	installCrashReporter({ source: 'hook' });
	try {
		const hubRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
		if (process.argv[2] === 'session-start') {
			process.stdout.write(driftLine(hubRoot));
		} else {
			const out = decidePreToolUse(
				JSON.parse(fs.readFileSync(0, 'utf-8')),
				hubRoot,
			);
			if (out) process.stdout.write(JSON.stringify(out));
		}
	} catch (err) {
		process.stderr.write(
			`ticket-state-gate: gate error (failing open): ${err.message}\n`,
		);
		reportHookFailure('hook-ticket-state-gate', err);
	}
}
