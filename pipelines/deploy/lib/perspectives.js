import fs from 'node:fs';
import path from 'node:path';
import { isTestFile, codeFiles, projectFiles } from './scan-utils.js';
import {
	buildImportGraph,
	buildGraphFromGraphifyJson,
	detectCycles,
	resolveRelative,
} from './dep-graph.js';
import {
	splitSource,
	silentCatchLines,
	todoNotes,
	unexplainedExceptionLines,
	importsOf,
} from './scan-source.js';

// ── places ────────────────────────────────────────────────────────────────────

const toPosix = (file) => file.replaceAll('\\', '/');

// ── load-time imports ─────────────────────────────────────────────────────────

const moduleName = (file) => {
	const parts = file.replace(/\.[^./]+$/, '').split('/');
	if (parts.length > 1 && parts.at(-1) === 'index') parts.pop();
	return parts.at(-1);
};

/**
 * The imports in `from` that lead to `to`. For an import that is not a relative
 * path (a Graphify edge through a path alias), the ones that name the module.
 */
function importsBetween(root, from, to) {
	let imports;
	try {
		imports = importsOf(fs.readFileSync(path.join(root, from), 'utf-8'), from);
	} catch {
		return [];
	}
	const resolved = imports.filter(
		(i) => resolveRelative(i.spec, path.join(root, from), root) === to,
	);
	if (resolved.length > 0) return resolved;
	return imports.filter(
		(i) => !i.spec.startsWith('.') && moduleName(i.spec) === moduleName(to),
	);
}

/** The line of `from` that imports `to` as it loads; 1 when it cannot be told. */
function importPlace(root, from, to) {
	const line = importsBetween(root, from, to).find((i) => !i.onDemand)?.line;
	return `${toPosix(from)}:${line ?? 1}`;
}

/**
 * The imports that run as a module loads, between the project's own files. A
 * Graphify graph is preferred; an edge it holds only because of an on-demand
 * import is taken out.
 */
function loadTimeGraph(root, project, graphJsonPath) {
	const fromGraphify = fs.existsSync(graphJsonPath)
		? buildGraphFromGraphifyJson(graphJsonPath)
		: null;
	if (!fromGraphify) {
		return buildImportGraph(root, {
			files: codeFiles(project).filter((f) => !f.endsWith('.py')),
			specifiersOf: (source, file) =>
				importsOf(source, file)
					.filter((i) => !i.onDemand)
					.map((i) => i.spec),
		});
	}
	const graph = new Map();
	for (const [from, deps] of fromGraphify) {
		if (project.skipped(from)) continue;
		const kept = [...deps].filter((to) => {
			if (project.skipped(to)) return false;
			const imports = importsBetween(root, from, to);
			return imports.length === 0 || imports.some((i) => !i.onDemand);
		});
		graph.set(from, new Set(kept));
	}
	return graph;
}

// ── unreadable files ──────────────────────────────────────────────────────────
//
// A file that exists but cannot be read or parsed must not make a scan look
// clean. Each analyzer counts such files and, only when there are any, adds a
// `notes` line to its result. A file that is simply absent is normal and is
// not counted. A project with no failures gets the same result as before.

function unreadableTracker(root) {
	const files = [];
	const misread = [];
	const relative = (file) => path.relative(root, file) || file;
	const note = (list, what, name) => {
		const shown = list.slice(0, 3).join(', ');
		const more = list.length > 3 ? `, +${list.length - 3} more` : '';
		return `${list.length} file${list.length === 1 ? '' : 's'} ${what} (${shown}${more}); the ${name} scan may be missing findings`;
	};
	return {
		/** A file that ended inside a comment, template or tag. */
		misread(file) {
			misread.push(relative(file));
		},
		/** Record a read or parse failure; an absent file is not a failure. */
		miss(file, err) {
			if (err?.code === 'ENOENT') return;
			files.push(relative(file));
		},
		/** The result, with a `notes` line for each kind of file it lost. */
		finish(result) {
			const notes = [
				...(files.length ? [note(files, 'unreadable', result.name)] : []),
				...(misread.length
					? [note(misread, 'possibly misread', result.name)]
					: []),
			];
			return notes.length > 0 ? { ...result, notes } : result;
		},
	};
}

// ── SYS: System / Architecture ────────────────────────────────────────────────
//
// Dependency-graph source: when the project has already run Graphify
// (`.graphify/<project>/graphify-out/graph.json` exists under the hub root),
// that real, richer import graph is preferred over dep-graph.js's own scan.
// Graphify is optional and derived, so its absence is never an error.

export function analyzeSys(
	root,
	{ graphJsonPath, project = projectFiles(root) } = {},
) {
	const findings = [];

	const graph = loadTimeGraph(
		root,
		project,
		graphJsonPath ?? path.join(root, 'graphify', 'graphify-out', 'graph.json'),
	);
	const cycles = detectCycles(graph);
	const modulesInCycles = new Set(cycles.flat());
	if (cycles.length > 0) {
		findings.push({
			id: 'sys-dependency-cycles',
			count: cycles.length,
			places: cycles.map((c) => importPlace(root, c[0], c[1] ?? c[0])),
			priority: cycles.length > 3 ? 'high' : 'medium',
			title: `Break ${cycles.length} dependency cycle(s)`,
			description: `${cycles.length} load-time import cycle(s) found across ${modulesInCycles.size} module(s). Top: ${cycles
				.slice(0, 2)
				.map((c) => c.join(' -> '))
				.join(' | ')}`,
			skill: 'scan-review',
			agent: 'architect',
			mode: 'architecture',
		});
	}

	const hasTs = project.files.some((f) => /\.tsx?$/.test(f));
	const hasTsConfig = fs.existsSync(path.join(root, 'tsconfig.json'));
	const hasCi = fs.existsSync(path.join(root, '.github', 'workflows'));
	if (hasTs && !hasTsConfig) {
		findings.push({
			id: 'sys-no-tsconfig',
			lookedFor: 'tsconfig.json at the project root',
			priority: 'high',
			title: 'Add tsconfig.json',
			description:
				'TypeScript files found but no tsconfig.json. Strict type checking prevents whole classes of runtime bugs.',
			skill: 'scan-review',
			agent: 'builder',
			mode: 'engineering',
		});
	}
	if (!hasCi) {
		findings.push({
			id: 'sys-no-ci',
			lookedFor: 'a .github/workflows/ folder',
			priority: 'medium',
			title: 'Add CI/CD pipeline',
			description:
				'No .github/workflows/ directory found. Automated checks catch regressions before they ship.',
			skill: 'scan-review',
			agent: 'architect',
			mode: 'architecture',
		});
	}

	return { id: 'sys', name: 'System', findings };
}

// ── TST: Test ─────────────────────────────────────────────────────────────────

/** C# strings and comments; group 1 is a block comment. */
const CSHARP_SKIP_RE =
	/"""[\s\S]*?"""|@"(?:""|[^"])*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|(\/\*[\s\S]*?\*\/)/g;
const withoutBlockComments = (source) =>
	source.replace(CSHARP_SKIP_RE, (token, comment) => (comment ? '' : token));

/** An xUnit, NUnit or MSTest attribute on a line of its own. */
const CSHARP_TEST_RE =
	/^\s*\[(?:[^\]\r\n]*,\s*)?(?:[\w.]+\.)?(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod)(?:Attribute)?\s*[\](,]/m;

export function analyzeTst(root, { project = projectFiles(root) } = {}) {
	const unreadable = unreadableTracker(root);
	const hasTests = project.files.some((rel) => {
		if (isTestFile(rel)) return true;
		if (!rel.endsWith('.cs')) return false;
		const full = path.join(root, rel);
		try {
			const source = fs.readFileSync(full, 'utf-8');
			return CSHARP_TEST_RE.test(withoutBlockComments(source));
		} catch (err) {
			unreadable.miss(full, err);
			return false;
		}
	});

	let hasTestScript = false;
	const pkgPath = path.join(root, 'package.json');
	if (fs.existsSync(pkgPath)) {
		try {
			hasTestScript = !!JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).scripts
				?.test;
		} catch (err) {
			unreadable.miss(pkgPath, err);
		}
	}

	const findings = [];

	if (!hasTests) {
		findings.push({
			id: 'tst-no-tests',
			lookedFor:
				'test files (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, C# test attributes)',
			priority: 'critical',
			title: 'Create test suite',
			description:
				'No test files found. Tests are the primary regression safety net.',
			skill: 'scan-review',
			agent: 'tester',
			mode: 'qa',
		});
		return unreadable.finish({ id: 'tst', name: 'Test', findings });
	}

	if (!hasTestScript) {
		findings.push({
			id: 'tst-no-script',
			lookedFor: 'scripts.test in package.json',
			priority: 'high',
			title: 'Add test script to package.json',
			description:
				'No scripts.test defined. CI and contributors cannot verify the build.',
			skill: 'scan-review',
			agent: 'tester',
			mode: 'qa',
		});
	}

	return unreadable.finish({ id: 'tst', name: 'Test', findings });
}

// ── USR: User / Product ───────────────────────────────────────────────────────

export function analyzeUsr(root) {
	const findings = [];

	if (!fs.existsSync(path.join(root, 'README.md'))) {
		findings.push({
			id: 'usr-no-readme',
			lookedFor: 'README.md at the project root',
			priority: 'critical',
			title: 'Create README.md',
			description:
				'No README found. Users cannot discover what this project does or how to use it.',
			skill: 'scan-review',
			agent: 'builder',
			mode: 'engineering',
		});
	}

	return { id: 'usr', name: 'User', findings };
}

// ── ANL: Analytics / Observability ───────────────────────────────────────────

export function analyzeAnl(root) {
	const unreadable = unreadableTracker(root);
	const findings = [];

	const workflowsDir = path.join(root, '.github', 'workflows');
	if (!fs.existsSync(workflowsDir)) {
		findings.push({
			id: 'anl-no-ci',
			lookedFor: 'a .github/workflows/ folder',
			priority: 'medium',
			title: 'Add CI/CD pipeline',
			description:
				'No .github/workflows/ found. Automated checks catch regressions before they reach production.',
			skill: 'scan-review',
			agent: 'architect',
			mode: 'architecture',
		});
	} else {
		// Check if any workflow file includes a test-run step
		let hasTestStep = false;
		try {
			for (const f of fs.readdirSync(workflowsDir)) {
				if (!/\.(yml|yaml)$/.test(f)) continue;
				const content = fs.readFileSync(path.join(workflowsDir, f), 'utf-8');
				if (/\btest\b/i.test(content)) {
					hasTestStep = true;
					break;
				}
			}
		} catch (err) {
			unreadable.miss(workflowsDir, err);
		}
		if (!hasTestStep) {
			findings.push({
				id: 'anl-ci-no-test-step',
				lookedFor: 'the word "test" in a workflow under .github/workflows/',
				priority: 'medium',
				title: 'CI pipeline is missing a test-run step',
				description:
					'A CI workflow exists but no test step was detected. Add a test step to catch regressions automatically.',
				skill: 'scan-review',
				agent: 'architect',
				mode: 'architecture',
			});
		}
	}

	return unreadable.finish({ id: 'anl', name: 'Analytics', findings });
}

// ── DBG: Debug / Reliability ──────────────────────────────────────────────────

export function analyzeDbg(root, { project = projectFiles(root) } = {}) {
	const unreadable = unreadableTracker(root);
	const todos = [];
	const silentCatches = [];
	const exceptions = [];

	// The checks read JS and TS; Python has no construct they look for.
	for (const rel of codeFiles(project).filter((f) => !f.endsWith('.py'))) {
		const full = path.join(root, rel);
		let source;
		try {
			source = fs.readFileSync(full, 'utf-8');
		} catch (err) {
			unreadable.miss(full, err);
			continue;
		}
		const split = splitSource(source, rel);
		if (split.misread) unreadable.misread(full);
		const at = (line) => `${rel}:${line}`;
		todos.push(
			...todoNotes(split).map((t) => ({ place: at(t.line), type: t.type })),
		);
		silentCatches.push(...silentCatchLines(split).map(at));
		exceptions.push(...unexplainedExceptionLines(split).map(at));
	}

	const findings = [];

	if (todos.length > 0) {
		const fixmes = todos.filter((t) => ['FIXME', 'BUG'].includes(t.type));
		findings.push({
			id: 'dbg-todos',
			count: todos.length,
			places: todos.map((t) => t.place),
			priority: fixmes.length > 0 ? 'high' : 'medium',
			title: `Resolve ${todos.length} TODO/FIXME comment(s)`,
			description: `${todos.length} inline markers (${fixmes.length} FIXME/BUG). Top: ${todos
				.slice(0, 2)
				.map((t) => t.place)
				.join(', ')}`,
			skill: 'scan-review',
			agent: 'builder',
			mode: 'engineering',
		});
	}

	if (silentCatches.length > 0) {
		findings.push({
			id: 'dbg-silent-catch',
			count: silentCatches.length,
			places: silentCatches,
			priority: 'high',
			title: `Fix ${silentCatches.length} silent error swallow(s)`,
			description: `${silentCatches.length} empty catch block(s) with no reason given. Silent swallows hide production failures: log, re-throw, or say in a comment why nothing is needed.`,
			skill: 'scan-review',
			agent: 'builder',
			mode: 'engineering',
		});
	}

	if (exceptions.length > 0) {
		findings.push({
			id: 'dbg-type-escapes',
			count: exceptions.length,
			places: exceptions,
			priority: 'medium',
			title: `Remove ${exceptions.length} type-safety escape(s)`,
			description: `${exceptions.length} use(s) of \`as any\`, \`@ts-ignore\`, \`@ts-nocheck\` or \`eslint-disable\` with no reason given. Each one can hide a bug.`,
			skill: 'scan-review',
			agent: 'builder',
			mode: 'engineering',
		});
	}

	return unreadable.finish({ id: 'dbg', name: 'Debug', findings });
}
