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
 * Add `- [[task]]` under `## <section>` (heading created at the end when
 * missing). Returns the content unchanged when the task is already linked.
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
		if (b && /^task_\d+_/.test(b)) out.push({ basename: b, line: raw });
	}
	return out;
}
