import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_EXTS, projectFiles } from './scan-utils.js';
import {
	analyzeSys,
	analyzeTst,
	analyzeUsr,
	analyzeAnl,
	analyzeDbg,
} from './perspectives.js';

/** Languages the scan does not read. Their code is counted, never judged. */
const UNREAD_EXTS = new Set(
	'.c .cc .cpp .cs .clj .cts .dart .ex .exs .fs .go .h .hpp .java .kt .lua .m .mts .php .pl .r .rb .rs .scala .sol .svelte .swift .vb .vue'.split(
		' ',
	),
);
/** Helper scripts: a project's language only when it has no other code. */
const SCRIPT_EXTS = new Set(['.ps1', '.sh']);

// ── public API ────────────────────────────────────────────────────────────────

/**
 * Run all 5 perspectives against a project directory.
 *
 * Options:
 *   projectDir     string  absolute or relative path to the project repo to scan
 *   graphJsonPath  string  optional absolute path to a Graphify graph.json —
 *                          forwarded to analyzeSys() so it can prefer
 *                          Graphify's own graph over dep-graph.js's own scan
 *                          when present. See scan.js's scan() for how this
 *                          is derived from projectsDir.
 *
 * Returns { perspectives, allFindings, notes, notMeasured, files }
 *   perspectives  — array of { id, name, findings[], notes? }
 *   notes         — lines about files the scan could not read ("n files
 *                   unreadable"); empty when every file was readable
 *   allFindings   — the findings across perspectives, one per problem
 *   notMeasured   — [{ ext, count }] of code in languages the scan does not read
 *   files         — the project's own files, relative to it
 */
export function scanProject({ projectDir, graphJsonPath }) {
	const root = path.resolve(projectDir);

	if (!fs.existsSync(root)) {
		const f = {
			id: 'project-not-found',
			priority: 'critical',
			title: 'Project directory not found',
			description: `Expected project at ${root}. Verify the workspace layout.`,
			skill: 'scan-review',
			agent: 'architect',
			mode: 'architecture',
		};
		return {
			perspectives: [],
			allFindings: [f],
			notes: [],
			notMeasured: [],
			files: [],
		};
	}

	const project = projectFiles(root);
	const perspectives = [
		analyzeSys(root, { graphJsonPath, project }),
		analyzeTst(root, { project }),
		analyzeUsr(root),
		analyzeAnl(root),
		analyzeDbg(root, { project }),
	];

	const notMeasured = unreadLanguages(project.files);
	const allFindings = oneFindingPerProblem(
		perspectives.flatMap((p) => p.findings),
		{
			hasPackageJson: fs.existsSync(path.join(root, 'package.json')),
			// C# tests are recognised, so missing tests can be told for C#.
			hasUnreadCode: notMeasured.some((n) => n.ext !== '.cs'),
		},
	);
	const notes = perspectives.flatMap((p) => p.notes ?? []);

	const { files } = project;

	return { perspectives, allFindings, notes, notMeasured, files };
}

// ── helpers ───────────────────────────────────────────────────────────────────

function unreadLanguages(files) {
	const counts = new Map();
	let readsSome = false;
	for (const file of files) {
		const ext = path.extname(file).toLowerCase();
		// eslint.config.mjs and friends are settings, not the project's code.
		if (/\.config\.[cm][jt]s$/.test(file)) continue;
		if (SOURCE_EXTS.has(ext)) readsSome = true;
		if (UNREAD_EXTS.has(ext) || SCRIPT_EXTS.has(ext)) {
			counts.set(ext, (counts.get(ext) ?? 0) + 1);
		}
	}
	const hasUnread = [...counts.keys()].some((ext) => UNREAD_EXTS.has(ext));
	return [...counts]
		.filter(([ext]) => UNREAD_EXTS.has(ext) || (!hasUnread && !readsSome))
		.map(([ext, count]) => ({ ext, count }))
		.sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
}

/**
 * Two perspectives can report one problem. Keep one of each, and ask for
 * nothing the project cannot have.
 */
function oneFindingPerProblem(findings, { hasPackageJson, hasUnreadCode }) {
	const noCi = findings.some((f) => f.id === 'sys-no-ci');
	const dropped = new Set([
		...(noCi ? ['anl-no-ci'] : []),
		...(hasPackageJson ? [] : ['tst-no-script']),
		...(hasUnreadCode ? ['tst-no-tests'] : []),
	]);
	return findings.filter((f) => !dropped.has(f.id));
}
