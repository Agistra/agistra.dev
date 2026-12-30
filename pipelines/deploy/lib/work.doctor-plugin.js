/**
 * Doctor plugin: agent workspaces (check 35).
 *
 * Discovered generically by doctor.js's checkOptionalTierReadiness() using the
 * "*.doctor-plugin.js" filename convention. Shipped to every tier, next to
 * lib/work-cli.js, which owns the root, registry and path rules.
 *
 * Read-only. Reports hub health only, so it warns (never fails) about:
 *   - a workspaces root that cannot be resolved, or sits inside the hub folder
 *   - an unreadable registry
 *
 * Leftover working copies cost disk space, not hub health, so they are one
 * information line (a pass row, which no report carries) that names
 * `npm run work -- list`: worktrees this hub's registry does not know (and no
 * other hub's registry claims), registered copies idle for workspaces.staleDays
 * (default 14), a root bigger than workspaces.maxSizeMb (when set), and
 * registry entries left by a hub folder that is gone (moved: folder found
 * under this root; orphaned: hub and folder both gone, which `work clean
 * --merged --yes` drops).
 *
 * A worktree git marks prunable (its folder is already gone) is not a
 * leftover. Each project with such entries gets one hint line naming
 * `git worktree prune`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
	DEFAULT_STALE_DAYS,
	classifyEntry,
	defaultDeps,
	lastTouched,
	listUnregisteredWorktrees,
	listWorktrees,
	readConfig,
	readRegistry,
	resolveRoot,
} from './work-cli.js';
import { projectRepoPath } from './project-aliases.js';
import { npmCommand } from './npm-command.js';

const CHECK_ID = 35;
const CHECK_LABEL = 'agent workspaces';
const SHOW = 3;

function dirSizeBytes(dir) {
	let total = 0;
	const stack = [dir];
	while (stack.length) {
		const current = stack.pop();
		let entries;
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const full = path.join(current, e.name);
			if (e.isDirectory()) stack.push(full);
			else if (e.isFile()) {
				try {
					total += fs.statSync(full).size;
				} catch {
					// vanished while walking
				}
			}
		}
	}
	return total;
}

function summarise(items) {
	const shown = items.slice(0, SHOW).join('; ');
	return items.length > SHOW
		? `${shown}; and ${items.length - SHOW} more`
		: shown;
}

const LIST_COMMAND = `${npmCommand()} run work -- list`;

export async function check({
	hubRoot,
	fsMod,
	readHubConfig,
	pass,
	warn,
	skip,
	workGit,
	workNow,
}) {
	const { skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(CHECK_ID, CHECK_LABEL, skipReason);

	let config;
	let root;
	try {
		config = readConfig(hubRoot);
		({ root } = resolveRoot(hubRoot, config));
	} catch (err) {
		return warn(
			CHECK_ID,
			CHECK_LABEL,
			err.message,
			'set workspaces.root in workspace.config.json to a folder outside the hub',
		);
	}
	const git = workGit ?? defaultDeps.git;
	const now = (workNow ?? defaultDeps.now)();
	const problems = [];
	const hints = [];
	const notes = [];

	for (const [name, info] of Object.entries(config.projects ?? {})) {
		const repoPath = projectRepoPath(hubRoot, info?.repoPath);
		if (!repoPath || !fs.existsSync(repoPath)) continue;
		const [, ...others] = listWorktrees(git, repoPath);
		// A prunable entry has no folder on disk: it is git bookkeeping to clear.
		const gone = others.filter((w) => w.prunable).length;
		if (gone > 0) {
			hints.push(
				`${name}: ${gone} stale worktree entr${gone === 1 ? 'y' : 'ies'}, folder gone: run git -C ${repoPath} worktree prune`,
			);
		}
	}
	const leftovers = listUnregisteredWorktrees({
		hubRoot,
		config,
		root,
		git,
	}).filter((w) => !w.otherRoot);
	if (leftovers.length > 0) {
		notes.push(
			`${leftovers.length} leftover working cop${leftovers.length === 1 ? 'y' : 'ies'}`,
		);
	}

	let entries = [];
	try {
		entries = readRegistry(root).entries;
	} catch (err) {
		problems.push(err.message);
	}
	const staleDays =
		Number(config.workspaces?.staleDays) > 0
			? Number(config.workspaces.staleDays)
			: DEFAULT_STALE_DAYS;
	const staleKinds = entries.map(
		(e) => classifyEntry(e, { hubRoot, root, git }).kind,
	);
	const movedCount = staleKinds.filter((k) => k === 'moved').length;
	const orphanedCount = staleKinds.filter((k) => k === 'orphaned').length;
	const abandonedCount = staleKinds.filter((k) => k === 'abandoned').length;
	if (movedCount + orphanedCount + abandonedCount > 0) {
		const total = movedCount + orphanedCount + abandonedCount;
		notes.push(
			`${movedCount} moved and ${orphanedCount} orphaned workspace entr${total === 1 ? 'y' : 'ies'} left by a hub folder that is gone` +
				(abandonedCount > 0
					? `, ${abandonedCount} more whose folder still exists`
					: '') +
				(orphanedCount > 0
					? ` (the team lead tidies the orphaned ones with ${npmCommand()} run work -- clean --merged --yes)`
					: ''),
		);
	}
	const idle = entries
		.map((e) => ({
			e,
			touched: fs.existsSync(e.path) ? lastTouched(e.path) : null,
		}))
		.filter(
			({ touched }) => touched && (now - touched) / 86_400_000 >= staleDays,
		)
		.map(
			({ e, touched }) =>
				`${e.key} (${Math.floor((now - touched) / 86_400_000)} days)`,
		);
	if (idle.length > 0) {
		notes.push(
			`${idle.length} working cop${idle.length === 1 ? 'y' : 'ies'} idle ${staleDays}+ days (${summarise(idle)})`,
		);
	}

	const maxMb = Number(config.workspaces?.maxSizeMb);
	if (maxMb > 0 && fs.existsSync(root)) {
		const mb = Math.round(dirSizeBytes(root) / 1_048_576);
		if (mb > maxMb)
			notes.push(`${root} is ${mb} MB, over workspaces.maxSizeMb (${maxMb})`);
	}

	const main =
		problems.length > 0
			? warn(
					CHECK_ID,
					CHECK_LABEL,
					problems.join('. '),
					'check the workspaces root and registry named above',
				)
			: pass(
					CHECK_ID,
					CHECK_LABEL,
					notes.length > 0
						? `root ${root}, ${entries.length} workspace(s); ${notes.join('; ')}: run ${LIST_COMMAND}`
						: `root ${root}, ${entries.length} workspace(s), none outside it`,
				);
	if (hints.length === 0) return main;
	// One hint row per project. A row carries a single message, so each stale
	// project gets its own line; the check itself stays as the main row says.
	return [main, ...hints.map((line) => pass(CHECK_ID, CHECK_LABEL, line))];
}
