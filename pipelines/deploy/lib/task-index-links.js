/**
 * Task link lines in project hub notes and in the done/dropped index notes.
 *
 * One definition of "this list line links this task", shared by the task CLI
 * (tasks.js), the migration backfill, vault-index and the index check, so they
 * cannot drift apart. No imports: this module must stay cycle-free.
 */

const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const WIKILINK_RE = /\[\[([^\]\n]*)\]\]/g;

/**
 * Basename (no `.md`) a wikilink inner text resolves to: drops `|alias`,
 * `#heading` / `^block` and any folder path.
 *
 * @param {string} inner  text between `[[` and `]]`
 * @returns {string}
 */
export function wikilinkBasename(inner) {
	let target = inner.split('|')[0];
	target = target.split('#')[0].split('^')[0].trim();
	target = target.replace(/\\/g, '/').split('/').pop();
	return target.replace(/\.md$/i, '').trim();
}

/**
 * Basename of the task a list line links, or null. A line counts only when it
 * is a list item holding exactly one wikilink; trailing text (`(done)`,
 * `(closed, PR #1 merged)`) is allowed.
 *
 * @param {string} line
 * @returns {string | null}
 */
export function listLineTaskBasename(line) {
	if (!LIST_ITEM_RE.test(line)) return null;
	const links = [...line.matchAll(WIKILINK_RE)];
	if (links.length !== 1) return null;
	return wikilinkBasename(links[0][1]) || null;
}

/** True when `line` is a list line whose only wikilink resolves to the task. */
export function lineLinksTask(line, taskBasename) {
	const found = listLineTaskBasename(line);
	return found !== null && found.toLowerCase() === taskBasename.toLowerCase();
}

/** True when any line of `content` links the task. */
export function contentLinksTask(content, taskBasename) {
	return content.split(/\r?\n/).some((l) => lineLinksTask(l, taskBasename));
}

/**
 * Drop every list line linking the task.
 *
 * @returns {{ content: string, removed: number }}
 */
export function removeTaskLinks(content, taskBasename) {
	const lines = content.split('\n');
	const kept = lines.filter(
		(l) => !lineLinksTask(l.replace(/\r$/, ''), taskBasename),
	);
	return { content: kept.join('\n'), removed: lines.length - kept.length };
}

/**
 * Rename the task in every list line linking it, keeping each line's place,
 * alias, anchor and trailing text. No line is dropped, even when the new name
 * is then linked twice.
 */
export function renameTaskLinks(content, oldBasename, newBasename) {
	const lines = content.split('\n').map((line) => {
		if (!lineLinksTask(line.replace(/\r$/, ''), oldBasename)) return line;
		return line.replace(/\[\[[^\]|#^\n]*/, () => `[[${newBasename}`);
	});
	return lines.join('\n');
}

/**
 * Link a done/dropped list note from the project note: `- [[<listName>]]` under
 * `## Subfolders`. Insert only: no other byte changes. "Already linked" is what
 * `vault:index` checks, so the two never add a second link.
 */
export function addListLink(content, listName) {
	if (content.includes(`[[${listName}]]`)) return content;
	const eol = content.includes('\r\n') ? '\r\n' : '\n';
	const link = `- [[${listName}]]${eol}`;
	// Each line keeps its own ending.
	const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const heading = lines.findIndex((l) => /^##\s+Subfolders\s*$/.test(l));
	let at = lines.length;
	if (heading !== -1) {
		const next = lines.findIndex((l, i) => i > heading && /^##\s/.test(l));
		if (next !== -1) at = next;
		while (lines[at - 1].trim() === '') at--;
	}
	const before = lines.slice(0, at).join('');
	const after = lines.slice(at).join('');
	const end = before === '' || before.endsWith('\n') ? '' : eol;
	const blank = /(^|\n)[ \t]*\r?\n$/.test(before + end) ? '' : eol;
	if (heading === -1) {
		const gap = before === '' ? '' : blank;
		return `${before}${end}${gap}## Subfolders${eol}${eol}${link}`;
	}
	const gap = LIST_ITEM_RE.test(lines[at - 1]) ? '' : blank;
	return `${before}${end}${gap}${link}${after}`;
}

/**
 * The number in a `task_<n>_...` basename, or null for any other name.
 *
 * @param {string} basename
 * @returns {number | null}
 */
export function taskNumber(basename) {
	const m = /^task_(\d+)(?:_|$)/.exec(basename);
	return m ? Number(m[1]) : null;
}

/** Sort order for task basenames: by task number (2 before 10), then by text. */
export function compareTaskBasenames(a, b) {
	const na = taskNumber(a);
	const nb = taskNumber(b);
	if (na !== null && nb !== null && na !== nb) return na - nb;
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Index in `lines` (a section spanning `from` up to `to`, exclusive) before
 * which a new task link belongs so the task list stays in numeric task order:
 * the first existing task link with a higher number. -1 when the task is not a
 * `task_<n>` note or no higher-numbered link exists, meaning "append".
 */
export function numericInsertIndex(lines, from, to, taskBasename) {
	const n = taskNumber(taskBasename);
	if (n === null) return -1;
	for (let i = from; i < to; i++) {
		const existing = listLineTaskBasename(lines[i].replace(/\r$/, ''));
		const m = existing === null ? null : taskNumber(existing);
		if (m !== null && m > n) return i;
	}
	return -1;
}

/**
 * Add `- [[task]]` under `## <section>` (heading created at the end when
 * missing). A `task_<n>` link goes in numeric task order among the task links
 * already there; existing lines are never reordered. Returns the content
 * unchanged when the task is already linked.
 */
export function addTaskLink(content, taskBasename, section) {
	if (contentLinksTask(content, taskBasename)) return content;
	const linkLine = `- [[${taskBasename}]]`;
	const headingRe = new RegExp(`^##\\s+${section}\\s*$`);
	const lines = content.replace(/\s+$/, '').split('\n');
	const h = lines.findIndex((l) => headingRe.test(l.replace(/\r$/, '')));
	if (h === -1) {
		return `${lines.join('\n')}\n\n## ${section}\n\n${linkLine}\n`;
	}
	let end = lines.findIndex((l, i) => i > h && /^##\s/.test(l));
	if (end === -1) end = lines.length;
	const at = numericInsertIndex(lines, h + 1, end, taskBasename);
	if (at !== -1) {
		lines.splice(at, 0, linkLine);
		return `${lines.join('\n')}\n`;
	}
	const before = lines.slice(0, end);
	const after = lines.slice(end);
	while (before.length && before[before.length - 1].trim() === '') before.pop();
	const last = before[before.length - 1] ?? '';
	const sep = LIST_ITEM_RE.test(last) ? [] : [''];
	const out = [...before, ...sep, linkLine];
	if (after.length) out.push('', ...after);
	return `${out.join('\n')}\n`;
}

/**
 * List-line task links in a note: `[{ basename, line }]` for every list line
 * that links exactly one `task_<n>_...` note.
 */
export function taskLinksIn(content) {
	const out = [];
	for (const raw of content.split(/\r?\n/)) {
		const b = listLineTaskBasename(raw);
		if (b && /^task_(?:ado-)?\d+_/.test(b))
			out.push({ basename: b, line: raw });
	}
	return out;
}
