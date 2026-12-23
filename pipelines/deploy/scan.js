import fs from 'node:fs';
import path from 'node:path';
import {
	scanProject,
	loadHealth,
	saveHealth,
	generateTasks,
} from './lib/scanner.js';
import { registerProject, readWorkspaceConfig } from './lib/bootstrap.js';
import {
	ensureLabelsInRepos,
	labelsNote,
	projectRepo,
} from './lib/github-labels.js';
import { refreshVaultIndex } from './lib/vault-layout.js';
import { offerIssueImport } from './lib/issue-import.js';
import {
	loadCliPlugins,
	runAfterScanHooks,
	scanPlugin,
} from './lib/cli-plugins.js';

const SCORE_BAR = (s) => {
	const filled = Math.round(s * 10);
	return '█'.repeat(filled) + '░'.repeat(10 - filled);
};

const TREND = (t) => {
	if (t === null || t === undefined) return '';
	if (t > 0) return ` ▲${t.toFixed(2)}`;
	if (t < 0) return ` ▼${Math.abs(t).toFixed(2)}`;
	return ' →';
};

/**
 * Render the latest scan result as a Markdown snapshot for projects/<projectName>/README.md.
 * Reuses the same Perspective Scores bar-chart format as the terminal output.
 *
 * Returns a Markdown string (caller is responsible for writing it to disk).
 */
export function renderReadme({
	projectName,
	perspectives,
	overall,
	allFindings,
	tasks,
	prev,
	notes = [],
}) {
	const lines = [`# ${projectName} — Project Scan`, ''];

	lines.push('## Perspective Scores', '', '```', '─'.repeat(50));
	for (const p of perspectives) {
		const prevScore = prev?.perspectives?.[p.id]?.score ?? null;
		const trend = prevScore !== null ? p.score - prevScore : null;
		const flag =
			p.score === Math.min(...perspectives.map((x) => x.score))
				? ' ← lowest'
				: '';
		lines.push(
			`  ${p.id.toUpperCase().padEnd(4)} ${p.name.padEnd(12)} ${SCORE_BAR(p.score)}  ${p.score.toFixed(2)}${TREND(trend)}${flag}`,
		);
	}
	lines.push('─'.repeat(50));
	lines.push(
		`       ${'Overall'.padEnd(12)} ${SCORE_BAR(overall)}  ${overall.toFixed(2)}`,
	);
	lines.push('```', '');

	if (notes.length > 0) {
		lines.push(...notes.map((n) => `> Note: ${n}`), '');
	}

	if (allFindings.length === 0) {
		lines.push('No issues found — project looks healthy.', '');
		return lines.join('\n');
	}

	lines.push(
		'## Issues Found',
		'',
		'| Priority | Issue |',
		'|----------|-------|',
	);
	for (const f of allFindings) {
		lines.push(`| ${f.priority.toUpperCase()} | ${f.title} |`);
	}
	lines.push('');

	lines.push(
		'## Tasks',
		'',
		'| Task | Description |',
		'|------|-------------|',
	);
	if (tasks.length === 0) {
		lines.push(
			'| — | All issues already have task files — nothing new to create. |',
		);
	} else {
		for (const { filename, content } of tasks) {
			const taskId = filename.match(/^(task_\d+)_/)?.[1] ?? filename;
			const title = content.match(/^#\s+(.+)$/m)?.[1] ?? filename;
			lines.push(`| [${taskId}](${filename}) | ${title} |`);
		}
	}
	lines.push('');

	return lines.join('\n');
}

/**
 * Scan a project directory for quality issues and generate task files.
 *
 * Options:
 *   projectRoot   string   absolute path to the project repo to scan
 *   projectName   string   name of the project (used in filenames and content)
 *   projectsDir   string   absolute path to the projects/<name>/ queue directory
 *   hubRoot       string   optional absolute path to the hub root — used to
 *                          resolve Graphify's own graph.json location. Absent
 *                          (e.g. a deploy target with no Graphify integration)
 *                          means the Graphify-preference check is skipped and
 *                          dep-graph.js's own scan is always used.
 *   dryRun        boolean  print what would be written without writing files
 */
export function scan({
	projectRoot,
	projectName,
	projectsDir,
	hubRoot,
	dryRun = false,
	ensureStatusLabels = ensureLabelsInRepos,
}) {
	if (!projectRoot || !projectName) {
		process.stderr.write('[scan] --project <name> is required\n');
		process.exit(1);
	}

	process.stderr.write(`[scan] scanning ${projectRoot}\n\n`);

	// Prefer Graphify's own graph.json over dep-graph.js's own scan when the
	// project has one. Graphify always writes to
	// .graphify/<project>/graphify-out/graph.json under the hub root
	// (graph-cli.js's resolveGraphifyDir()/resolveGraphifyOutDir() build the
	// identical path — deliberately re-derived here with a plain path.join()
	// rather than imported, since scan.js ships to every hub tier
	// unconditionally while graph-cli.js only ships to Graphify-capable
	// tiers; a static import would break module resolution on tiers that
	// never copy graph-cli.js) — independent of projectsDir, since a
	// project's repoPath can point anywhere (workspace.config.json →
	// projects.<name>.repoPath).
	const graphJsonPath = hubRoot
		? path.join(hubRoot, '.graphify', projectName, 'graphify-out', 'graph.json')
		: undefined;
	const { perspectives, overall, allFindings, notes } = scanProject({
		projectDir: projectRoot,
		graphJsonPath,
	});

	// Register this project in workspace.config.json's projects.<name> map so
	// later consumers (graph-cli.js's resolveRepoPath(), graph-lens-gate.js,
	// ticket-drift.js) can resolve it without hand-editing the config first.
	// Never overwrites an already-registered project (see registerProject()
	// docs) — only fills in repoPath for projects scan doesn't yet know about.
	if (!dryRun && hubRoot) {
		const config = readWorkspaceConfig(hubRoot);
		const isNew = !config?.projects?.[projectName];
		registerProject(hubRoot, projectName, { repoPath: projectRoot });
		// A project added later gets the same note and label check as setup, when
		// the hub uses GitHub workflows and the project's origin is on GitHub.
		if (isNew && config?.githubWorkflows?.enabled === true) {
			const repo = projectRepo({ repoPath: projectRoot }, hubRoot);
			if (repo) {
				process.stdout.write(labelsNote());
				try {
					ensureStatusLabels([repo], {
						write: (text) => process.stdout.write(text),
					});
				} catch (err) {
					process.stdout.write(
						`  WARNING: could not check status labels: ${err.message}\n`,
					);
				}
			}
		}
	}

	// Load previous health for trend comparison
	const prev = loadHealth(projectsDir);

	// Print perspective scores
	if (perspectives.length > 0) {
		console.log('Perspective Scores');
		console.log('─'.repeat(50));
		for (const p of perspectives) {
			const prevScore = prev?.perspectives?.[p.id]?.score ?? null;
			const trend = prevScore !== null ? p.score - prevScore : null;
			const flag =
				p.score === Math.min(...perspectives.map((x) => x.score))
					? ' ← lowest'
					: '';
			console.log(
				`  ${p.id.toUpperCase().padEnd(4)} ${p.name.padEnd(12)} ${SCORE_BAR(p.score)}  ${p.score.toFixed(2)}${TREND(trend)}${flag}`,
			);
		}
		const prevOverall = prev?.overall ?? null;
		const overallTrend = prevOverall !== null ? overall - prevOverall : null;
		console.log('─'.repeat(50));
		console.log(
			`       ${'Overall'.padEnd(12)} ${SCORE_BAR(overall)}  ${overall.toFixed(2)}${TREND(overallTrend)}`,
		);
		console.log();
	}

	// Files the scan could not read: say so before any "healthy" line.
	for (const note of notes) console.log(`Note: ${note}`);
	if (notes.length > 0) console.log();

	if (allFindings.length === 0) {
		console.log('No issues found — project looks healthy.');
		if (!dryRun && perspectives.length > 0) {
			saveHealth(projectsDir, projectName, perspectives, overall);
			fs.mkdirSync(projectsDir, { recursive: true });
			const readme = renderReadme({
				projectName,
				perspectives,
				overall,
				allFindings,
				tasks: [],
				prev,
				notes,
			});
			fs.writeFileSync(path.join(projectsDir, 'README.md'), readme, 'utf-8');
		}
		return;
	}

	console.log(`Found ${allFindings.length} issue(s):\n`);
	for (const f of allFindings) {
		console.log(`  [${f.priority.toUpperCase().padEnd(8)}] ${f.title}`);
	}

	const tasks = generateTasks({ allFindings, projectName, projectsDir });

	if (tasks.length === 0) {
		console.log(
			'\nAll issues already have task files — nothing new to create.',
		);
	} else {
		console.log(
			`\n${dryRun ? 'Would create' : 'Creating'} ${tasks.length} task(s):\n`,
		);
		fs.mkdirSync(projectsDir, { recursive: true });
		for (const { filename, content } of tasks) {
			console.log(`  → ${filename}`);
			if (!dryRun)
				fs.writeFileSync(path.join(projectsDir, filename), content, 'utf-8');
		}
	}

	if (!dryRun) {
		saveHealth(projectsDir, projectName, perspectives, overall);
		const readme = renderReadme({
			projectName,
			perspectives,
			overall,
			allFindings,
			tasks,
			prev,
			notes,
		});
		fs.writeFileSync(path.join(projectsDir, 'README.md'), readme, 'utf-8');
		if (tasks.length > 0) {
			console.log(
				`\nRun "node pipelines/deploy/index.js dispatch --list" to see the updated queue.`,
			);
		}
	}
}

/**
 * Scan entry point used by the command line. Runs scan(), or hands the run to
 * a tier's CLI plugin when the hub ships one, then runs the plugins' afterScan
 * hooks (see lib/cli-plugins.js). With no plugin this is exactly scan().
 *
 * @param {object} options
 * @param {object} [options.args]     parsed command line, passed to a plugin handler
 * @param {object[]} [options.plugins]  CLI plugins; discovered when omitted
 * @param {Function} [options.scanFn]   injectable scan() for tests
 * @param {Function} [options.refreshVaultIndexFn]  injectable refreshVaultIndex() for tests
 * @param {Function} [options.offerIssueImportFn]  injectable offerIssueImport() for tests
 * @returns {Promise<{ok: boolean}>}
 */
export async function runScan({
	args = {},
	plugins,
	scanFn = scan,
	refreshVaultIndexFn = refreshVaultIndex,
	offerIssueImportFn = offerIssueImport,
	...scanOptions
}) {
	const pluginList = plugins ?? (await loadCliPlugins());
	const handler = scanPlugin(pluginList);
	let result;
	if (handler) {
		result = await handler.run({ args, scanOptions, scanFn });
	} else {
		scanFn(scanOptions);
		result = { ok: true };
	}
	if (result?.ok !== false) {
		await runAfterScanHooks(pluginList, {
			hubRoot: scanOptions.hubRoot,
			projectRoot: scanOptions.projectRoot,
			projectName: scanOptions.projectName,
			dryRun: scanOptions.dryRun === true,
			args,
		});
	}
	// Open GitHub issues with no local task: offer to bring them in, before the
	// index build below so the new tasks get linked. Never fails the scan.
	if (
		result?.ok !== false &&
		!scanOptions.dryRun &&
		scanOptions.hubRoot &&
		scanOptions.projectRoot
	) {
		await offerIssueImportFn({
			hubRoot: scanOptions.hubRoot,
			projectRoot: scanOptions.projectRoot,
			projectName: scanOptions.projectName,
			importFlag: args['import-issues'] === true,
			includeClosed: args['include-closed'] === true,
		});
	}
	// On a vault-backed hub the scan wrote a project folder the vault does not
	// link yet: build the vault index so the project gets its hub note and a
	// link from the projects index. A failure is a warning, not a failed scan.
	if (result?.ok !== false && !scanOptions.dryRun && scanOptions.hubRoot) {
		const indexed = await refreshVaultIndexFn({
			hubRoot: scanOptions.hubRoot,
		});
		if (indexed.ran && !indexed.ok) {
			process.stderr.write(
				`[scan] WARNING: vault index build failed: ${indexed.error}\n` +
					'  The scan results are written. Run "npm run vault:index" to link the project.\n',
			);
		}
	}
	return result;
}
