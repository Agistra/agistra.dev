import fs from 'node:fs';
import path from 'node:path';
import { scanProject } from './lib/scanner.js';
import { markCovered, readOpenIssues } from './lib/issue-mentions.js';
import {
	FindingsDocError,
	filesText,
	findingsDocPath,
	mergeFindings,
	readFindingsDoc,
	removeOldScanFiles,
	writeFindingsDoc,
} from './lib/scan-findings.js';
import { registerProject, readWorkspaceConfig } from './lib/bootstrap.js';
import {
	ensureLabelsInRepos,
	labelsNote,
	projectRepo,
} from './lib/github-labels.js';
import { refreshVaultIndex } from './lib/vault-layout.js';
import { offerIssueImport } from './lib/issue-import.js';
import { describeHubTracker, selectTracker } from './lib/tracker.js';
import {
	loadCliPlugins,
	runAfterScanHooks,
	scanPlugin,
} from './lib/cli-plugins.js';
import { npmCommand } from './lib/npm-command.js';
import {
	describeProjectTracker,
	readRemoteTracker,
} from './lib/project-remote.js';

/**
 * One line for a newly registered project: which tracker it uses and how to
 * choose another. Silent in a hub that has only GitHub to offer, unless the
 * project's code is on Azure Repos.
 */
function trackerNote(hubRoot, projectName, remote) {
	if (remote.notIncluded) {
		process.stdout.write(
			`Project "${projectName}" has its code on Azure Repos, and this edition does not include Azure DevOps: no tracker was saved for it.\n`,
		);
		return;
	}
	if (remote.tracker) {
		process.stdout.write(
			`Project "${projectName}" uses ${describeProjectTracker(remote.tracker, remote.repository)}, saved from its origin remote. To change it, for example for code on GitHub with tickets in Azure DevOps, set projects.${projectName}.tracker in workspace.config.json.\n`,
		);
		return;
	}
	const offered = selectTracker(
		{ tracker: { plugin: 'azure-devops' } },
		{ hubRoot },
	).ok;
	if (!offered) return;
	const uses = describeHubTracker(readWorkspaceConfig(hubRoot), { hubRoot });
	process.stdout.write(
		`Project "${projectName}" uses the hub's tracker (${uses}). To choose another, run ${npmCommand()} run setup, or set projects.${projectName}.tracker in workspace.config.json.\n`,
	);
}

/** The earlier findings document, or `{ damaged }` when it cannot be read. */
function readPrevious(docPath) {
	try {
		return { previous: readFindingsDoc(docPath) };
	} catch (err) {
		if (!(err instanceof FindingsDocError)) throw err;
		return { damaged: err.message };
	}
}

function register({ hubRoot, projectName, projectRoot, ensureStatusLabels }) {
	// Register this project in workspace.config.json's projects.<name> map so
	// later consumers (graph-cli.js's resolveRepoPath(), graph-lens-gate.js,
	// ticket-drift.js) can resolve it without hand-editing the config first.
	// Never overwrites an already-registered project (see registerProject()
	// docs) — only fills in repoPath for projects scan doesn't yet know about.
	const config = readWorkspaceConfig(hubRoot);
	const isNew = !config?.projects?.[projectName];
	const remote = isNew ? readRemoteTracker(projectRoot, { hubRoot }) : {};
	registerProject(hubRoot, projectName, {
		repoPath: projectRoot,
		...(remote.tracker && { tracker: remote.tracker }),
	});
	if (isNew) trackerNote(hubRoot, projectName, remote);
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

/** Say what the comparison with open issues covered, or why there was none. */
function reportComparison(openIssues, findings) {
	if (openIssues?.skipped) {
		console.log(
			`Note: findings not compared with open issues (${openIssues.skipped}).`,
		);
	}
	if (!openIssues?.issues) return;
	const covered = findings.filter((f) => f.coveredBy).length;
	const older = openIssues.more
		? ' (the newest only; older ones not read)'
		: '';
	console.log(
		`Compared with ${openIssues.issues.length} open issue(s)${older}: ${covered} finding(s) may be covered.`,
	);
}

/**
 * Scan a project directory for quality issues and write them to the project's
 * findings document. It makes no tickets (see `task from-scan`).
 *
 * Returns `{ ok: false }`, having changed nothing, when the document from an
 * earlier scan cannot be read.
 *
 * Options:
 *   projectRoot   string   absolute path to the project repo to scan
 *   projectName   string   name of the project (used in filenames and content)
 *   projectsDir   string   absolute path to the project's task folder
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
	openIssues = null,
}) {
	if (!projectRoot || !projectName) {
		process.stderr.write('[scan] --project <name> is required\n');
		process.exit(1);
	}

	const docPath = findingsDocPath(projectsDir, projectName);
	const { previous, damaged } = readPrevious(docPath);
	if (damaged) {
		process.stderr.write(
			`[scan] cannot read ${docPath} (${damaged}); nothing was changed.\n`,
		);
		return { ok: false };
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
	const {
		perspectives,
		allFindings: found,
		notes,
		notMeasured,
		files,
	} = scanProject({ projectDir: projectRoot, graphJsonPath });
	const allFindings = openIssues?.issues
		? markCovered(found, openIssues.issues, files)
		: found;

	if (!dryRun && hubRoot) {
		register({ hubRoot, projectName, projectRoot, ensureStatusLabels });
	}

	if (perspectives.length === 0) {
		console.log(allFindings[0].description);
		return { ok: false };
	}

	// Files the scan could not read or does not read: say so with the count.
	for (const note of notes) console.log(`Note: ${note}`);
	for (const { ext, count } of notMeasured) {
		console.log(`Not measured: ${ext} (${filesText(count)})`);
	}
	console.log(`Found ${allFindings.length} finding(s).`);
	reportComparison(openIssues, allFindings);

	if (dryRun) {
		console.log(`Dry run, nothing written. Findings document: ${docPath}`);
		return { ok: true };
	}
	// The project has its task folder from the first scan on, tickets or not.
	fs.mkdirSync(projectsDir, { recursive: true });
	writeFindingsDoc(docPath, mergeFindings(previous, allFindings, notMeasured), {
		projectName,
		projectDir: projectsDir,
	});
	removeOldScanFiles(projectsDir);
	console.log(`Findings document: ${docPath}`);
	return { ok: true };
}

/**
 * Put the open issues to compare with into the scan's options. Read here,
 * because the scan itself cannot wait for a reply.
 */
async function addOpenIssues(options, readFn = readOpenIssues) {
	const { hubRoot, projectRoot, projectName, dryRun } = options;
	if (dryRun || !hubRoot || !projectRoot) return;
	const openIssues = await readFn({
		hubRoot,
		projectRoot,
		projectName,
	});
	if (openIssues) options.openIssues = openIssues;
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
 * @param {Function} [options.readOpenIssuesFn]  injectable readOpenIssues() for tests
 * @returns {Promise<{ok: boolean}>}
 */
export async function runScan({
	args = {},
	plugins,
	scanFn = scan,
	refreshVaultIndexFn = refreshVaultIndex,
	offerIssueImportFn = offerIssueImport,
	readOpenIssuesFn,
	...scanOptions
}) {
	await addOpenIssues(scanOptions, readOpenIssuesFn);
	const pluginList = plugins ?? (await loadCliPlugins());
	const handler = scanPlugin(pluginList);
	const plain = () => ({ ok: scanFn(scanOptions)?.ok !== false });
	const result = handler
		? await handler.run({ args, scanOptions, scanFn })
		: plain();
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
					`  The scan results are written. Run "${npmCommand()} run vault:index" to link the project.\n`,
			);
		}
	}
	return result;
}
