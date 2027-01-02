/**
 * memory-scaffold.js — shared memory/<agent>.md starter content + create-if-absent write.
 *
 * Used by both deploy-time scaffolding (pipelines/deploy/lib/extras.js's deployExtras) and
 * doctor's auto-fix (pipelines/deploy/doctor.js's checkMemoryFiles) so starter content never
 * drifts between the two call sites.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Starter content for a freshly scaffolded memory/<agent>.md file.
 *
 * @param {string} agentId
 * @returns {string}
 */
export function memoryStarter(agentId) {
	return `# ${agentId} memory\n\n## HOT\n\n## WARM\n\n## COLD\n`;
}

/**
 * True when the agent has at least one keyed entry file under
 * `<memoryRoot>/<agentId>/hot|warm|cold/`. Never throws: a missing folder, or
 * a filesystem object without `readdirSync`, counts as no entries.
 */
export function hasKeyedEntries({ memoryRoot, agentId, fsMod = fs }) {
	return ['hot', 'warm', 'cold'].some((tier) => {
		try {
			return fsMod
				.readdirSync(path.join(memoryRoot, agentId, tier))
				.some((name) => /\.md$/i.test(name) && !name.startsWith('.'));
		} catch {
			return false;
		}
	});
}

/**
 * True when the agent has a keyed tree even if no entry is in it: a tier
 * folder (hot, warm or cold) or a generated tier index
 * (`<agentId>/<agentId>-hot.md` and its siblings) exists. This is what a
 * migrated agent looks like once every entry has been resolved and swept away.
 * Never throws.
 */
export function hasKeyedTree({ memoryRoot, agentId, fsMod = fs }) {
	return ['hot', 'warm', 'cold'].some((tier) => {
		try {
			if (fsMod.statSync(path.join(memoryRoot, agentId, tier)).isDirectory())
				return true;
		} catch {
			// fall through to the index check
		}
		return fsMod.existsSync(
			path.join(memoryRoot, agentId, `${agentId}-${tier}.md`),
		);
	});
}

/**
 * True when the agent has been migrated to keyed entries: its single note is
 * gone and a keyed tree exists (entries, or only the empty tier folders and
 * generated indexes). A migrated agent must not get a fresh empty single
 * note, or it would look half migrated.
 */
export function isMigratedAgent({ memoryRoot, agentId, fsMod = fs }) {
	if (fsMod.existsSync(path.join(memoryRoot, `${agentId}.md`))) return false;
	return (
		hasKeyedEntries({ memoryRoot, agentId, fsMod }) ||
		hasKeyedTree({ memoryRoot, agentId, fsMod })
	);
}

/**
 * The shape of an agent's memory, the one definition the resolver
 * (tools/resolve-path.js), doctor and self-check share:
 *
 *   single-note  the single note only (or beside an empty keyed tree)
 *   migrated     a keyed tree and no note: entries, or empty tiers and indexes
 *   mixed        the single note beside keyed entries: ambiguous, never written
 *   absent       nothing yet
 */
export function memoryShape({ memoryRoot, agentId, fsMod = fs }) {
	const hasNote = fsMod.existsSync(path.join(memoryRoot, `${agentId}.md`));
	const entries = hasKeyedEntries({ memoryRoot, agentId, fsMod });
	if (hasNote) return entries ? 'mixed' : 'single-note';
	return entries || hasKeyedTree({ memoryRoot, agentId, fsMod })
		? 'migrated'
		: 'absent';
}

/**
 * Create memory/<agentId>.md under memoryRoot if it does not already exist.
 * Never overwrites an existing file — this is the one invariant call sites rely on.
 * Does nothing for a migrated agent (see isMigratedAgent).
 *
 * @param {object} options
 * @param {string} options.memoryRoot Absolute path to the hub's memory/ directory.
 * @param {string} options.agentId
 * @param {object} [options.fsMod] Injectable fs module for testability.
 * @returns {boolean} true if a file was scaffolded, false if it already existed
 *   or the agent is migrated.
 */
export function scaffoldMemoryFile({ memoryRoot, agentId, fsMod = fs }) {
	const memFile = path.join(memoryRoot, `${agentId}.md`);
	if (fsMod.existsSync(memFile)) return false;
	if (isMigratedAgent({ memoryRoot, agentId, fsMod })) return false;
	fsMod.mkdirSync(memoryRoot, { recursive: true });
	fsMod.writeFileSync(memFile, memoryStarter(agentId), 'utf-8');
	return true;
}

/**
 * True when a single memory note holds no content of its own: after the
 * headings, rules and blank lines are removed, nothing is left but `_(placeholder)_`
 * lines. This covers the scaffold starter and the deploy templates under
 * templates/claude-code/memory/, without comparing against either byte for byte.
 */
export function isPlaceholderMemoryNote(content) {
	return content
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l !== '' && l !== '---' && !/^#{1,6}\s/.test(l))
		.every((l) => /^_\(.*\)_$/.test(l));
}

/** The line older starter notes carried under HOT. */
const OLD_STARTER_LINE = '_(nothing yet)_';

/**
 * A code fence that opens here, also behind a list marker, as its run of
 * backticks or tildes; otherwise null.
 */
function openingFence(line) {
	const m = /^ {0,3}(?:(?:[-*+]|\d+[.)]) +)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
	return m?.[1] ?? null;
}

/** True when the line ends the fence: same character, at least as long. */
function closesFence(line, fence) {
	const run = /^ {0,3}(`+|~+)\s*$/.exec(line)?.[1];
	return run?.startsWith(fence) ?? false;
}

/** The parts of a line outside HTML comments, and whether one is still open. */
function outsideComments(line, open) {
	// A comment marker quoted as inline code opens nothing.
	const plain = (text) => text.replace(/(`+)[^`]*\1/g, 'code');
	let rest = open ? line : plain(line);
	let visible = '';
	for (;;) {
		const marker = open ? '-->' : '<!--';
		const at = rest.indexOf(marker);
		if (at < 0) return { visible: open ? visible : visible + rest, open };
		if (!open) visible += rest.slice(0, at);
		rest = rest.slice(at + marker.length);
		open = !open;
		if (!open) rest = plain(rest);
	}
}

/**
 * Remove the old starter's `_(nothing yet)_` line from each `##` section that
 * holds something else. Only the line as the starter wrote it goes: unindented,
 * outside code fences and HTML comments. Every other character, line endings
 * included, stays. A section with only blank lines, rule lines, comments or
 * placeholders beside it is left alone.
 *
 * @param {string} content
 * @returns {string} the same string when there is nothing to remove
 */
export function dropStarterPlaceholder(content) {
	const sections = [[]];
	let fence = null;
	let inComment = false;
	for (const raw of content.split(/(?<=\n)/)) {
		const line = raw.replace(/\r?\n$/, '');
		const quoted = fence !== null || inComment;
		let visible = line;
		if (fence !== null) {
			if (closesFence(line, fence)) fence = null;
		} else {
			if (!inComment) fence = openingFence(line);
			if (fence === null)
				({ visible, open: inComment } = outsideComments(line, inComment));
		}
		if (!quoted && /^##\s/.test(line)) sections.push([]);
		sections.at(-1).push({
			raw,
			own: visible.trim(),
			starter: !quoted && line === OLD_STARTER_LINE,
		});
	}
	return sections
		.map((section) => {
			const hasOwnText = section.some(
				({ own }) =>
					own !== '' && own !== '---' && !/^##\s|^_\(.*\)_$/.test(own),
			);
			return section
				.filter((l) => !(hasOwnText && l.starter))
				.map((l) => l.raw)
				.join('');
		})
		.join('');
}

// ── Rules store (permanent rules, read first at Session Start) ───────────────
//
// A rule is a standing instruction the team lead gave. Rules are kept apart
// from the decaying memory, so nothing that rewrites, sweeps or compacts
// memory can touch them.
//
//   free tiers   <memory-root>/rules/team.md and <memory-root>/rules/<agent>.md,
//                plain bullet lists the agents edit with the team lead's OK
//   vault tiers  <memory-root>/team/team-rules.md and <memory-root>/<agent>/<agent>-rules.md,
//                generated indexes of the rule entries `npm run memory -- add ... --rules` writes
//
// The free-tier folder is `memory/rules/`, a subfolder like `memory/archive/`,
// so the one-file-per-agent listing of `memory/*.md` never sees it.

/** Folder under the free-tier memory root that holds the rules files. */
export const RULES_FOLDER = 'rules';
/** Scope name for the rules every agent follows. */
export const TEAM_RULES_SCOPE = 'team';
/**
 * `memory add --rules` warns when the rules an agent reads at Session Start (team
 * plus its own) pass this many bytes. About a fifth of the 20000-byte HOT
 * ceiling: roughly 25 rules of 160 characters.
 */
export const RULES_WARN_BYTES = 4096;

/**
 * The files an agent reads for its rules, team rules first. They may not exist:
 * a missing file means no rules.
 *
 * @param {object} options
 * @param {string} options.memoryRoot
 * @param {string} options.agentId
 * @param {boolean} options.vault  true on vault-backed tiers
 * @returns {Array<{ scope: string, path: string }>}
 */
export function rulesReadFiles({ memoryRoot, agentId, vault }) {
	if (vault) {
		return [
			{
				scope: TEAM_RULES_SCOPE,
				path: path.join(
					memoryRoot,
					TEAM_RULES_SCOPE,
					`${TEAM_RULES_SCOPE}-rules.md`,
				),
			},
			{
				scope: agentId,
				path: path.join(memoryRoot, agentId, `${agentId}-rules.md`),
			},
		];
	}
	return [
		{
			scope: TEAM_RULES_SCOPE,
			path: path.join(memoryRoot, RULES_FOLDER, `${TEAM_RULES_SCOPE}.md`),
		},
		{
			scope: agentId,
			path: path.join(memoryRoot, RULES_FOLDER, `${agentId}.md`),
		},
	];
}

/** Starter content of a free-tier rules file. */
export function rulesStarter(scope) {
	const title =
		scope === TEAM_RULES_SCOPE
			? 'Team rules'
			: `${scope.charAt(0).toUpperCase()}${scope.slice(1)} rules`;
	return `# ${title} (permanent; only the team lead decides what goes here)\n\n_(none yet)_\n`;
}

/**
 * Create `<memoryRoot>/rules/team.md` and `<memoryRoot>/rules/<agent>.md` for
 * every agent, create-if-absent: an existing file is never touched. Free tiers
 * only; vault tiers write rules through the memory command.
 *
 * @returns {string[]} the file names created, relative to the rules folder
 */
export function scaffoldRulesFiles({ memoryRoot, agentIds, fsMod = fs }) {
	const created = [];
	const dir = path.join(memoryRoot, RULES_FOLDER);
	for (const scope of [TEAM_RULES_SCOPE, ...agentIds]) {
		const file = path.join(dir, `${scope}.md`);
		if (fsMod.existsSync(file)) continue;
		fsMod.mkdirSync(dir, { recursive: true });
		fsMod.writeFileSync(file, rulesStarter(scope), 'utf-8');
		created.push(`${scope}.md`);
	}
	return created;
}

/**
 * Size of the rules an agent reads at Session Start (team plus its own).
 * Never throws: a missing or unreadable file counts as zero bytes.
 *
 * @returns {{ bytes: number, files: Array<{ scope: string, path: string, bytes: number }>, over: boolean, limit: number }}
 */
export function measureRules({ memoryRoot, agentId, vault, fsMod = fs }) {
	const files = rulesReadFiles({ memoryRoot, agentId, vault }).map((f) => {
		try {
			return {
				...f,
				bytes: Buffer.byteLength(fsMod.readFileSync(f.path, 'utf-8'), 'utf-8'),
			};
		} catch {
			return { ...f, bytes: 0 };
		}
	});
	const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
	return {
		bytes,
		files,
		over: bytes > RULES_WARN_BYTES,
		limit: RULES_WARN_BYTES,
	};
}
