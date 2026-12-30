/**
 * scan-findings.js - the one findings document a scan keeps per project.
 *
 * `npm run scan` writes it, `npm run task -- from-scan` makes tickets from it.
 * The document is its own record: each finding's number, last count and
 * "ignored" mark are read back from it, so there is no side file. Everything
 * from the `## Notes` heading on belongs to the user and is kept byte for byte;
 * everything above it is rewritten. A document this module cannot read is
 * never rewritten.
 *
 * Also here: the tickets that already belong to a finding, and the removal of
 * the two files older scans wrote (the score page and health.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { TASK_STATE_TOKENS, parseFrontmatter } from './tasks.js';
import { projectDocsDir, taskDirContext } from './vault-layout.js';

const PRIORITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_PLACES = 5;

/** Finding ids older scans used for a problem that is now reported once. */
const EARLIER_IDS = {
	'sys-no-ci': ['anl-no-ci'],
	'tst-no-tests': ['anl-no-tests'],
	'anl-ci-no-test-step': ['anl-tests-not-in-ci'],
};

/** Ids of checks the scan no longer runs. */
const RETIRED_IDS =
	/^(sys-large-files|sys-high-coupling|sys-overloaded-dirs|tst-low-coverage|usr-readme-thin|usr-no-description|anl-high-fix-rate|anl-uncommitted|anl-vague-commits|anl-tests-not-in-ci|dbg-console-logs|dbg-no-observable-output|ctx-large-profile-.+|ctx-high-skill-count-.+)$/;
const NO_LONGER = 'no longer checked';

const MARKER = /^<!-- agistra-scan-findings next=(\d+) -->$/;

export class FindingsDocError extends Error {}

/** Where a project's findings document lives, given its task folder. */
export function findingsDocPath(projectsDir, projectName) {
	const { noteDir } = taskDirContext(projectsDir);
	return noteDir === projectsDir
		? path.join(projectsDir, 'docs', 'scan-findings.md')
		: path.join(projectDocsDir(noteDir), `${projectName}-scan.md`);
}

// ── Reading ─────────────────────────────────────────────────────────────────

const FIELDS = {
	Id: 'id',
	Priority: 'priority',
	About: 'about',
	Count: 'count',
	Places: 'places',
	'May be covered by': 'coveredBy',
	'Looked for': 'lookedFor',
	Ticket: 'ticket',
	Ignored: 'ignored',
};

/** Lines of the generated part that carry nothing to read back. */
const FIXED_LINES = [
	/^$/,
	/^# .+ scan findings$/,
	/^Written by `npm run scan`\./,
	/^To make tickets: /,
	/^## (Findings|Not measured)$/,
	/^No findings\.$/,
];

function emptyEntry(number, title) {
	return {
		number,
		title,
		id: null,
		priority: 'medium',
		about: '',
		count: null,
		last: null,
		places: [],
		lookedFor: null,
		coveredBy: null,
		retired: false,
		ignored: false,
	};
}

/** `text` as a Markdown code span, whatever backticks it holds. */
export function codeSpan(text) {
	const longest = Math.max(
		0,
		...(text.match(/`+/g) ?? []).map((run) => run.length),
	);
	const fence = '`'.repeat(longest + 1);
	const pad = /^[` ]|[` ]$/.test(text) ? ' ' : '';
	return `${fence}${pad}${text}${pad}${fence}`;
}

const CODE_SPAN_RE = /(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g;

const spanTexts = (value) =>
	[...value.matchAll(CODE_SPAN_RE)].map(([, , text]) =>
		/^ [\s\S]* $/.test(text) ? text.slice(1, -1) : text,
	);

/** Put one `- Field: value` line into an entry; false when it is not valid. */
function readField(entry, field, value) {
	const key = FIELDS[field];
	if (key === 'count') {
		const m = value.match(
			/^(\d+|no longer checked) \(last scan: (\d+|none)\)$/,
		);
		if (!m) return false;
		entry.retired = m[1] === NO_LONGER;
		entry.count = entry.retired ? 0 : Number(m[1]);
		entry.last = m[2] === 'none' ? null : Number(m[2]);
	} else if (key === 'places') {
		entry.places = spanTexts(value);
	} else if (key === 'ignored') {
		entry.ignored = value === 'yes';
		return value === 'yes';
	} else if (key !== 'ticket') {
		entry[key] = value;
	}
	return true;
}

function parseHead(lines) {
	const marker = lines[0]?.trimEnd().match(MARKER);
	if (!marker)
		throw new FindingsDocError('it does not start as a scan wrote it');
	const doc = { next: Number(marker[1]), entries: [], notMeasured: [] };
	let entry = null;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i].trimEnd();
		const heading = line.match(/^### (\d+)\. (.+)$/);
		const field = line.match(/^- ([A-Z][A-Za-z ]+): (.*)$/);
		const unread = line.match(/^- `([^`]+)`: (\d+) files?$/);
		if (heading) {
			entry = emptyEntry(Number(heading[1]), heading[2]);
			doc.entries.push(entry);
		} else if (unread) {
			doc.notMeasured.push({ ext: unread[1], count: Number(unread[2]) });
		} else if (FIXED_LINES.some((re) => re.test(line))) {
			if (line.startsWith('## ')) entry = null;
		} else if (
			!entry ||
			!field ||
			!Object.hasOwn(FIELDS, field[1]) ||
			!readField(entry, field[1], field[2])
		) {
			throw new FindingsDocError(`line ${i + 1} is not one a scan writes`);
		}
	}
	const numbers = new Set(doc.entries.map((e) => e.number));
	const ids = new Set(doc.entries.map((e) => e.id));
	if (
		doc.entries.some((e) => !e.id || e.count === null) ||
		numbers.size !== doc.entries.length ||
		ids.size !== doc.entries.length
	) {
		throw new FindingsDocError('a finding is incomplete or listed twice');
	}
	doc.next = Math.max(doc.next, ...doc.entries.map((e) => e.number + 1));
	return doc;
}

/**
 * The document at `file`, or null when there is none. Throws FindingsDocError
 * when it cannot be read back.
 */
export function readFindingsDoc(file, fsMod = fs) {
	let bytes;
	try {
		bytes = fsMod.readFileSync(file);
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw new FindingsDocError(err.message);
	}
	// latin1 maps one byte to one character, so the index is a byte offset.
	const at = bytes.toString('latin1').search(/^## Notes[ \t]*\r?$/m);
	if (at === -1) throw new FindingsDocError('it has no "## Notes" heading');
	let head = bytes.subarray(0, at).toString('utf8');
	// Writing it back would turn a byte that is not UTF-8 into another one.
	if (!Buffer.from(head).equals(bytes.subarray(0, at))) {
		throw new FindingsDocError('it is not valid UTF-8 above "## Notes"');
	}
	const bom = head.startsWith('\uFEFF');
	if (bom) head = head.slice(1);
	return {
		...parseHead(head.split(/\r?\n/)),
		bom,
		eol: head.includes('\r\n') ? '\r\n' : '\n',
		notes: bytes.subarray(at),
	};
}

// ── Merging a scan into it ──────────────────────────────────────────────────

const oneLine = (text) =>
	String(text ?? '')
		.replace(/\s+/g, ' ')
		.trim();

/** A title that stays true when the count changes. */
const stableTitle = (title) => oneLine(title).replace(/ \d+ /, ' ');

function seen(finding) {
	return {
		id: finding.id,
		title: stableTitle(finding.title),
		priority: finding.priority,
		about: oneLine(finding.description).replaceAll('\\', '/'),
		count: finding.count ?? 1,
		// A control character is escaped: a place takes one line.
		places: (finding.places ?? [])
			.slice(0, MAX_PLACES)
			.map((p) =>
				p.replace(/[\p{Cc}\u2028\u2029]/gu, (c) =>
					JSON.stringify(c).slice(1, -1),
				),
			),
		coveredBy: finding.coveredBy?.map((n) => `#${n}`).join(', ') ?? null,
		retired: false,
		lookedFor: finding.lookedFor ? oneLine(finding.lookedFor) : null,
	};
}

/** A finding the scan did not report this time. */
function unseen(old) {
	const gone = { ...old, count: 0, places: [], coveredBy: null };
	if (!RETIRED_IDS.test(old.id)) return { ...gone, last: old.count };
	// The last real count stays beside "no longer checked".
	return { ...gone, retired: true, last: old.retired ? old.last : old.count };
}

/**
 * Whether the user ignored the same problem under an id that is now part of
 * `id`. Carried over once, on the scan that first retires that id.
 */
function ignoredEarlier(previous, id) {
	return (previous?.entries ?? []).some(
		(e) => e.ignored && !e.retired && EARLIER_IDS[id]?.includes(e.id),
	);
}

/**
 * The document after a scan. A finding keeps its number for good: one that is
 * gone stays listed with a count of 0, and a new one takes the next number.
 * One whose check was removed stays only while it has a ticket or is ignored
 * (see writeFindingsDoc).
 */
export function mergeFindings(previous, findings, notMeasured) {
	const byId = new Map(findings.map((f) => [f.id, f]));
	const entries = (previous?.entries ?? []).map((old) => {
		const now = byId.get(old.id);
		byId.delete(old.id);
		if (!now) return unseen(old);
		const ignored = old.ignored || ignoredEarlier(previous, old.id);
		return { ...old, ...seen(now), last: old.count, ignored };
	});
	let next = previous?.next ?? 1;
	const added = [...byId.values()].sort(
		(a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority],
	);
	for (const f of added) {
		const ignored = ignoredEarlier(previous, f.id);
		entries.push({ number: next++, ...seen(f), last: null, ignored });
	}
	entries.sort((a, b) => a.number - b.number);
	return {
		eol: '\n',
		bom: false,
		notes: null,
		...previous,
		next,
		entries,
		notMeasured,
	};
}

// ── Tickets ─────────────────────────────────────────────────────────────────

function ticketState(meta, dir, name) {
	if (meta.status) return meta.status;
	if (dir === 'dropped') return 'dropped';
	const token = TASK_STATE_TOKENS.find((t) =>
		new RegExp(`^task_\\d+_${t}_`).test(name),
	);
	if (dir === 'done' || token === 'done') return 'closed';
	return token ?? 'no status';
}

/** Every task file in the project's task folder that names a finding. */
function findingTickets(projectDir, fsMod) {
	const tickets = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = fsMod.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			const id = entry.name.match(/^(task_\d+)_.*\.md$/)?.[1];
			if (!id) continue;
			const { meta } = parseFrontmatter(
				fsMod.readFileSync(full, 'utf-8').replace(/^\uFEFF/, ''),
			);
			if (!meta['finding-id']) continue;
			tickets.push({
				id,
				findingId: meta['finding-id'],
				state: ticketState(meta, path.basename(dir), entry.name),
				path: full,
			});
		}
	};
	walk(projectDir);
	return tickets.sort((a, b) =>
		a.id.localeCompare(b.id, 'en', { numeric: true }),
	);
}

/** Map of finding number to its tickets. */
export function ticketsByNumber(doc, projectDir, fsMod = fs) {
	const tickets = findingTickets(projectDir, fsMod);
	return new Map(
		doc.entries.map((e) => {
			const ids = [e.id, ...(EARLIER_IDS[e.id] ?? [])];
			return [e.number, tickets.filter((t) => ids.includes(t.findingId))];
		}),
	);
}

export const ticketText = (tickets) =>
	tickets.length === 0
		? 'none'
		: tickets.map((t) => `${t.id} (${t.state})`).join(', ');

// ── Writing ─────────────────────────────────────────────────────────────────

export const filesText = (n) => `${n} file${n === 1 ? '' : 's'}`;

function entryLines(e, tickets) {
	return [
		`### ${e.number}. ${e.title}`,
		'',
		`- Id: ${e.id}`,
		`- Priority: ${e.priority}`,
		`- About: ${e.about}`,
		`- Count: ${e.retired ? NO_LONGER : e.count} (last scan: ${e.last ?? 'none'})`,
		...(e.places.length > 0
			? [`- Places: ${e.places.map(codeSpan).join(', ')}`]
			: []),
		...(e.lookedFor ? [`- Looked for: ${e.lookedFor}`] : []),
		...(e.coveredBy ? [`- May be covered by: ${e.coveredBy}`] : []),
		`- Ticket: ${ticketText(tickets)}`,
		...(e.ignored ? ['- Ignored: yes'] : []),
		'',
	];
}

/** New and grown findings first, then unchanged, then ticketed or ignored. */
function rank(entry, tickets) {
	if (entry.ignored || tickets.length > 0) return 2;
	return entry.last === null || entry.count > entry.last ? 0 : 1;
}

/** The entries the document keeps, in the order it shows them. */
function shownEntries(entries, tickets) {
	const ranked = (e) => rank(e, tickets.get(e.number));
	return entries
		.filter((e) => !e.retired || ranked(e) === 2)
		.sort((a, b) => ranked(a) - ranked(b) || a.number - b.number);
}

export function writeFindingsDoc(
	file,
	doc,
	{ projectName, projectDir, fsMod = fs },
) {
	const tickets = ticketsByNumber(doc, projectDir, fsMod);
	const entries = shownEntries(doc.entries, tickets);
	const command = /\s/.test(projectName) ? `"${projectName}"` : projectName;
	const lines = [
		`<!-- agistra-scan-findings next=${doc.next} -->`,
		`# ${projectName} scan findings`,
		'',
		'Written by `npm run scan`. Keep your own text under `## Notes`; everything above it is rewritten.',
		`To make tickets: \`npm run task -- from-scan ${command}\``,
		'',
		'## Findings',
		'',
		...(entries.length === 0 ? ['No findings.', ''] : []),
		...entries.flatMap((e) => entryLines(e, tickets.get(e.number))),
		...(doc.notMeasured.length > 0
			? [
					'## Not measured',
					'',
					...doc.notMeasured.map(
						(n) => `- \`${n.ext}\`: ${filesText(n.count)}`,
					),
					'',
				]
			: []),
	];
	const head = `${doc.bom ? '\uFEFF' : ''}${lines.join(doc.eol)}${doc.eol}`;
	const notes = doc.notes ?? Buffer.from(`## Notes${doc.eol}`);
	fsMod.mkdirSync(path.dirname(file), { recursive: true });
	fsMod.writeFileSync(file, Buffer.concat([Buffer.from(head), notes]));
}

// ── Files older scans wrote ─────────────────────────────────────────────────

/** Every finding title an earlier scan could write. */
const OLD_TITLES = [
	'Add CI/CD pipeline',
	'Add package\\.json description',
	'Add test script to package\\.json',
	'Add tsconfig\\.json',
	'CI pipeline is missing a test-run step',
	'Create README\\.md',
	'Create test suite',
	'Expand README',
	'High bug-fix rate in recent commits',
	'High proportion of vague commit messages',
	'Increase test coverage',
	'No test suite found',
	'Project directory not found',
	'Tests exist but are not run in CI',
	'Add observable failure output to \\d+ module\\(s\\)',
	'Break \\d+ dependency cycle\\(s\\)',
	'Commit \\d+ uncommitted change\\(s\\)',
	'Fix \\d+ silent error swallow\\(s\\)',
	"Reduce [^|]+'s merged skill count \\(\\d+\\)",
	"Reduce [^|]+'s profile size \\(\\d+ lines\\)",
	'Reduce fan-out in \\d+ module\\(s\\)',
	'Refactor \\d+ oversized file\\(s\\)',
	'Remove \\d+ console\\.log statement\\(s\\)',
	'Remove \\d+ type-safety escape\\(s\\)',
	'Resolve \\d+ TODO/FIXME comment\\(s\\)',
	'Split \\d+ overloaded director\\(ies\\)',
].join('|');
const ISSUE_ROW = new RegExp(
	`^\\| (?:CRITICAL|HIGH|MEDIUM|LOW) \\| (?:${OLD_TITLES}) \\|$`,
);
const TASK_ROW = new RegExp(
	`^\\| \\[(task_\\d+)\\]\\(\\1_todo_([a-z0-9-]+)\\.md\\) \\| (${OLD_TITLES}) \\|$`,
);

/** A task row, with the file name the old scan made from that title. */
function isTaskRow(line) {
	const [, , slug, title] = line.match(TASK_ROW) ?? [];
	return (
		title !== undefined &&
		slug ===
			title
				.toLowerCase()
				.replace(/[^a-z0-9\s]/g, '')
				.trim()
				.split(/\s+/)
				.slice(0, 4)
				.join('-')
	);
}

/** Every other line the old score page could hold. */
const SCORE_PAGE_LINES = [
	/^$/,
	/^# .+ — Project Scan$/,
	/^## (Perspective Scores|Issues Found|Tasks)$/,
	/^```$/,
	/^─+$/,
	/^ +(?:[A-Z]{3} +\S+|Overall) +[█░]{10} {2}\d\.\d\d(?: [▲▼]\d\.\d\d| →)?(?: ← lowest)?$/,
	/^> Note: \d+ files? unreadable \(.+\); the (?:System|Test|User|Analytics|Debug|Context) scan may be missing findings$/,
	/^No issues found — project looks healthy\.$/,
	/^\| Priority \| Issue \|$/,
	/^\|-+\|-+\|$/,
	/^\| Task \| Description \|$/,
	/^\| — \| All issues already have task files — nothing new to create\. \|$/,
];

/** One line a scan could not have written, and the page is kept. */
function isScorePage(text) {
	const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
	return (
		/^# .+ — Project Scan$/.test(lines[0]) &&
		lines.includes('## Perspective Scores') &&
		lines.every(
			(line) =>
				SCORE_PAGE_LINES.some((re) => re.test(line)) ||
				ISSUE_ROW.test(line) ||
				isTaskRow(line),
		)
	);
}

function isHealthFile(text) {
	try {
		const health = JSON.parse(text);
		const keys = Object.keys(health).sort().join();
		return (
			keys === 'history,overall,perspectives,project,scannedAt' &&
			Object.values(health.perspectives).every(
				(p) => Object.keys(p).sort().join() === 'score,trend',
			)
		);
	} catch {
		return false;
	}
}

function removeWhen(file, isOurs, fsMod) {
	let text;
	try {
		text = fsMod.readFileSync(file, 'utf-8');
	} catch {
		return false;
	}
	if (!isOurs(text)) return false;
	fsMod.unlinkSync(file);
	return true;
}

function holdsReadme(dir, fsMod) {
	return fsMod
		.readdirSync(dir, { withFileTypes: true })
		.some((e) =>
			e.isDirectory()
				? holdsReadme(path.join(dir, e.name), fsMod)
				: e.name.toLowerCase() === 'readme.md',
		);
}

/** Drop the project note's link to a score page that was just removed. */
function unlinkScorePage(projectsDir, fsMod) {
	const { project, noteDir } = taskDirContext(projectsDir);
	if (noteDir === projectsDir) return;
	const note = path.join(noteDir, `${project}.md`);
	let text;
	try {
		text = fsMod.readFileSync(note, 'utf-8');
	} catch {
		return;
	}
	const qualified = `Projects/${project}/${path.basename(projectsDir)}/README`;
	const gone = [`- [[${qualified}]]`];
	// A bare link may mean another README.md of the user's own in this project.
	if (!holdsReadme(noteDir, fsMod)) gone.push('- [[README]]');
	const kept = text
		.split('\n')
		.filter((line) => !gone.includes(line.trimEnd()))
		.join('\n');
	if (kept !== text) fsMod.writeFileSync(note, kept, 'utf-8');
}

/** Remove the score page and health.json, only when a scan wrote them. */
export function removeOldScanFiles(projectsDir, fsMod = fs) {
	removeWhen(path.join(projectsDir, 'health.json'), isHealthFile, fsMod);
	if (removeWhen(path.join(projectsDir, 'README.md'), isScorePage, fsMod)) {
		unlinkScorePage(projectsDir, fsMod);
	}
}
