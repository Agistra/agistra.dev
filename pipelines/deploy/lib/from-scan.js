/**
 * from-scan.js - `npm run task -- from-scan <project>`: make tickets from the
 * findings a scan wrote down, or mark findings as ignored. Modelled on
 * `import-issues`: it lists, takes chosen numbers, asks on a terminal and has
 * `--dry-run`.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
	FindingsDocError,
	codeSpan,
	findingsDocPath,
	readFindingsDoc,
	ticketText,
	ticketsByNumber,
	writeFindingsDoc,
} from './scan-findings.js';
import {
	askOnTerminal,
	hubTaskLayout,
	isInteractive,
	slugFromTitle,
} from './issue-import.js';
import { HubConfigError, isHubRoot } from './hub-type.js';
import { resolveProject } from './bootstrap.js';
import { readHubConfig, trackerProjectName } from './project-aliases.js';
import { refreshVaultIndex } from './vault-layout.js';
import { npmCommand } from './npm-command.js';

const USAGE =
	'usage: from-scan <project> [--finding <numbers> | --all] [--ignore <numbers>] [--dry-run] [--hub-root <path>]';

/**
 * The command line as an object, or null when it is not valid. A number list
 * may arrive as `2,5` or, from PowerShell, as separate arguments.
 */
function parseArgs(argv) {
	const out = { finding: [], ignore: [], all: false, dry: false };
	let list = null;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (list && /^#?\d+(,#?\d+)*,?$/.test(arg)) {
			list.push(...numbersIn(arg));
			continue;
		}
		// A number option with nothing after it chooses nothing: refuse it.
		if (list && list.length === 0) return null;
		list = null;
		if (arg === '--finding' || arg === '--ignore') list = out[arg.slice(2)];
		else if (arg === '--all') out.all = true;
		else if (arg === '--dry-run') out.dry = true;
		else if (arg === '--hub-root') out.hubRoot = argv[++i];
		else if (!arg.startsWith('--') && !out.project) out.project = arg;
		else return null;
	}
	if (list && list.length === 0) return null;
	if (out.all && out.finding.length > 0) return null;
	return out.project ? out : null;
}

const numbersIn = (text) =>
	text
		.split(/[,\s]+/)
		.map((s) => s.replace('#', ''))
		.filter((s) => /^\d+$/.test(s))
		.map(Number);

/** Why a finding gets no new ticket, or null when it can have one. */
function refusal(entry, tickets) {
	if (tickets.length > 0) return `already has ${ticketText(tickets)}`;
	if (entry.retired) return 'is no longer checked';
	if (entry.count === 0) return 'was not found by the last scan';
	return null;
}

function ticketBody(projectName, entry) {
	const where =
		entry.places.length > 0
			? ['## Places', '', ...entry.places.map((p) => `- ${codeSpan(p)}`), '']
			: [];
	return [
		'',
		`# ${entry.title}`,
		'',
		`**Project:** ${projectName}`,
		`**Priority:** ${entry.priority}`,
		`**Finding:** ${entry.number} (${entry.id}), count ${entry.count}`,
		'',
		entry.about,
		'',
		...(entry.lookedFor ? [`Looked for: ${entry.lookedFor}`, ''] : []),
		...where,
		'## Acceptance Criteria',
		'',
		'- [ ] Issue resolved and verified',
		'- [ ] No regressions introduced',
		'',
	].join('\n');
}

/** The hub, project and document this run works on, or `{ error }`. */
function openDocument(args, { cwd, fsMod }) {
	const hubRoot = args.hubRoot ?? (isHubRoot(cwd, fsMod) ? cwd : null);
	if (!hubRoot || !isHubRoot(hubRoot, fsMod)) {
		return {
			error:
				'from-scan needs a hub: run it from the hub root or pass --hub-root',
		};
	}
	const resolved = resolveProject({
		arg: trackerProjectName(readHubConfig(hubRoot, fsMod), args.project).name,
		hubRoot,
		fsMod,
	});
	if (!resolved.ok) return { error: resolved.message };
	try {
		const layout = hubTaskLayout(hubRoot, resolved.name, fsMod);
		const file = findingsDocPath(layout.projectDir, resolved.name);
		const doc = readFindingsDoc(file, fsMod);
		if (!doc) {
			return {
				error: `no findings document at ${file}: run "${npmCommand()} run scan -- ${resolved.name}" first`,
			};
		}
		return { hubRoot, name: resolved.name, layout, file, doc };
	} catch (err) {
		if (err instanceof FindingsDocError) {
			return {
				error: `cannot read the findings document (${err.message}); nothing was changed`,
			};
		}
		if (err instanceof HubConfigError) return { error: err.message };
		throw err;
	}
}

/** The numbers to make tickets for when none were named on the command line. */
async function askWhich(candidates, { args, interactive, askFn, log }) {
	if (args.all) return candidates.filter((n) => !args.ignore.includes(n));
	if (args.finding.length > 0) return args.finding;
	if (args.ignore.length > 0) return [];
	if (args.dry || candidates.length === 0) return [];
	if (!interactive) {
		log(
			'Nothing created. Pass --finding <numbers> or --all to choose without a terminal.',
		);
		return [];
	}
	const answer = await askFn(
		'Make tickets for which? (all, none, or numbers like 2,5) [none] ',
	);
	return /^all$/i.test(answer) ? candidates : numbersIn(answer);
}

function list(entries, tickets, log) {
	for (const e of entries) {
		const ignored = e.ignored ? ', ignored' : '';
		log(
			`  ${e.number}  ${e.title} (${e.retired ? 'no longer checked' : `count ${e.count}`}${ignored}, ticket ${ticketText(tickets.get(e.number))})`,
		);
	}
}

/** What a dry run would do. */
function preview(picked, ignored, log) {
	for (const e of picked) {
		log(`Would make a ticket for finding ${e.number}: ${e.title}`);
	}
	for (const n of ignored) log(`Would mark finding ${n} as ignored.`);
}

/** Why the chosen and ignored numbers cannot be acted on, or null. */
function badChoice(chosen, ignore, byNumber, file) {
	const unknown = [...chosen, ...ignore].filter((n) => !byNumber.has(n));
	if (unknown.length > 0) {
		return `no finding ${unknown.join(', ')} in ${file}; nothing was changed`;
	}
	const both = chosen.filter((n) => ignore.includes(n));
	return both.length > 0
		? `finding ${both.join(', ')} cannot be both chosen and ignored`
		: null;
}

/** The chosen numbers as findings to ticket, and the ones that get none. */
function sortChoice(chosen, byNumber, tickets, log) {
	const picked = [];
	const skipped = [];
	for (const n of chosen) {
		const reason = refusal(byNumber.get(n), tickets.get(n));
		if (reason) {
			skipped.push({ finding: n, reason });
			log(`finding ${n} ${reason}; no ticket made.`);
		} else picked.push(byNumber.get(n));
	}
	return { picked, skipped };
}

/** Write the new ticket numbers and marks into the document, and link it. */
async function record(
	{ hubRoot, name, layout, file, doc },
	{ fsMod, refreshVaultIndexFn, log },
) {
	writeFindingsDoc(file, doc, {
		projectName: name,
		projectDir: layout.projectDir,
		fsMod,
	});
	const indexed = await refreshVaultIndexFn({ hubRoot, fsMod });
	if (indexed.ran && !indexed.ok) {
		log(
			`WARNING: vault index build failed: ${indexed.error}. Run "${npmCommand()} run vault:index" to link the new tasks.`,
		);
	}
}

/** One ticket per finding, through createTask. */
function makeTickets(entries, { name, layout, createTaskFn, fsMod, log }) {
	const created = [];
	const failed = [];
	for (const entry of entries) {
		const made = createTaskFn(
			name,
			'auto',
			slugFromTitle(entry.title, entry.id),
			{
				fields: {
					status: 'state:ready-for-implementation',
					verifier: 'Tester',
					'finding-id': entry.id,
				},
				body: ticketBody(name, entry),
				projectsRoot: layout.projectsRoot,
				isVaultShaped: layout.isVaultShaped,
				fsMod,
			},
		);
		if (made.ok) {
			// An explicit choice also ends "ignored".
			entry.ignored = false;
			created.push({ finding: entry.number, path: made.path });
			log(`finding ${entry.number}: ${path.basename(made.path)}`);
		} else {
			failed.push({ finding: entry.number, error: made.error });
		}
	}
	return { created, failed };
}

/**
 * @returns {Promise<{ok:boolean, [key:string]:any}>}
 */
export async function runFromScan(
	argv,
	{
		cwd = process.cwd(),
		fsMod = fs,
		askFn = askOnTerminal,
		interactive = isInteractive(),
		refreshVaultIndexFn = refreshVaultIndex,
		createTaskFn,
		log = (line) => process.stderr.write(`${line}\n`),
	} = {},
) {
	const args = parseArgs(argv);
	if (!args) return { ok: false, error: USAGE };
	const opened = openDocument(args, { cwd, fsMod });
	if (opened.error) return { ok: false, error: opened.error };
	const { name, layout, file, doc } = opened;

	const byNumber = new Map(doc.entries.map((e) => [e.number, e]));
	const tickets = ticketsByNumber(doc, layout.projectDir, fsMod);
	list(doc.entries, tickets, log);
	const candidates = doc.entries
		.filter((e) => !e.ignored && !refusal(e, tickets.get(e.number)))
		.map((e) => e.number);
	const chosen = [
		...new Set(await askWhich(candidates, { args, interactive, askFn, log })),
	];

	const invalid = badChoice(chosen, args.ignore, byNumber, file);
	if (invalid) return { ok: false, error: invalid };

	const { picked, skipped } = sortChoice(chosen, byNumber, tickets, log);
	if (args.all && chosen.length === 0) {
		log(
			'Nothing to create: every finding has a ticket, is ignored or was not found.',
		);
	}
	const ignored = [...new Set(args.ignore)].filter(
		(n) => !byNumber.get(n).ignored,
	);
	const result = { project: name, document: file, skipped, ignored };
	if (args.dry) {
		preview(picked, ignored, log);
		return { ok: true, ...result, created: [] };
	}

	const { created, failed } = makeTickets(picked, {
		name,
		layout,
		createTaskFn,
		fsMod,
		log,
	});
	for (const n of ignored) byNumber.get(n).ignored = true;
	if (created.length > 0 || ignored.length > 0) {
		await record(opened, { fsMod, refreshVaultIndexFn, log });
	}
	if (failed.length > 0) {
		const error = failed.map((x) => `finding ${x.finding}: ${x.error}`);
		return { ok: false, error: error.join('; '), ...result, created };
	}
	return { ok: true, ...result, created };
}
