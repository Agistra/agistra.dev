#!/usr/bin/env node
/**
 * doctor.js — Hub health check command.
 *
 * Runs a series of readiness checks and prints a coloured report showing
 * green/warn/fail for each configuration item. Designed to be run after
 * `npm run setup` to confirm the hub is correctly configured before starting
 * a work session.
 *
 * Usage:
 *   node pipelines/deploy/doctor.js --output <hub-root>   # check the given hub
 *   node pipelines/deploy/doctor.js                       # defaults to cwd
 *   npm run doctor                           # deployed hub shortcut
 *   node pipelines/deploy/doctor.js --json   # one JSON object on stdout, same rows and exit code
 */
import { PROBE_TIMEOUT_MS } from './lib/npm-install.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
	CLAUDE_SETTINGS_PATH,
	readJsonSafe,
	readSettingsForMerge,
	readWorkspaceConfigFile,
} from './wizard.js';
import { workspaceConfigAdvice } from './lib/setup-questions.js';
import { resolveRouterModel, parseProfileModel } from './lib/models.js';
import {
	hasKeyedEntries,
	hasKeyedTree,
	isPlaceholderMemoryNote,
	memoryShape,
	scaffoldMemoryFile,
	scaffoldRulesFiles,
} from './lib/memory-scaffold.js';
import {
	isVaultBackedHubType,
	resolveMemoryRootSegment,
	resolveTasksRootSegment,
} from './lib/memory-root.js';
import { legacyVaultFolders } from './lib/vault-layout.js';
import {
	withHubType,
	readPackagedHubLine,
	inspectPackagedHubConfig,
	HubConfigError,
} from './lib/hub-type.js';
import {
	AGENT_PROFILE_LOCATIONS,
	discoverAgentIds,
	listAdapterAgentIds,
} from './lib/agent-discovery.js';
import {
	isNightlyDreamingTaskRegistered,
	NIGHTLY_DREAMING_TASK_NAME,
	getNightlyDreamingTaskRuntimeInfo,
	findMostRecentArchiveDate,
	readLastNightlyRunOutcome,
	readLastSuccessfulRun,
} from './lib/nightly-dreaming.js';
import { classifyTaskRunState } from './lib/scheduled-task-state.js';
import { markDoctorRun } from './lib/bootstrap.js';
import { parseVersion } from './lib/version.js';
import {
	discoverProfileDirs,
	readAgentManifest,
	readProfileIdentity,
} from './lib/profiles.js';
import { buildPortablePrompt } from './lib/compose-portable-prompt.js';
import { normalise } from './lib/validate-utils.js';
import {
	LANGGRAPH_RUNTIME_DIR,
	LANGGRAPH_GENERATED_DIR,
	langGraphArtifactFileName,
} from './lib/langgraph-paths.js';
import { checkHubRootDepsCurrent } from './lib/hub-root-install.js';
import {
	describeDifferences,
	describeLockfileDifferences,
	LOCKFILE_BACK_HINT,
	lockfileBackThenSetupHint,
	notComparedNote,
} from './lib/installed-packages.js';
import { findGitBash, GIT_BASH_ENV_VAR } from './lib/git-bash.js';
import { buildTipFooter } from './lib/tips.js';
import { checkCustomFiles as findCustomFileProblems } from './lib/custom-files.js';
import { errorReportRow, printTrialNotice } from './lib/error-report-optin.js';
import { missingHubSettings } from './lib/hub-settings.js';
import {
	hasClaudeAdapter,
	readTaskPermissionState,
	TASK_PERMISSION_STATES,
	TASK_CLI_ALLOW_RULES,
	detectPartialTaskCliRules,
} from './lib/task-permission.js';
import { hasCodexMemoryReminderHook } from './lib/codex-hooks.js';
import {
	installCrashReporter,
	reportDoctorChecks,
} from './lib/error-sources.js';
import { CANONICAL_HUB_TYPES, hubTypesWith } from './lib/tier-descriptor.js';
import { hasProjectTrackers, selectTracker } from './lib/tracker.js';
import { npmCommand } from './lib/npm-command.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Check result constructors ──────────────────────────────────────────────────

// Exported (in addition to being used locally) so tier-specific doctor plugin
// modules under lib/*.doctor-plugin.js can build check results in the same
// shape without duplicating this logic.
export function pass(id, label, message) {
	return { id, label, status: 'pass', message, hint: null };
}

export function fail(id, label, message, hint) {
	return { id, label, status: 'fail', message, hint };
}

export function warn(id, label, message, hint) {
	return { id, label, status: 'warn', message, hint };
}

export function skip(id, label, message) {
	return { id, label, status: 'skip', message, hint: null };
}

// ── Individual checks ──────────────────────────────────────────────────────────

/** Check id of the error-report status row. It never fails or warns. */
const CHECK_ID_ERROR_REPORTS = 36;

function checkErrorReports({ hubRoot, fsMod }) {
	const row = errorReportRow({ hubRoot, fsMod });
	// A hub built without error reporting has no row at all.
	if (!row) return null;
	return {
		id: CHECK_ID_ERROR_REPORTS,
		label: 'Error reports',
		status: row.status,
		message: row.message,
		hint: row.hint,
	};
}

function checkWorkspaceConfig({ hubRoot, fsMod }) {
	const p = path.join(hubRoot, 'workspace.config.json');
	const { status, reason } = readWorkspaceConfigFile(p, { fsMod });
	if (status === 'ok') {
		return pass(1, 'workspace config', 'workspace.config.json found');
	}
	if (status === 'unusable') {
		return fail(
			1,
			'workspace config',
			`workspace.config.json can't be used: ${reason}`,
			workspaceConfigAdvice(),
		);
	}
	return fail(
		1,
		'workspace config',
		'workspace.config.json not found',
		`run: ${npmCommand()} run setup`,
	);
}

function checkGitignore({ hubRoot, fsMod }) {
	const p = path.join(hubRoot, '.gitignore');
	if (!fsMod.existsSync(p)) {
		return fail(
			2,
			'.gitignore entries',
			'.gitignore not found',
			'rerun the tier-specific deploy command',
		);
	}
	const content = fsMod.readFileSync(p, 'utf-8');
	const lines = content.split('\n').map((l) => l.trim());
	const missing = [];
	if (!lines.includes('workspace.config.json'))
		missing.push('workspace.config.json');
	if (!lines.includes('.claude/settings.local.json'))
		missing.push('.claude/settings.local.json');
	if (!lines.includes('workspace-identity.mdc'))
		missing.push('workspace-identity.mdc');
	if (!lines.includes('copilot-instructions.md'))
		missing.push('copilot-instructions.md');
	if (missing.length === 0) {
		return pass(2, '.gitignore entries', 'all personal files covered');
	}
	return fail(
		2,
		'.gitignore entries',
		`missing entries: ${missing.join(', ')}`,
		'rerun the tier-specific deploy command',
	);
}

function checkGitattributes({ hubRoot, fsMod }) {
	const p = path.join(hubRoot, '.gitattributes');
	if (!fsMod.existsSync(p)) {
		return fail(
			3,
			'.gitattributes',
			'.gitattributes not found',
			'rerun the tier-specific deploy command',
		);
	}
	const content = fsMod.readFileSync(p, 'utf-8');
	const missing = [];
	if (!/memory\/\*\.md\s+(?:\S+[ \t]+)*merge=ours/.test(content))
		missing.push('memory/*.md merge=ours');
	if (
		!/.cursor\/rules\/workspace-identity\.mdc\s+(?:\S+[ \t]+)*merge=ours/.test(
			content,
		)
	) {
		missing.push('.cursor/rules/workspace-identity.mdc merge=ours');
	}
	if (!/tools\/\*\.sh\s+(?:text\s+)?eol=lf/.test(content))
		missing.push('tools/*.sh eol=lf');
	if (!/tools\/\*\.txt\s+(?:text\s+)?eol=lf/.test(content))
		missing.push('tools/*.txt eol=lf');
	if (missing.length === 0) {
		return pass(3, '.gitattributes', 'merge=ours entries present');
	}
	return fail(
		3,
		'.gitattributes',
		`missing entries: ${missing.join(', ')}`,
		'rerun the tier-specific deploy command',
	);
}

/**
 * Derive the required agent id list for memory-file scaffolding from the
 * profile file names in every installed adapter's agents folder (.claude,
 * .cursor, .github, .codex), so a hub built for one adapter still gets every
 * agent's memory and rules files. Never hardcoded, never dependent on
 * the source profilesRoot (a deployed hub does not have it).
 */
function discoverDeployedAgentIds({ hubRoot, fsMod }) {
	return discoverAgentIds({ hubRoot, fsMod });
}

/**
 * Memory notes that collide with the keyed store: a single note
 * `<memory-root>/<agent>.md` beside keyed entries under `<agent>/` (shape
 * `mixed`), or any basename held by two notes at the top level and one folder
 * down (`builder.md` and `builder/builder.md`). Obsidian resolves a bare link
 * by file name, so the shallower note wins and cuts off the keyed tree.
 * `archive/` is skipped: its snapshot names repeat by design.
 *
 * @returns {Array<{ rel: string, abs: string, reason: string }>} one per note to delete
 */
function findMemoryCollisions({ memoryRoot, fsMod }) {
	let dirents;
	try {
		dirents = fsMod.readdirSync(memoryRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	// A filesystem stand-in that lists names rather than directory entries cannot be scanned.
	if (dirents.some((e) => typeof e?.isFile !== 'function')) return [];
	const found = new Map();
	const add = (abs, reason) => {
		if (!found.has(abs)) found.set(abs, { abs, reason });
	};
	const byName = new Map();
	const note = (abs) => {
		const name = path.basename(abs).toLowerCase();
		byName.set(name, [...(byName.get(name) ?? []), abs]);
	};
	for (const e of dirents) {
		if (e.isFile() && e.name.endsWith('.md'))
			note(path.join(memoryRoot, e.name));
	}
	for (const e of dirents) {
		// `rules/` (free tiers) holds the permanent rules files, named like the agents'
		// notes (`rules/builder.md`) on purpose; it is not an agent folder.
		if (!e.isDirectory() || e.name === 'archive' || e.name === 'rules')
			continue;
		const dir = path.join(memoryRoot, e.name);
		const topNote = path.join(memoryRoot, `${e.name}.md`);
		if (
			fsMod.existsSync(topNote) &&
			hasKeyedEntries({ memoryRoot, agentId: e.name, fsMod })
		) {
			add(
				topNote,
				`it sits beside the keyed memory in ${e.name}/ (shape mixed)`,
			);
		}
		try {
			for (const f of fsMod.readdirSync(dir, { withFileTypes: true })) {
				if (f.isFile() && f.name.endsWith('.md')) note(path.join(dir, f.name));
			}
		} catch {
			// unreadable folder: nothing to compare
		}
	}
	for (const [name, files] of byName) {
		if (files.length < 2) continue;
		// The shallowest copy is the legacy one; the deeper notes are generated.
		const [shallow] = [...files].sort(
			(a, b) => a.split(path.sep).length - b.split(path.sep).length,
		);
		add(shallow, `another note is also named ${name}`);
	}
	return [...found.values()].map(({ abs, reason }) => {
		let template;
		try {
			template = isPlaceholderMemoryNote(fsMod.readFileSync(abs, 'utf-8'));
		} catch {
			template = false;
		}
		return {
			abs,
			reason,
			rel: path.relative(memoryRoot, abs).split(path.sep).join('/'),
			template,
		};
	});
}

/**
 * The shape of each agent's memory and, on vault-backed tiers, the limits a
 * keyed write is checked against, as one line for the "memory files" result so
 * both are discoverable from `npm run doctor`. The limits come from the hub's
 * own memory-config.js / memory-entry.js (shipped to vault-backed tiers only).
 */
async function describeMemory({
	hubRoot,
	memoryRoot,
	agentIds,
	hubType,
	fsMod,
}) {
	const shapes = agentIds
		.map(
			(agentId) => `${agentId}=${memoryShape({ memoryRoot, agentId, fsMod })}`,
		)
		.join(', ');
	let text = `shape: ${shapes}`;
	if (!isVaultBackedHubType(hubType)) return text;
	try {
		const { resolveMemoryLimits } = await import('./lib/memory-config.js');
		const { SUMMARY_MAX_LENGTH } = await import('./lib/memory-entry.js');
		const resolved = resolveMemoryLimits({ hubRoot, fsMod });
		if (resolved.ok) {
			const { hotIndexMaxLines, hotIndexMaxBytes, entryMaxBytes } =
				resolved.limits;
			text += `; write limits: summary ${SUMMARY_MAX_LENGTH} characters, HOT index ${hotIndexMaxLines} lines / ${hotIndexMaxBytes} bytes, entry ${entryMaxBytes} bytes`;
		}
	} catch {
		// the memory modules are not on this hub: nothing to print
	}
	return text;
}

/**
 * True when an agent has its single note and an empty keyed tree beside it, and the
 * note holds nothing but the placeholder lines of a starter. The shape reads as
 * `single-note`, so the keyed command refuses every write until the note goes.
 */
function isUntouchedStarterBesideTree({ memoryRoot, agentId, fsMod }) {
	const note = path.join(memoryRoot, `${agentId}.md`);
	if (!fsMod.existsSync(note)) return false;
	if (!hasKeyedTree({ memoryRoot, agentId, fsMod })) return false;
	if (hasKeyedEntries({ memoryRoot, agentId, fsMod })) return false;
	try {
		return isPlaceholderMemoryNote(fsMod.readFileSync(note, 'utf-8'));
	} catch {
		return false;
	}
}

async function checkMemoryFiles({ hubRoot, fsMod }) {
	const agentIds = discoverDeployedAgentIds({ hubRoot, fsMod });
	// hubType-aware: vault-backed tiers (dev:sub/ops) scaffold into
	// vault/Memory (see lib/memory-root.js, the single source of truth shared
	// with lib/extras.js and lib/session-cli.js). readHubConfig() is the same
	// workspace.config.json reader checkHubType() (check 15) uses below.
	const { config } = readHubConfig(hubRoot, fsMod);
	const segment = resolveMemoryRootSegment(config?.hubType);
	const displaySegment = segment.replace(/\\/g, '/');
	const memoryRoot = path.join(hubRoot, segment);
	//
	// Unlike the free-tier "memory" default, this check deliberately does NOT
	// auto-scaffold vault/Memory via a raw fs.mkdirSync when it is missing on
	// a vault-backed tier. Two reasons: (1) a raw mkdirSync here bypasses the
	// vault storage plugin's own mutation path the Storage Plugin Contract
	// (agents/skills/agent-foundations/reference/stores.md) documents for all vault
	// writes; (2) since this check runs earlier in runChecks() than the
	// vault-readiness check further down (a dev:sub-only tier plugin, excluded
	// from this file when it ships to the free "dev" tier — see
	// checkOptionalTierReadiness below), an unconditional mkdirSync here would
	// make the vault root appear to exist before that later check evaluates it,
	// masking its own "vault root not found" fail with a misleading "present"
	// signal on every doctor run. vault/Memory is instead scaffolded at deploy
	// time by lib/extras.js — same precedent already established for
	// vault/Projects (see checkProjectsDir below).
	if (segment !== 'memory' && !fsMod.existsSync(memoryRoot)) {
		return warn(
			4,
			'memory files',
			`${displaySegment}/ directory not found`,
			`run the tier-specific deploy command (e.g. ${npmCommand()} run deploy:dev:sub) to scaffold the vault-canonical memory root`,
		);
	}
	// Free tiers keep one note per agent, and doctor creates a missing one. Vault tiers
	// keep a keyed tree that deploy creates (and `memory add` on first write): doctor
	// only reports there and writes nothing under vault/Memory/.
	const vaultTier = isVaultBackedHubType(config?.hubType);
	const scaffolded = [];
	if (!vaultTier) {
		for (const agentId of agentIds) {
			if (scaffoldMemoryFile({ memoryRoot, agentId, fsMod })) {
				scaffolded.push(`${agentId}.md`);
			}
		}
	}
	// Free tiers keep the permanent rules in memory/rules/ (team.md and one file per
	// agent); create-if-absent, like the memory files above. Vault tiers write rules
	// through `npm run memory`, so there is nothing to scaffold.
	const rulesCreated =
		!vaultTier && agentIds.length > 0
			? scaffoldRulesFiles({ memoryRoot, agentIds, fsMod })
			: [];
	const described = await describeMemory({
		hubRoot,
		memoryRoot,
		agentIds,
		hubType: config?.hubType,
		fsMod,
	});
	const collisions = findMemoryCollisions({ memoryRoot, fsMod });
	if (collisions.length > 0) {
		const named = collisions
			.map(
				(c) =>
					`${displaySegment}/${c.rel} (${c.reason}; ${c.template ? 'untouched template, safe to delete' : `has its own content: move what you need into entries with ${npmCommand()} run memory, then delete`})`,
			)
			.join('; ');
		return fail(
			4,
			'memory files',
			`ambiguous memory note(s): ${named} (${described})`,
			`delete ${collisions.map((c) => `${displaySegment}/${c.rel}`).join(', ')} so a bare agent link resolves to the keyed memory`,
		);
	}
	// A starter note left beside an empty keyed tree: the tree is the agent's memory, and
	// the starter holds nothing of its own. Report it and name the two ways out; never delete.
	const starters = vaultTier
		? agentIds.filter((agentId) =>
				isUntouchedStarterBesideTree({ memoryRoot, agentId, fsMod }),
			)
		: [];
	if (starters.length > 0) {
		const named = starters.map((id) => `${displaySegment}/${id}.md`).join(', ');
		return warn(
			4,
			'memory files',
			`untouched starter note(s) beside an empty keyed tree: ${named} (${described})`,
			`delete ${named} (nothing in it), or run \`${npmCommand()} run memory -- migrate <agent> --apply\`; until then the first \`memory add\` is refused`,
		);
	}
	const message =
		(vaultTier
			? `${agentIds.length} agent(s) checked, nothing written (${described})`
			: scaffolded.length === 0
				? `all ${agentIds.length} agent memory file(s) present (${described})`
				: `${scaffolded.length} file(s) scaffolded: ${scaffolded.join(', ')} (${described})`) +
		(rulesCreated.length > 0
			? `; ${rulesCreated.length} rules file(s) created in ${displaySegment}/rules/`
			: '');
	return pass(4, 'memory files', message);
}

function checkMcpJson({ hubRoot, fsMod }) {
	const p = path.join(hubRoot, '.mcp.json');
	if (!fsMod.existsSync(p)) {
		return fail(
			5,
			'.mcp.json',
			'.mcp.json not found — the hub MCP servers are not configured',
			`run \`${npmCommand()} run setup\` to create it from the shipped template`,
		);
	}
	let data;
	try {
		data = JSON.parse(fsMod.readFileSync(p, 'utf-8'));
	} catch {
		return fail(
			5,
			'.mcp.json',
			'.mcp.json is not valid JSON',
			'rerun the tier-specific deploy command',
		);
	}
	if (data?.mcpServers?.['agent-browser']) {
		return pass(5, '.mcp.json', 'agent-browser wired');
	}
	return fail(
		5,
		'.mcp.json',
		'mcpServers.agent-browser missing',
		'rerun the tier-specific deploy command',
	);
}

/**
 * Read workspace.config.json. hubType is filled from the packaged tier sentinel
 * (pipelines/deploy/.hub-config.json) when the file does not set one, so every
 * check and doctor plugin that reads `config.hubType` works on a hub that has
 * not been through setup. With the file absent, `config` is then just
 * `{ hubType }` and `skipReason` still says the file is missing; checks that
 * only need the tier use `config`, the rest skip on `skipReason` as before.
 */
export function readHubConfig(hubRoot, fsMod) {
	const configPath = path.join(hubRoot, 'workspace.config.json');
	// A damaged sentinel gives no tier here (check 15 reports the file); it
	// never aborts the doctor run.
	const withTier = (config) => {
		try {
			return withHubType(hubRoot, config, fsMod);
		} catch (err) {
			if (err instanceof HubConfigError) return config;
			throw err;
		}
	};
	if (!fsMod.existsSync(configPath)) {
		return {
			config: withTier(null),
			skipReason: 'workspace.config.json absent — skipping relay check',
		};
	}
	const { status, config } = readWorkspaceConfigFile(configPath, { fsMod });
	if (status !== 'ok') {
		return {
			config: null,
			skipReason: 'workspace.config.json unreadable — skipping relay check',
		};
	}
	return { config: withTier(config), skipReason: null };
}

function isRemoteTeamEnabled(config) {
	return Boolean(config?.remoteTeam?.enabled);
}

async function checkRelayDaemonAsync({ hubRoot, fsMod, probeHealth }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(6, 'relay daemon', skipReason);
	if (!isRemoteTeamEnabled(config)) {
		return skip(
			6,
			'relay daemon',
			`remoteTeam not enabled — relay check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the remote team question`,
		);
	}

	// relay/core/config.js is only present on hubs where relay/ was deployed
	// (extras.js copies it conditionally). Dynamic import here — placed after
	// early-return guards — ensures doctor.js loads without error on hubs that
	// don't have relay/ at all. By this point remoteTeam.enabled is true, so
	// the relay directory is guaranteed present.
	const { DEFAULT_DAEMON_PORT } = await import('./relay/core/config.js');
	const { readRelayApiToken } = await import('./relay/core/secrets.js');

	const port = Number(config?.relay?.daemonPort) || DEFAULT_DAEMON_PORT;
	const token = readRelayApiToken({ hubRoot, fsMod });
	const result = await probeHealth(port, undefined, token);
	if (result === 'ok' && !token) {
		return warn(
			6,
			'relay daemon',
			`the daemon on port ${port} is from before the last update and the relay tools cannot use it`,
			`restart it: open a new Claude Code session, or run node pipelines/deploy/relay/telegram-relay/stop.js --hub . and then ${npmCommand()} run relay`,
		);
	}
	if (result === 'ok') {
		return pass(6, 'relay daemon', `GET localhost:${port}/health returned ok`);
	}
	return warn(
		6,
		'relay daemon',
		result === 'bad'
			? `daemon on port ${port} did not return ok`
			: `daemon not reachable on port ${port}`,
		`start: ${npmCommand()} run relay -- --hub . (from profiles repo) or ${npmCommand()} run relay (deployed hub)`,
	);
}

function checkRelayMcp({ hubRoot, fsMod }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(7, 'relay MCP', skipReason);
	if (!isRemoteTeamEnabled(config)) {
		return skip(
			7,
			'relay MCP',
			`remoteTeam not enabled — relay check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the remote team question`,
		);
	}

	const claudeSettings = readJsonSafe(CLAUDE_SETTINGS_PATH, fsMod);
	const cursorMcpPath = path.join(hubRoot, '.cursor', 'mcp.json');
	const cursorSettings = readJsonSafe(cursorMcpPath, fsMod);
	const hasClaude = Boolean(claudeSettings?.mcpServers?.relay);
	const hasCursor = Boolean(cursorSettings?.mcpServers?.relay);

	if (hasClaude && hasCursor) {
		return pass(
			7,
			'relay MCP',
			'mcpServers.relay in Claude settings and .cursor/mcp.json',
		);
	}
	if (hasClaude) {
		return pass(
			7,
			'relay MCP',
			'mcpServers.relay present in ~/.claude/settings.json',
		);
	}
	if (hasCursor) {
		return pass(7, 'relay MCP', 'mcpServers.relay present in .cursor/mcp.json');
	}

	return fail(
		7,
		'relay MCP',
		'remoteTeam enabled but mcpServers.relay missing in Claude settings and .cursor/mcp.json',
		`run: ${npmCommand()} run setup (re-enter telegram credentials to wire relay MCP)`,
	);
}

async function checkTelegramConfig({ hubRoot, fsMod }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(8, 'telegram config', skipReason);
	if (!isRemoteTeamEnabled(config)) {
		return skip(
			8,
			'telegram config',
			`remoteTeam not enabled — telegram check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the remote team question`,
		);
	}

	// Dynamic import after the remote-team guard, as in check 6.
	const {
		configHoldsTelegramBotToken,
		readTelegramBotToken,
		TELEGRAM_BOT_TOKEN_VAR,
	} = await import('./relay/core/secrets.js');

	if (configHoldsTelegramBotToken(config)) {
		return fail(
			8,
			'telegram config',
			'the Telegram bot token is still in workspace.config.json, which every agent session reads',
			`run: ${npmCommand()} run setup (moves it to .env as ${TELEGRAM_BOT_TOKEN_VAR} and keeps a backup of the config without it)`,
		);
	}

	const telegram = config?.telegram;
	const missing = [];
	if (!telegram || telegram.enabled === false) missing.push('telegram.enabled');
	if (!telegram?.relay_group_id) missing.push('telegram.relay_group_id');
	if (!readTelegramBotToken({ hubRoot, fsMod })) {
		missing.push(`${TELEGRAM_BOT_TOKEN_VAR} in .env`);
	}

	if (missing.length === 0) {
		return pass(
			8,
			'telegram config',
			`telegram settings complete; bot token in .env (${TELEGRAM_BOT_TOKEN_VAR})`,
		);
	}
	return fail(
		8,
		'telegram config',
		`incomplete telegram settings: missing ${missing.join(', ')}`,
		missing.length === 1 && missing[0].startsWith(TELEGRAM_BOT_TOKEN_VAR)
			? `run: ${npmCommand()} run setup -- --secret telegram_bot_token`
			: `run: ${npmCommand()} run setup`,
	);
}

/**
 * Telegram is configured for the remote team: setup recorded the Telegram
 * answer (remoteTeam.telegram, the same value setup reads to decide whether to
 * ask for the allowed IDs), or a telegram block the relay daemon would run on.
 */
function isTelegramConfigured(config) {
	const telegram = config?.telegram;
	return (
		config?.remoteTeam?.telegram != null ||
		(telegram != null &&
			typeof telegram === 'object' &&
			telegram.enabled !== false)
	);
}

/**
 * The Telegram relay rejects every sender when relay.allowedSenders is empty,
 * so a hub with the remote team on and no list relays nothing.
 */
function checkRelayAllowlist({ hubRoot, fsMod }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(47, 'relay allowlist', skipReason);
	if (!isRemoteTeamEnabled(config)) {
		return skip(
			47,
			'relay allowlist',
			`remoteTeam not enabled — allowlist check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the remote team question`,
		);
	}
	if (!isTelegramConfigured(config)) {
		return skip(
			47,
			'relay allowlist',
			`Telegram not configured for the remote team — allowlist check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the Telegram question`,
		);
	}
	const list = config?.relay?.allowedSenders;
	const ids = Array.isArray(list)
		? list.map((v) => String(v).trim()).filter(Boolean)
		: [];
	if (ids.length === 0) {
		return fail(
			47,
			'relay allowlist',
			'remoteTeam enabled but relay.allowedSenders is empty — the relay rejects every sender',
			`re-run ${npmCommand()} run setup and enter the allowed Telegram user IDs, or set relay.allowedSenders (e.g. ["123456789"]) in workspace.config.json`,
		);
	}
	const bad = ids.filter((v) => !/^\d+$/.test(v));
	if (bad.length > 0) {
		return fail(
			47,
			'relay allowlist',
			`relay.allowedSenders holds non-numeric value(s): ${bad.join(', ')}`,
			`set relay.allowedSenders to numeric Telegram user IDs in workspace.config.json, or re-run ${npmCommand()} run setup`,
		);
	}
	return pass(
		47,
		'relay allowlist',
		`${ids.length} allowed sender(s) in relay.allowedSenders`,
	);
}

function checkAgentProfiles({ hubRoot, fsMod }) {
	// A hub built for one adapter has only that adapter's folder: pass when any
	// installed adapter holds profiles, and fail only when none does.
	const found = [];
	let anyFolder = false;
	for (const location of AGENT_PROFILE_LOCATIONS) {
		const { present, ids } = listAdapterAgentIds({
			hubRoot,
			location,
			fsMod,
		});
		if (!present) continue;
		anyFolder = true;
		if (ids.length > 0) found.push({ location, count: ids.length });
	}
	if (!anyFolder) {
		return fail(
			9,
			'agent profiles',
			'no agents/ directory found (.claude, .cursor, .github or .codex)',
			'rerun the tier-specific deploy command',
		);
	}
	if (found.length === 0) {
		return fail(
			9,
			'agent profiles',
			'every installed agents/ directory is empty',
			'rerun the tier-specific deploy command',
		);
	}
	const where = found
		.map(({ location, count }) => `${count} in ${location.dir.join('/')}/`)
		.join(', ');
	return pass(
		9,
		'agent profiles',
		`${discoverAgentIds({ hubRoot, fsMod }).length} agent profile(s) found (${where})`,
	);
}

function checkCodexAgentProfiles({ hubRoot, fsMod }) {
	const dir = path.join(hubRoot, '.codex', 'agents');
	if (!fsMod.existsSync(dir)) {
		return fail(
			10,
			'codex agent profiles',
			'.codex/agents/ directory not found',
			'rerun the tier-specific deploy command',
		);
	}
	let entries;
	try {
		entries = fsMod.readdirSync(dir).filter((f) => f.endsWith('.toml'));
	} catch {
		return fail(
			10,
			'codex agent profiles',
			'could not read .codex/agents/',
			'rerun the tier-specific deploy command',
		);
	}
	if (entries.length === 0) {
		return fail(
			10,
			'codex agent profiles',
			'.codex/agents/ is empty',
			'rerun the tier-specific deploy command',
		);
	}
	return pass(
		10,
		'codex agent profiles',
		`${entries.length} Codex agent profile(s) found in .codex/agents/`,
	);
}

function isAutoDispatchEnabled(config) {
	return config?.relay?.autoDispatch === true;
}

/** Check id of the Git Bash row (Windows only). */
const CHECK_ID_GIT_BASH = 40;

/** Said in the Git Bash warning and hint: the lookup reads the doctor's own shell PATH. */
const GIT_BASH_PATH_SCOPE_SENTENCE =
	'This check read the PATH of the shell doctor ran in; Claude Code started from a different shell may still find Bash.';

/**
 * Warn when Claude Code on this Windows machine will have no `Bash` tool.
 * Claude Code offers Bash only when it finds Git Bash; without it the session has
 * the PowerShell tool and no Bash. Never fails: the hub still works, so the worst
 * outcome is a warning (exit 2). Skipped on other platforms.
 */
export function checkGitBash({
	hubRoot,
	fsMod = fs,
	platform = process.platform,
	env = process.env,
	homeDir = os.homedir(),
}) {
	const label = 'git bash (claude code)';
	if (platform !== 'win32') {
		return skip(
			CHECK_ID_GIT_BASH,
			label,
			'Windows-only check - not applicable on this platform',
		);
	}
	const result = findGitBash({ env, fsMod, hubRoot, homeDir });
	if (result.found) {
		return pass(CHECK_ID_GIT_BASH, label, `Git Bash found: ${result.path}`);
	}
	const configured = result.configuredPath
		? ` ${GIT_BASH_ENV_VAR} points at ${result.configuredPath}, which does not exist.`
		: '';
	return warn(
		CHECK_ID_GIT_BASH,
		label,
		`Claude Code will have no Bash tool on this machine (Git Bash not found).${configured} ${GIT_BASH_PATH_SCOPE_SENTENCE}`,
		`set ${GIT_BASH_ENV_VAR} (in the "env" block of settings.json) to the full path of bash.exe, or install Git for Windows (https://git-scm.com/download/win). ${GIT_BASH_PATH_SCOPE_SENTENCE}`,
	);
}

/** Check id of the custom files row. */
const CHECK_ID_CUSTOM_FILES = 41;

/**
 * Warn when custom/agents/ or custom/tips.json is missing (a hub updated by
 * copying a release or by git pull gets the folder only from setup), when a
 * custom agent file names a path that does not exist, or when
 * custom/tips.json does not parse. Never fails.
 */
export const CUSTOM_NOT_SET_UP_MESSAGE = `custom/ is not set up: run ${npmCommand()} run setup to create it.`;

export function checkCustomFiles({ hubRoot, fsMod = fs }) {
	const label = 'custom files';
	const { agentFiles, problems, missing } = findCustomFileProblems({
		hubRoot,
		fsMod,
	});
	if (problems.length === 0 && missing.length === 0) {
		return pass(
			CHECK_ID_CUSTOM_FILES,
			label,
			`${agentFiles} custom agent file(s) checked, no problems`,
		);
	}
	const messages = [
		...(missing.length > 0
			? [`${CUSTOM_NOT_SET_UP_MESSAGE} Missing: ${missing.join(', ')}`]
			: []),
		...problems,
	];
	const hints = [
		...(missing.length > 0 ? [`run: ${npmCommand()} run setup`] : []),
		...(problems.length > 0
			? [
					'fix the named line or path in custom/ (deploys never change that folder); a tips file that does not parse is skipped by the tip of the day',
				]
			: []),
	];
	return warn(
		CHECK_ID_CUSTOM_FILES,
		label,
		messages.join('; '),
		hints.join('; '),
	);
}

function checkAutoDispatchClaude({ hubRoot, fsMod, execFn }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason || !isAutoDispatchEnabled(config)) {
		return skip(
			11,
			'auto-dispatch: claude',
			'autoDispatch not enabled — check skipped; to turn it on, set relay.autoDispatch to true in workspace.config.json',
		);
	}
	try {
		execFn('claude', ['--version'], {
			stdio: 'pipe',
			timeout: PROBE_TIMEOUT_MS,
		});
		return pass(11, 'auto-dispatch: claude', '`claude` found on PATH');
	} catch {
		return fail(
			11,
			'auto-dispatch: claude',
			'`claude` not found on PATH',
			'install Claude Code CLI: https://claude.ai/download',
		);
	}
}

function checkAutoDispatchRouterProfile({ hubRoot, fsMod }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason || !isAutoDispatchEnabled(config)) {
		return skip(
			12,
			'auto-dispatch: router profile',
			'autoDispatch not enabled — check skipped; to turn it on, set relay.autoDispatch to true in workspace.config.json',
		);
	}
	const profilePath = path.join(hubRoot, '.claude', 'agents', 'router.md');
	if (fsMod.existsSync(profilePath)) {
		return pass(
			12,
			'auto-dispatch: router profile',
			'.claude/agents/router.md found',
		);
	}
	return fail(
		12,
		'auto-dispatch: router profile',
		'.claude/agents/router.md not found',
		'rerun the tier-specific deploy command',
	);
}

function checkAutoDispatchRouterModel({ hubRoot, fsMod, profilesRoot }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason || !isRemoteTeamEnabled(config)) {
		return skip(
			13,
			'router model tier',
			`remoteTeam not enabled — check skipped; to turn it on, run ${npmCommand()} run setup and answer yes to the remote team question`,
		);
	}
	const profilePath = path.join(hubRoot, '.claude', 'agents', 'router.md');
	if (!fsMod.existsSync(profilePath)) {
		return skip(
			13,
			'router model tier',
			'.claude/agents/router.md absent — skipping model check',
		);
	}
	let deployedModel;
	try {
		deployedModel = parseProfileModel(fsMod.readFileSync(profilePath, 'utf-8'));
	} catch {
		return skip(
			13,
			'router model tier',
			'could not read router profile — skipping model check',
		);
	}
	let expectedModel;
	try {
		expectedModel = resolveRouterModel(profilesRoot, fsMod);
	} catch {
		return skip(
			13,
			'router model tier',
			'router manifest unavailable — skipping model check',
		);
	}
	if (!deployedModel) {
		return warn(
			13,
			'router model tier',
			'deployed router.md has no model field — economy tier not enforced',
			`rerun the tier-specific deploy command (expected model: ${expectedModel})`,
		);
	}
	if (deployedModel !== expectedModel) {
		return warn(
			13,
			'router model tier',
			`deployed model (${deployedModel}) ≠ manifest economy tier (${expectedModel})`,
			'rerun the tier-specific deploy command',
		);
	}
	return pass(
		13,
		'router model tier',
		`router uses economy model ${deployedModel}`,
	);
}

function checkProjectsDir({ hubRoot, fsMod }) {
	// hubType-aware: vault-backed tiers (dev:sub/ops) use vault/Projects
	// (see lib/memory-root.js, the single source of truth shared with
	// lib/extras.js). readHubConfig() is the same workspace.config.json
	// reader checkHubType() (check 15) uses below.
	//
	// Unlike the free-tier "projects" default, this check deliberately does
	// NOT auto-scaffold vault/Projects via a raw fs.mkdirSync when it is missing
	// on a vault-backed tier. Two reasons: (1) a raw mkdirSync here bypasses
	// the vault storage plugin's own mutation path the Storage Plugin
	// Contract (agents/skills/agent-foundations/reference/stores.md) documents for all
	// vault writes; (2) reproduced directly — since this check runs earlier
	// in runChecks() than the vault-readiness check further down (a
	// dev:sub-only tier plugin, excluded from this file when it ships to the
	// free "dev" tier — see checkOptionalTierReadiness below), an
	// unconditional mkdirSync here would make the vault root appear to exist
	// before that later check evaluates it, masking its own "vault root not
	// found" fail with a misleading "present" signal on every doctor run.
	// vault/Projects is instead scaffolded at deploy time by lib/extras.js —
	// same precedent already established for vault/Memory.
	const { config } = readHubConfig(hubRoot, fsMod);
	const segment = resolveTasksRootSegment(config?.hubType);
	const displaySegment = segment.replace(/\\/g, '/');
	const tasksPath = path.join(hubRoot, segment);
	if (segment !== 'projects') {
		const legacy = legacyVaultFolders(path.join(hubRoot, 'vault'), fsMod);
		if (legacy.length > 0) {
			return warn(
				14,
				'projects directory',
				`the vault still has legacy top-level folders: ${legacy.map((f) => `${f}/`).join(', ')}`,
				'run the vault layout migration to move them under Projects/ and Workspace/',
			);
		}
	}
	if (fsMod.existsSync(tasksPath)) {
		return pass(
			14,
			'projects directory',
			`${displaySegment}/ directory present`,
		);
	}
	if (segment !== 'projects') {
		return warn(
			14,
			'projects directory',
			`${displaySegment}/ directory not found`,
			`run the tier-specific deploy command (e.g. ${npmCommand()} run deploy:dev:sub) to scaffold the vault-canonical tasks root`,
		);
	}
	// Auto-scaffold: create the directory in the same run (free-tier default only)
	fsMod.mkdirSync(tasksPath, { recursive: true });
	return pass(
		14,
		'projects directory',
		`${displaySegment}/ directory scaffolded`,
	);
}

const HUB_TYPE_DEV_REQUIRED = ['architect', 'builder', 'tester', 'router'];
// Profiles only the subscription and ops tiers deploy; a dev hub that carries one is flagged.
const HUB_TYPE_SUBSCRIPTION_ONLY_PROFILES = ['cao'];
const HUB_TYPE_DEV_SUB_REQUIRED = [
	...HUB_TYPE_DEV_REQUIRED,
	...HUB_TYPE_SUBSCRIPTION_ONLY_PROFILES,
];
const HUB_TYPE_OPS_REQUIRED = [
	...HUB_TYPE_DEV_REQUIRED,
	...HUB_TYPE_SUBSCRIPTION_ONLY_PROFILES,
];

/** Subscription-only profile ids present in a hub that should not carry them. */
function unexpectedProfiles(agentSet) {
	return HUB_TYPE_SUBSCRIPTION_ONLY_PROFILES.filter((id) => agentSet.has(id));
}

/**
 * Check 15: hubType-aware agent profile verification.
 *
 * Reads `hubType` from workspace.config.json and verifies that the correct
 * set of agent profiles is deployed in .claude/agents/:
 *   "dev"     — architect, builder, tester, router (no subscription-only profile may be present)
 *   "dev:sub" — the four dev profiles plus the subscription-only one (all five required)
 *   "ops"     — the four dev profiles plus the subscription-only one (all five required)
 *
 * If hubType is absent or unrecognised, warns and falls back to dev checks.
 */
function checkHubType({ hubRoot, fsMod }) {
	// The packaged tier file: a damaged one is reported, never read as a tier.
	const sentinel = inspectPackagedHubConfig(hubRoot, fsMod);
	if (sentinel.state === 'damaged') {
		return fail(
			15,
			'hub type',
			`pipelines/deploy/.hub-config.json ${sentinel.error.problem}`,
			'restore it from the files of the hub release you installed (the same version)',
		);
	}
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	// Absent config with the packaged sentinel still has a tier to verify.
	if (skipReason && !config?.hubType) return skip(15, 'hub type', skipReason);

	const hubType = config?.hubType;
	const agentIds = discoverDeployedAgentIds({ hubRoot, fsMod });
	const agentSet = new Set(agentIds);

	if (!hubType || !CANONICAL_HUB_TYPES.includes(hubType)) {
		// Warn and fall back to dev checks
		const missingDev = HUB_TYPE_DEV_REQUIRED.filter((a) => !agentSet.has(a));
		if (missingDev.length > 0) {
			return warn(
				15,
				'hub type',
				`hubType not set — defaulting to dev checks; missing profiles: ${missingDev.join(', ')}`,
				'set hubType in workspace.config.json ("dev", "dev:graph", "ops", or "dev:sub"), then redeploy',
			);
		}
		return warn(
			15,
			'hub type',
			'hubType not set in workspace.config.json — defaulting to dev verification',
			'set hubType: "dev", "dev:graph", "ops", or "dev:sub" in workspace.config.json',
		);
	}

	if (hubType === 'dev:graph') {
		const missingAgents = HUB_TYPE_DEV_REQUIRED.filter((a) => !agentSet.has(a));
		if (missingAgents.length > 0) {
			return fail(
				15,
				'hub type',
				`hubType=dev:graph but missing profiles: ${missingAgents.join(', ')}`,
				`run: ${npmCommand()} run package:dev:graph then unzip to reinstall the hub`,
			);
		}
		const unexpected = unexpectedProfiles(agentSet);
		if (unexpected.length > 0) {
			return warn(
				15,
				'hub type',
				`hubType=dev:graph but unexpected profile found: ${unexpected.join(', ')} — not part of a dev:graph hub`,
				'remove the profile or change hubType in workspace.config.json',
			);
		}
		return pass(
			15,
			'hub type',
			'hubType=dev:graph — architect, builder, tester, router all present',
		);
	}

	if (hubType === 'dev:sub') {
		const missingAgents = HUB_TYPE_DEV_SUB_REQUIRED.filter(
			(a) => !agentSet.has(a),
		);
		if (missingAgents.length > 0) {
			return fail(
				15,
				'hub type',
				`hubType=dev:sub but missing profiles: ${missingAgents.join(', ')}`,
				`run: ${npmCommand()} run deploy:dev:sub (redeploy subscriber hub)`,
			);
		}
		return pass(
			15,
			'hub type',
			`hubType=dev:sub — ${HUB_TYPE_DEV_SUB_REQUIRED.join(', ')} all present`,
		);
	}

	if (hubType === 'dev') {
		const missingAgents = HUB_TYPE_DEV_REQUIRED.filter((a) => !agentSet.has(a));
		if (missingAgents.length > 0) {
			return fail(
				15,
				'hub type',
				`hubType=dev but missing profiles: ${missingAgents.join(', ')}`,
				`run: ${npmCommand()} run deploy:dev (redeploy dev hub)`,
			);
		}
		const unexpected = unexpectedProfiles(agentSet);
		if (unexpected.length > 0) {
			return warn(
				15,
				'hub type',
				`hubType=dev but unexpected profile found: ${unexpected.join(', ')} — not part of a dev hub`,
				'remove the profile or change hubType in workspace.config.json',
			);
		}
		return pass(
			15,
			'hub type',
			'hubType=dev — architect, builder, tester, router all present',
		);
	}

	// hubType === 'ops'
	const missingAgents = HUB_TYPE_OPS_REQUIRED.filter((a) => !agentSet.has(a));
	if (missingAgents.length > 0) {
		return fail(
			15,
			'hub type',
			`hubType=ops but missing profiles: ${missingAgents.join(', ')}`,
			`run: ${npmCommand()} run deploy:ops (redeploy ops hub)`,
		);
	}
	return pass(
		15,
		'hub type',
		`hubType=ops — ${HUB_TYPE_OPS_REQUIRED.join(', ')} all present`,
	);
}

/**
 * Check 18: nightly dreaming Scheduled Task readiness.
 *
 * Windows-only, applies uniformly across hub tiers (not gated by hubType) — a core
 * check, not a "*.doctor-plugin.js" tier plugin, so it always runs alongside whichever
 * optional tier-specific plugin checks (ids 16/17) also run; id 18 is the next free
 * slot to avoid colliding with those.
 *
 * This is a retroactive catch-up backfill for hubs set up before this feature shipped:
 * it never registers the task itself (doctor.js has no interactive prompting anywhere —
 * every other check in this file that needs customer consent for a side effect, e.g.
 * checkRelayMcp/checkTelegramConfig, warns with a hint pointing back at `npm run setup`
 * rather than acting unilaterally) — silently registering a background task that spends
 * API usage without being asked is exactly what this feature's own scope decision rules
 * out.
 */
function checkNightlyDreamingTask({
	hubRoot,
	fsMod,
	execFn,
	platform = process.platform,
}) {
	if (platform !== 'win32') {
		return skip(
			18,
			'nightly dreaming',
			'Windows-only feature — not applicable on this platform',
		);
	}
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(18, 'nightly dreaming', skipReason);

	const nightlyDreaming = config?.nightlyDreaming;
	if (!nightlyDreaming) {
		// Never configured — the exact hubs-set-up-before-this-shipped case AC4 targets.
		// No need to query schtasks to know the answer here. An option the user has
		// not chosen is not a problem: a skip line that says how to turn it on.
		return skip(
			18,
			'nightly dreaming',
			`not enabled; to turn it on, run ${npmCommand()} run setup and answer yes to nightly memory consolidation`,
		);
	}
	if (nightlyDreaming.enabled !== true) {
		return skip(
			18,
			'nightly dreaming',
			'disabled by choice (declined during setup)',
		);
	}

	// Config says enabled — cross-check reality rather than trusting the config value
	// (VBR: "config exists" != "feature works"). Covers drift, e.g. the task was
	// manually removed via the Task Scheduler GUI after setup registered it.
	const taskName = nightlyDreaming.taskName ?? NIGHTLY_DREAMING_TASK_NAME;
	if (isNightlyDreamingTaskRegistered({ taskName, execFn })) {
		return pass(
			18,
			'nightly dreaming',
			`Scheduled Task "${taskName}" registered`,
		);
	}
	return warn(
		18,
		'nightly dreaming',
		`enabled in workspace.config.json but Scheduled Task "${taskName}" is not registered`,
		`run: ${npmCommand()} run setup (re-enable nightly dreaming to re-register the Scheduled Task)`,
	);
}

// A dated archive snapshot older than this many days, despite the Scheduled Task's last
// reported result being success (exit 0), is treated as the known regression pattern:
// Windows-level success with no real consolidation work underneath it.
const NIGHTLY_DREAMING_STALE_ARCHIVE_DAYS = 2;

/**
 * Check 19: nightly dreaming consolidation freshness.
 *
 * Check 18 above only confirms the Scheduled Task is registered — it never verifies the
 * task actually did anything. Real production evidence showed the task firing overnight,
 * reporting `LastTaskResult: 0` (success) and `NumberOfMissedRuns: 0`, while zero
 * consolidation work happened: no dated archive snapshot was written and no memory
 * compaction occurred. This check closes that specific gap by cross-checking the task's
 * own last-run outcome against the newest dated archive snapshot under
 * the tier-correct archive path (`vault/Memory/archive/` on vault tiers) — flagging exactly the "Windows says success, nothing actually
 * happened" pattern that made the original regression invisible until someone asked by
 * hand.
 */
function checkNightlyDreamingConsolidationFreshness({
	hubRoot,
	fsMod,
	execFn,
	platform = process.platform,
}) {
	if (platform !== 'win32') {
		return skip(
			19,
			'nightly dreaming freshness',
			'Windows-only feature — not applicable on this platform',
		);
	}
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(19, 'nightly dreaming freshness', skipReason);

	const nightlyDreaming = config?.nightlyDreaming;
	if (!nightlyDreaming || nightlyDreaming.enabled !== true) {
		return skip(
			19,
			'nightly dreaming freshness',
			'nightly dreaming not enabled — nothing to check',
		);
	}

	// Deliberately does not call isNightlyDreamingTaskRegistered() separately — that
	// would be a second, redundant `schtasks` call for the same task (check 18 already
	// covers "not registered" as its own drift case). A missing/never-run task and an
	// unregistered task both surface here as "no usable last-run info", which is the
	// correct skip either way — check 18 is still the authoritative source for the
	// registered/not-registered distinction itself.
	const taskName = nightlyDreaming.taskName ?? NIGHTLY_DREAMING_TASK_NAME;
	const { lastRunTime, lastResult } = getNightlyDreamingTaskRuntimeInfo({
		taskName,
		execFn,
	});
	const runState = classifyTaskRunState({ lastRunTime, lastResult });
	if (!lastRunTime || runState.state === 'not-run') {
		return skip(
			19,
			'nightly dreaming freshness',
			'Scheduled Task not registered or has not run yet — see check 18',
		);
	}
	if (runState.state === 'running') {
		return skip(
			19,
			'nightly dreaming freshness',
			'Scheduled Task is running now — freshness is checked after it finishes',
		);
	}
	// A run that was stopped, or never reached its finish line, names that cause: the
	// task's result code alone ("terminated by the user", or 0 on a wrapper that exited
	// early) does not say why. Read the log for it before the generic failed/ok paths.
	if (runState.state === 'failed' || runState.state === 'ok') {
		const ended = readLastNightlyRunOutcome({ hubRoot, fsMod });
		const retryHint = `inspect logs/nightly-dreaming-<date>.log; re-run from the hub root with: node pipelines/deploy/lib/nightly-dreaming.js --force (schtasks /run /tn ${taskName} is skipped when a good run is recent)`;
		if (ended.outcome === 'unfinished') {
			return {
				...warn(
					19,
					'nightly dreaming freshness',
					`last run did not finish: started ${ended.startedAt} (${ended.logFile}) and wrote no finish line, so it was ended outside the script (the Scheduled Task's time limit, a shutdown, a logoff or a crash; task result ${runState.codeText ?? 'unknown'}, last run ${lastRunTime})`,
					`${retryHint}. If the task's time limit is the cause, run: ${npmCommand()} run setup (it re-registers the task with the current limit)`,
				),
				reason: 'unfinished',
			};
		}
		if (ended.outcome === 'timed-out' || ended.outcome === 'interrupted') {
			return {
				...warn(
					19,
					'nightly dreaming freshness',
					`last run was stopped: ${ended.detail} (${ended.logFile}, task last ran ${lastRunTime})`,
					retryHint,
				),
				reason: ended.outcome,
			};
		}
	}
	if (runState.state === 'failed') {
		return warn(
			19,
			'nightly dreaming freshness',
			`Scheduled Task last run failed with result ${runState.codeText} (${lastRunTime})`,
			`inspect logs/nightly-dreaming-<date>.log; re-run from the hub root with: node pipelines/deploy/lib/nightly-dreaming.js --force (schtasks /run /tn ${taskName} is skipped when a good run is recent)`,
		);
	}

	// A night stopped by the account's usage limit is a recorded skip: the
	// warning names the cause instead of reading as an unexplained failure, and carries
	// a fixed `reason` code on the row.
	if (lastResult === 0) {
		const lastLog = readLastNightlyRunOutcome({ hubRoot, fsMod });
		if (lastLog.outcome === 'skipped') {
			return {
				...warn(
					19,
					'nightly dreaming freshness',
					`skipped: usage limit${lastLog.until ? ` until ${lastLog.until}` : ''} (task last ran ${lastRunTime})`,
					`the nightly run shares your subscription with daytime work; it retries once after the reset. To change its hour, edit the task trigger in Task Scheduler; to turn it off run: ${npmCommand()} run setup -- --disable-nightly-dreaming`,
				),
				reason: 'usage-limit',
			};
		}
	}

	// The last good run is read from the stamp the run itself writes: the one source a
	// start gate and this check share. A quiet night counts; a usage-limit stop or a
	// failed run does not.
	const lastGood = readLastSuccessfulRun({ hubRoot, fsMod });
	const lastGoodText = lastGood
		? `last good run ${lastGood.toISOString()}`
		: 'no good run recorded';
	const latestArchiveDate = findMostRecentArchiveDate({
		hubRoot,
		agent: 'architect',
		hubType: config?.hubType ?? null,
		fsMod,
	});
	const staleDays = latestArchiveDate
		? Math.floor((Date.now() - Date.parse(latestArchiveDate)) / 86_400_000)
		: Infinity;

	if (lastResult === 0 && staleDays > NIGHTLY_DREAMING_STALE_ARCHIVE_DAYS) {
		// A quiet night writes no snapshot on purpose: when the last run logged the
		// quiet-night line and exited 0, an old snapshot is the expected state.
		const lastLog = readLastNightlyRunOutcome({ hubRoot, fsMod });
		if (lastLog.outcome === 'quiet') {
			return pass(
				19,
				'nightly dreaming freshness',
				`last run was a quiet night, nothing to consolidate (task last ran ${lastRunTime}, exit ${lastResult}; newest snapshot ${latestArchiveDate ?? 'none'}; ${lastGoodText})`,
			);
		}
		return fail(
			19,
			'nightly dreaming freshness',
			`Scheduled Task last reported success (exit 0, ${lastRunTime}) but the newest archived ` +
				`memory snapshot (<memory root>/archive/architect/architect-*.md) is ${latestArchiveDate ?? 'missing entirely'}` +
				`${latestArchiveDate ? ` (${staleDays} days old)` : ''} — the task reported success but ` +
				`consolidation did not actually run (${lastGoodText})`,
			`inspect logs/nightly-dreaming-<date>.log; re-run from the hub root with: node pipelines/deploy/lib/nightly-dreaming.js --force (schtasks /run /tn ${taskName} is skipped when a good run is recent)`,
		);
	}
	return pass(
		19,
		'nightly dreaming freshness',
		latestArchiveDate
			? `most recent archived snapshot: ${latestArchiveDate} (task last ran ${lastRunTime}, exit ${lastResult}; ${lastGoodText})`
			: `task last ran ${lastRunTime} (exit ${lastResult}); no stale-success gap detected; ${lastGoodText}`,
	);
}

/**
 * Check 21: LangGraph compile target freshness.
 *
 * Not tier-gated and not a `*.doctor-plugin.js` plugin — that mechanism is
 * reserved for content deployExtras() ships into hubs at certain tiers.
 * This check is generic like checkAgentProfiles/checkCodexAgentProfiles above,
 * but gracefully skips when `runtime/langgraph/` is absent. That skip is the
 * normal packaged-hub path because the LangGraph runtime source is only present
 * in the source repository during compile-target development.
 * Running `node pipelines/deploy/doctor.js --output .` from the source repo
 * checkout (hubRoot = the repo root) is what exercises this check when the
 * compile target is being maintained.
 *
 * Regenerates the expected prompt from the profile source using the same
 * regenerate-and-diff flow the other compile targets use, then compares the
 * generated artifact against the copy on disk via the injectable fsMod.
 * `compareFile` cannot be reused directly here because it hardcodes real `fs`
 * access; this check needs the same normalized diff logic while honoring the
 * doctor command's fs injection seam.
 */
function checkLangGraphCompileTarget({ hubRoot, fsMod, profilesRoot }) {
	const runtimeDir = path.join(hubRoot, LANGGRAPH_RUNTIME_DIR);
	if (!fsMod.existsSync(runtimeDir)) {
		return skip(
			21,
			'langgraph compile target',
			'runtime/langgraph/ not present — nothing to check',
		);
	}

	const agentsProfilesRoot = path.join(profilesRoot, 'agents', 'profiles');
	const agentsSkillsRoot = path.join(profilesRoot, 'agents', 'skills');

	let profileDirs;
	try {
		profileDirs = discoverProfileDirs(agentsProfilesRoot);
	} catch {
		return warn(
			21,
			'langgraph compile target',
			'could not read agents/profiles/ to determine eligible profiles',
			'run from a checkout of the profiles source repository, or pass --profiles-root explicitly',
		);
	}

	const eligible = profileDirs
		.map((profileDir) => ({
			profileDir,
			manifest: readAgentManifest(profileDir),
		}))
		.filter(
			({ manifest }) => manifest?.exports?.generatePortablePrompt === true,
		);

	if (eligible.length === 0) {
		return skip(
			21,
			'langgraph compile target',
			'no profile declares exports.generatePortablePrompt: true — nothing to check',
		);
	}

	const generatedDir = path.join(hubRoot, LANGGRAPH_GENERATED_DIR);
	const problems = [];
	const fresh = [];
	for (const { profileDir, manifest } of eligible) {
		const identity = readProfileIdentity(profileDir);
		const artifactPath = path.join(
			generatedDir,
			langGraphArtifactFileName(identity.id),
		);
		if (!fsMod.existsSync(artifactPath)) {
			problems.push(
				`${identity.id}: artifact missing (${path.relative(hubRoot, artifactPath)})`,
			);
			continue;
		}
		let expected;
		try {
			expected = buildPortablePrompt(
				profileDir,
				agentsSkillsRoot,
				manifest.skills ?? [],
			);
		} catch (err) {
			problems.push(
				`${identity.id}: could not regenerate expected prompt (${err.message})`,
			);
			continue;
		}
		const actual = fsMod.readFileSync(artifactPath, 'utf-8');
		if (normalise(expected) !== normalise(actual)) {
			problems.push(`${identity.id}: stale relative to profile source`);
		} else {
			fresh.push(identity.id);
		}
	}

	if (problems.length > 0) {
		// This check only detects a stale compiled artifact on
		// disk — it cannot (and does not try to) detect whether the runtime
		// *process* has picked up a fresh artifact from a prior redeploy (the
		// deploy pipeline is file-sync only, never an auto-restart — see the
		// runbook below). Point remediation at both: regenerate the artifact,
		// then restart the runtime process per the documented lifecycle.
		return fail(
			21,
			'langgraph compile target',
			problems.join('; '),
			`run: ${npmCommand()} run compile:langgraph, then restart the runtime process — see docs/langgraph-runtime-lifecycle.md`,
		);
	}
	return pass(
		21,
		'langgraph compile target',
		`compiled prompt artifact(s) present and fresh: ${fresh.join(', ')}`,
	);
}

/** Check id of the uv / LangGraph runtime row. Ops hubs only. */
const CHECK_ID_UV_RUNTIME = 48;

/**
 * Check 48: uv and the LangGraph runtime install.
 *
 * Ops hubs (hubType ops, ops:graph) install the LangGraph runtime's Python
 * dependencies with uv during setup. uv is optional there: with no uv, setup
 * skips the runtime quietly and this check has no row (no warning). With uv
 * but no runtime installed, the row says to re-run setup. Other hubs return
 * null and have no row.
 */
export function checkUvRuntime({ hubRoot, fsMod, execFn, platform }) {
	const { config } = readHubConfig(hubRoot, fsMod);
	if (config?.hubType !== 'ops') return null;
	const runtimeRoot = path.join(hubRoot, LANGGRAPH_RUNTIME_DIR);
	if (!fsMod.existsSync(path.join(runtimeRoot, 'uv.lock'))) return null;
	const python =
		platform === 'win32'
			? path.join(runtimeRoot, '.venv', 'Scripts', 'python.exe')
			: path.join(runtimeRoot, '.venv', 'bin', 'python');
	if (fsMod.existsSync(python)) {
		return pass(
			CHECK_ID_UV_RUNTIME,
			'uv runtime',
			'LangGraph runtime dependencies installed',
		);
	}
	try {
		execFn('uv', ['--version'], { stdio: 'pipe', timeout: PROBE_TIMEOUT_MS });
	} catch {
		return null;
	}
	return warn(
		CHECK_ID_UV_RUNTIME,
		'uv runtime',
		'LangGraph runtime dependencies are not installed',
		`run: ${npmCommand()} run setup`,
	);
}

/**
 * Check 37: hub-root npm dependency install.
 *
 * buildPackageJson() (lib/extras.js) writes outputRoot/package.json
 * unconditionally on every hub tier, and deploy copies the package-lock.json
 * made for it next to it — but a hub set up before setup.js's own early hub-root install step
 * shipped (lib/hub-root-install.js), or one where that step's `npm ci`/`npm
 * install` call failed silently, can still be missing node_modules/ entirely.
 * That gap surfaced for real: a vault-backed tier's stdio MCP proxy script
 * (the vault write guard) requires
 * '@modelcontextprotocol/sdk/server/stdio.js' at spawn time and crashed with
 * MODULE_NOT_FOUND on a hub whose node_modules/ simply did not exist, while
 * doctor previously had no signal for it at all.
 *
 * Not tier-gated and not a "*.doctor-plugin.js" plugin — that discovery
 * mechanism is reserved for content deployExtras() ships conditionally by
 * hub tier (see checkOptionalTierReadiness below). package.json ships to
 * every hub tier unconditionally (buildPackageJson() has no hubType branch
 * around its own call site in lib/extras.js), so this check runs the same
 * way regardless of hubType — same "core check, not a tier plugin, because
 * the underlying content is universal" precedent checkLangGraphCompileTarget
 * above already established.
 *
 * id 37: doctor check ids are unique across core checks and every tier
 * plugin (see doctor-check-ids.test.js). This check used 22, which the
 * model-provider plugin (bedrock.doctor-plugin.js) also owns, so it moved to
 * the first id past the highest one in use.
 *
 * Generic like checkHubRootDepsCurrent() itself: reads whichever
 * dependencies package.json actually declares rather than hardcoding a
 * package name, so this keeps working unchanged if that dependency set ever
 * grows or shrinks.
 */
function checkHubRootDependencies({ hubRoot, fsMod }) {
	const pkgPath = path.join(hubRoot, 'package.json');
	if (!fsMod.existsSync(pkgPath)) {
		return skip(
			37,
			'hub-root dependencies',
			'package.json not found — nothing to check',
		);
	}
	const { declared, missing, differences, lockDifferences } =
		checkHubRootDepsCurrent({ hubRoot, fsMod });
	if (declared.length === 0) {
		return pass(
			37,
			'hub-root dependencies',
			'no runtime dependencies declared in package.json',
		);
	}
	if (missing.length === 0 && lockDifferences?.length) {
		return warn(
			37,
			'hub-root dependencies',
			`the hub root's package-lock.json was made for another package.json: ${describeLockfileDifferences(lockDifferences)}`,
			`run: ${npmCommand()} run setup`,
		);
	}
	if (missing.length === 0 && differences?.length) {
		return warn(
			37,
			'hub-root dependencies',
			`the hub root differs from its lockfile: ${describeDifferences(differences)}`,
			`run: ${npmCommand()} run setup`,
		);
	}
	if (missing.length === 0 && !lockDifferences) {
		return warn(
			37,
			'hub-root dependencies',
			notComparedNote('hub root'),
			LOCKFILE_BACK_HINT,
		);
	}
	if (missing.length === 0) {
		return pass(
			37,
			'hub-root dependencies',
			`all ${declared.length} declared dependenc${declared.length === 1 ? 'y' : 'ies'} present in node_modules/`,
		);
	}
	return fail(
		37,
		'hub-root dependencies',
		`node_modules/ missing ${missing.length} declared dependenc${missing.length === 1 ? 'y' : 'ies'}: ${missing.join(', ')}`,
		lockDifferences
			? `run: ${npmCommand()} run setup`
			: lockfileBackThenSetupHint(),
	);
}

/**
 * Check 43: vault index present.
 *
 * Vault-backed tiers that ship the index builder only; returns null (no row)
 * elsewhere and when the vault folder does not exist yet (the vault checks report that). Setup builds
 * vault-index.md, so a missing one means setup stopped early or the note was
 * deleted. Never a failure: the hub works without it, the graph just has no
 * centre until `npm run vault:index` runs (nightly dreaming also rebuilds it).
 */
function checkVaultIndex({ hubRoot, fsMod }) {
	const { config } = readHubConfig(hubRoot, fsMod);
	if (!isVaultBackedHubType(config?.hubType)) return null;
	const vaultRoot = path.join(hubRoot, 'vault');
	if (!fsMod.existsSync(vaultRoot)) return null;
	// A tier that does not ship the index builder has nothing to warn about.
	if (
		!fsMod.existsSync(
			path.join(hubRoot, 'pipelines', 'deploy', 'lib', 'vault-index.js'),
		)
	) {
		return null;
	}
	if (fsMod.existsSync(path.join(vaultRoot, 'vault-index.md'))) {
		return pass(43, 'vault index', 'vault/vault-index.md present');
	}
	return warn(
		43,
		'vault index',
		'vault/vault-index.md is missing, so the vault graph has no centre note',
		`run: ${npmCommand()} run vault:index`,
	);
}

/**
 * Check 23: task-CLI permission rules (Claude Code).
 *
 * Core check, runs on every tier. Never a failure: `missing` (none present) and
 * `partial` (some but not all present) are warnings (the operator can run
 * `npm run setup`), `declined by choice` is information only, and a hub without
 * a Claude Code adapter reports `not applicable`. Like every warning, a check 23
 * warning makes the hub not-ready (exit code 2); it never reaches exit code 1.
 * Counts come from the rule list, so the message stays true when the list grows.
 */
function checkTaskPermission({ hubRoot, fsMod }) {
	const state = readTaskPermissionState({ hubRoot, fsMod });
	switch (state) {
		case TASK_PERMISSION_STATES.ENABLED:
			return pass(
				23,
				'task permission',
				`enabled — all ${TASK_CLI_ALLOW_RULES.length} task CLI allow rules present in .claude/settings.json`,
			);
		case TASK_PERMISSION_STATES.DECLINED:
			return skip(
				23,
				'task permission',
				`declined by choice — re-ask with: ${npmCommand()} run setup -- --ask-permissions`,
			);
		case TASK_PERMISSION_STATES.NOT_APPLICABLE:
			return skip(
				23,
				'task permission',
				'not applicable — no Claude Code adapter deployed',
			);
		default: {
			// For MISSING state, check if it's partial or none
			const settingsPath = path.join(hubRoot, '.claude', 'settings.json');
			const read = readSettingsForMerge(settingsPath, { fsMod });
			if (read.status === 'unusable') {
				return warn(
					23,
					'task permission',
					'settings file unparseable — cannot determine task CLI rules',
					'check .claude/settings.json format and repair if needed',
				);
			}
			const partial = detectPartialTaskCliRules(read.settings);
			if (partial) {
				const missing = partial.missing
					.map((r) => r.split('(')[1].split(')')[0])
					.join(', ');
				return warn(
					23,
					'task permission',
					`partial — ${partial.count} of ${TASK_CLI_ALLOW_RULES.length} task CLI rules present; ${partial.missing.length} missing: ${missing}; agents will be prompted for missing commands`,
					`run: ${npmCommand()} run setup (interactive terminal) to add the missing rules`,
				);
			}
			return warn(
				23,
				'task permission',
				'missing — no task CLI allow rules in .claude/settings.json; agents will be prompted on every task command',
				`run: ${npmCommand()} run setup (interactive terminal) and accept the task CLI permission offer`,
			);
		}
	}
}

/**
 * Check 26: the hub's .claude/settings.json carries the baseline hooks.
 *
 * Warns (never fails) when the file is missing or lacks a baseline hook; the
 * fix is `npm run setup`, which restores them. Doctor never writes the file.
 * The expected set comes from lib/hub-settings.js, the code deploy and setup use.
 */
function checkHubSettings({ hubRoot, fsMod }) {
	if (!hasClaudeAdapter(hubRoot, fsMod)) {
		return skip(
			26,
			'hub settings',
			'not applicable — no Claude Code adapter deployed',
		);
	}
	const settingsPath = path.join(hubRoot, '.claude', 'settings.json');
	const read = readSettingsForMerge(settingsPath, { fsMod });
	const hint = `run \`${npmCommand()} run setup\` to restore them`;
	if (read.status === 'unusable') {
		return warn(
			26,
			'hub settings',
			`.claude/settings.json cannot be read (${read.reason}); hub hooks cannot be checked`,
			'repair the file by hand; setup will not overwrite it',
		);
	}
	if (read.status === 'absent') {
		return warn(
			26,
			'hub settings',
			'.claude/settings.json is missing — the hub hooks (secret-scan gate, memory hooks, relay start) are not active',
			hint,
		);
	}
	const missing = missingHubSettings(read.settings);
	if (missing.length > 0) {
		return warn(
			26,
			'hub settings',
			`.claude/settings.json is missing: ${missing.join(', ')}`,
			hint,
		);
	}
	return pass(
		26,
		'hub settings',
		'.claude/settings.json has all hub hooks and settings',
	);
}

/**
 * Check 25: Codex memory-reminder Stop hook opt-out state.
 *
 * id 25, not 24: a tier-specific "*.doctor-plugin.js" file already claims id
 * 24 (a tier-plugin check, discovered dynamically — see
 * checkOptionalTierReadiness below — so this core check must not reuse any id
 * a plugin file already claims; this core file never names which plugin or
 * paid-tier feature, per the same no-disclosure rule checkOptionalTierReadiness
 * documents for a free "dev" hub). 25 is the first free id past every id
 * currently in use across doctor.js and lib/*.doctor-plugin.js.
 *
 * `codexMemoryReminder.enabled` in workspace.config.json follows the same
 * `{ enabled }` convention check 18 already reads for `nightlyDreaming`:
 * absent/true means on (today's default — unlike nightlyDreaming, this
 * feature is opt-out, not opt-in), explicit `enabled: false` means the
 * operator turned it off via targets/codex.js's mergeCodexMemoryHooks(). A
 * declined/disabled reminder is never a defect (AC3) — only a drift between
 * the config and what's actually in .codex/hooks.json (cross-checked the same
 * way check 18 cross-checks the registered Scheduled Task) warns.
 */
function checkCodexMemoryReminder({ hubRoot, fsMod }) {
	const { config, skipReason } = readHubConfig(hubRoot, fsMod);
	if (skipReason) return skip(25, 'codex memory reminder', skipReason);

	const hooksFile = readJsonSafe(
		path.join(hubRoot, '.codex', 'hooks.json'),
		fsMod,
	);
	if (hooksFile === null) {
		return skip(
			25,
			'codex memory reminder',
			'.codex/hooks.json not found — nothing to check',
		);
	}
	const enabled = config?.codexMemoryReminder?.enabled !== false;
	const hookPresent = hasCodexMemoryReminderHook(hooksFile);

	if (!enabled) {
		return skip(
			25,
			'codex memory reminder',
			hookPresent
				? 'disabled by choice (codexMemoryReminder.enabled: false) — redeploy to remove the existing Stop hook'
				: 'disabled by choice',
		);
	}
	if (hookPresent) {
		return pass(
			25,
			'codex memory reminder',
			'enabled — Stop hook present in .codex/hooks.json',
		);
	}
	return warn(
		25,
		'codex memory reminder',
		'enabled in workspace.config.json but no memory-check-codex.js Stop hook found in .codex/hooks.json',
		'rerun the tier-specific deploy command (redeploy to add the Codex memory reminder Stop hook)',
	);
}

/**
 * Checks 16+: optional tier-specific readiness (dev:sub, ops hubs only).
 *
 * Manifest-driven, not hardcoded: some hub tiers ship one or more additional
 * doctor checks as self-contained plugin modules under lib/ (filename
 * convention: "*.doctor-plugin.js"). deployExtras() only copies those plugin
 * files into non-free hub tiers (see pipelines/deploy/lib/extras.js); a free
 * "dev" hub never receives any of them. This function discovers every plugin
 * file present on disk (sorted, so results are stable) and runs each one,
 * flattening their results into the returned array — a dev hub, with no
 * plugin files present, simply returns a single clean skip result instead of
 * one skip per (absent) plugin. Each plugin module owns its own check
 * `id`/`label`, hardcoded in that module, so numbering stays stable and
 * non-colliding as more plugins are added. This keeps doctor.js itself
 * generic and free of any tier-specific
 * feature names, so a dev-hub deploy carries zero disclosure of paid-tier
 * feature details.
 */
async function checkOptionalTierReadiness({
	hubRoot,
	fsMod,
	execFn,
	platform = process.platform,
	env = process.env,
	fetchFn = globalThis.fetch,
	pluginOptions = {},
}) {
	let pluginFiles;
	try {
		pluginFiles = fs
			.readdirSync(path.join(__dirname, 'lib'))
			.filter((f) => f.endsWith('.doctor-plugin.js'))
			.sort();
	} catch {
		pluginFiles = [];
	}
	if (pluginFiles.length === 0) {
		return [
			skip(
				16,
				'optional tier readiness',
				'no optional tier-specific checks present in this hub',
			),
		];
	}
	const results = [];
	for (const file of pluginFiles) {
		const mod = await import(`./lib/${file}`);
		const result = await mod.check({
			hubRoot,
			fsMod,
			execFn,
			platform,
			env,
			fetchFn,
			readHubConfig,
			pass,
			fail,
			warn,
			skip,
			...pluginOptions,
		});
		// A plugin's check() may return either a single check object (the
		// original convention, used by most plugins) or an array of check
		// objects (used by any plugin that legitimately reports more than one
		// check per hub). Flatten either shape into `results` so
		// formatReport() always sees individual check objects, never a
		// nested array.
		if (Array.isArray(result)) {
			results.push(...result);
		} else {
			results.push(result);
		}
	}
	return results;
}

/**
 * Default health probe — GET /health with the relay API token and expect JSON
 * with ok: true.
 *
 * @param {number} port
 * @param {typeof fetch} [fetchFn]
 * @param {string|null} [token]  relay API token (relay/api-token)
 * @returns {Promise<'ok'|'bad'|'unreachable'>}
 */
export async function probeRelayHealth(
	port,
	fetchFn = globalThis.fetch,
	token = null,
) {
	try {
		const res = await fetchFn(`http://127.0.0.1:${port}/health`, {
			headers: token ? { Authorization: `Bearer ${token}` } : {},
		});
		const data = await res.json();
		return res.ok && data?.ok === true ? 'ok' : 'bad';
	} catch {
		return 'unreachable';
	}
}

// ── runChecks (exported for testing) ──────────────────────────────────────────

/**
 * Run all hub health checks.
 *
 * @param {object} options
 * @param {string}   options.hubRoot      Absolute path to the hub root.
 * @param {object}   [options.fsMod]      Injectable fs module for testability.
 * @param {function(number): Promise<'ok'|'bad'|'unreachable'>} [options.probeHealth]
 * @param {function} [options.execFn]     Injectable execFileSync for PATH checks.
 * @param {string}   [options.profilesRoot] Absolute path to profiles repo root.
 * @param {string}   [options.platform]    Injectable process.platform for testability.
 * @param {object}   [options.env]         Injectable process.env for testability.
 * @param {typeof fetch} [options.fetchFn] Injectable fetch for optional-tier plugin checks.
 * @param {object}   [options.pluginOptions] Extra injectable overrides passed through to
 *   every discovered *.doctor-plugin.js module's check() call (e.g. probe functions for
 *   testability) — kept generic here so doctor.js never names a specific plugin's options.
 * @returns {Promise<Array<{id, label, status, message, hint}>>}
 */
export async function runChecks({
	hubRoot,
	fsMod = fs,
	probeHealth = probeRelayHealth,
	execFn = execFileSync,
	profilesRoot = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		'..',
		'..',
	),
	platform = process.platform,
	env = process.env,
	fetchFn = globalThis.fetch,
	pluginOptions = {},
}) {
	return [
		checkWorkspaceConfig({ hubRoot, fsMod }),
		checkGitignore({ hubRoot, fsMod }),
		checkGitattributes({ hubRoot, fsMod }),
		await checkMemoryFiles({ hubRoot, fsMod }),
		checkMcpJson({ hubRoot, fsMod }),
		await checkRelayDaemonAsync({ hubRoot, fsMod, probeHealth }),
		checkRelayMcp({ hubRoot, fsMod }),
		await checkTelegramConfig({ hubRoot, fsMod }),
		checkRelayAllowlist({ hubRoot, fsMod }),
		checkAgentProfiles({ hubRoot, fsMod }),
		checkCodexAgentProfiles({ hubRoot, fsMod }),
		checkAutoDispatchClaude({ hubRoot, fsMod, execFn }),
		checkAutoDispatchRouterProfile({ hubRoot, fsMod }),
		checkAutoDispatchRouterModel({ hubRoot, fsMod, profilesRoot }),
		checkProjectsDir({ hubRoot, fsMod }),
		checkHubType({ hubRoot, fsMod }),
		checkNightlyDreamingTask({ hubRoot, fsMod, execFn, platform }),
		checkNightlyDreamingConsolidationFreshness({
			hubRoot,
			fsMod,
			execFn,
			platform,
		}),
		checkHubRootDependencies({ hubRoot, fsMod }),
		...[checkVaultIndex({ hubRoot, fsMod })].filter(Boolean),
		checkTaskPermission({ hubRoot, fsMod }),
		checkCodexMemoryReminder({ hubRoot, fsMod }),
		checkHubSettings({ hubRoot, fsMod }),
		checkGitBash({ hubRoot, fsMod, platform, env }),
		checkLangGraphCompileTarget({ hubRoot, fsMod, profilesRoot }),
		...[checkUvRuntime({ hubRoot, fsMod, execFn, platform })].filter(Boolean),
		checkCustomFiles({ hubRoot, fsMod }),
		...[checkErrorReports({ hubRoot, fsMod })].filter(Boolean),
		...checkUnpaidProjectTrackers({ hubRoot, fsMod }),
		...(await checkOptionalTierReadiness({
			hubRoot,
			fsMod,
			execFn,
			platform,
			env,
			fetchFn,
			pluginOptions,
		})),
	];
}

/**
 * A project tracker setting a hub without the paid tiers cannot use, named with
 * its project. The paid tiers name it in check 46.
 */
function checkUnpaidProjectTrackers({ hubRoot, fsMod }) {
	const { config } = readHubConfig(hubRoot, fsMod);
	if (
		!config ||
		hubTypesWith('paid').includes(config.hubType) ||
		!hasProjectTrackers(config)
	) {
		return [];
	}
	const bad = (message, key) =>
		warn(
			49,
			'project trackers',
			message,
			`correct ${key} in workspace.config.json, then run: ${npmCommand()} run doctor`,
		);
	const hub = selectTracker(config, { hubRoot, fsMod });
	const onHub = [];
	const results = [];
	for (const [project, info] of Object.entries(config.projects)) {
		if ((info?.tracker ?? null) === null) {
			onHub.push(project);
			continue;
		}
		const picked = selectTracker(config, { hubRoot, fsMod, project });
		if (!picked.ok) {
			results.push(bad(picked.error, `projects.${project}.tracker`));
		}
	}
	if (!hub.ok && onHub.length > 0) {
		const who = onHub.length > 1 ? 'hub projects' : 'hub project';
		results.unshift(
			bad(`${hub.error} (${who} ${onHub.join(', ')})`, 'tracker'),
		);
	}
	return results;
}

// ── computeExitCode (exported for testing) ────────────────────────────────────

/**
 * Compute exit code from check results.
 *
 * @param {Array} checks
 * @returns {0|1|2}  0 = all pass/skip, 1 = any fail, 2 = warnings only (no fails)
 */
export function computeExitCode(checks) {
	if (checks.some((c) => c.status === 'fail')) return 1;
	if (checks.some((c) => c.status === 'warn')) return 2;
	return 0;
}

// ── formatReport (exported for testing) ───────────────────────────────────────

const LABEL_WIDTH = 24;

function formatCheck(check, useColor) {
	const green = useColor ? '\x1b[32m' : '';
	const red = useColor ? '\x1b[31m' : '';
	const yellow = useColor ? '\x1b[33m' : '';
	const dim = useColor ? '\x1b[2m' : '';
	const reset = useColor ? '\x1b[0m' : '';

	let sym;
	switch (check.status) {
		case 'pass':
			sym = `${green}✓${reset}`;
			break;
		case 'fail':
			sym = `${red}✗${reset}`;
			break;
		case 'warn':
			sym = `${yellow}⚠${reset}`;
			break;
		default:
			sym = '-';
	}

	const label = check.label.padEnd(LABEL_WIDTH);
	const lines = [`  ${sym}  ${label} ${check.message}`];
	if (check.hint) {
		const indent = ' '.repeat(LABEL_WIDTH + 5);
		lines.push(`  ${indent} ${dim}→ ${check.hint}${reset}`);
	}
	return lines;
}

/**
 * Format the full doctor report as a string.
 *
 * @param {Array}   checks     Results from runChecks.
 * @param {boolean} useColor   Whether to emit ANSI colour codes.
 * @returns {string}
 */
export function formatReport(checks, useColor = false) {
	const lines = [];

	lines.push('╔══════════════════════════════════════════════╗');
	lines.push('║           Hub Health Check (doctor)          ║');
	lines.push('╚══════════════════════════════════════════════╝');
	lines.push('');

	for (const check of checks) {
		for (const line of formatCheck(check, useColor)) {
			lines.push(line);
		}
	}

	lines.push('');
	lines.push('── Result ────────────────────────────────────');
	lines.push('');

	const exitCode = computeExitCode(checks);
	if (exitCode === 0) {
		const green = useColor ? '\x1b[32m' : '';
		const reset = useColor ? '\x1b[0m' : '';
		lines.push(`  ${green}READY${reset} — hub is correctly configured`);
	} else {
		const red = useColor ? '\x1b[31m' : '';
		const yellow = useColor ? '\x1b[33m' : '';
		const reset = useColor ? '\x1b[0m' : '';
		const fails = checks.filter((c) => c.status === 'fail').length;
		const warns = checks.filter((c) => c.status === 'warn').length;
		const parts = [];
		if (fails > 0)
			parts.push(`${red}${fails} error${fails > 1 ? 's' : ''}${reset}`);
		if (warns > 0)
			parts.push(`${yellow}${warns} warning${warns > 1 ? 's' : ''}${reset}`);
		lines.push(`  NOT READY — ${parts.join(', ')}`);
	}

	lines.push('');

	return lines.join('\n');
}

// ── CHANGELOG pointer after an update ─────────────────────────────────────────

/**
 * One line after an update. Doctor remembers the version it last saw in
 * logs/changelog-seen.json (never in workspace.config.json); when VERSION
 * differs it returns a line pointing at CHANGELOG.md and records the new
 * version, so the line shows once. The first run on a hub records the version
 * and returns null.
 *
 * @param {{ hubRoot: string, fsMod?: object }} options
 * @returns {string|null}
 */
export function changelogNoticeLine({ hubRoot, fsMod = fs }) {
	let version;
	try {
		version = parseVersion(
			fsMod.readFileSync(path.join(hubRoot, 'VERSION'), 'utf-8'),
		);
	} catch {
		return null;
	}
	if (!version) return null;
	const file = path.join(hubRoot, 'logs', 'changelog-seen.json');
	let seen = null;
	try {
		seen = JSON.parse(fsMod.readFileSync(file, 'utf-8')).seenVersion ?? null;
	} catch {
		// No state yet, or unreadable: treat as first run.
	}
	if (seen === version) return null;
	try {
		fsMod.mkdirSync(path.dirname(file), { recursive: true });
		fsMod.writeFileSync(
			file,
			JSON.stringify({ seenVersion: version }, null, 2) + '\n',
			'utf-8',
		);
	} catch {
		return null;
	}
	return seen
		? `Updated from ${seen} to ${version}. See CHANGELOG.md for what changed.`
		: null;
}

// ── buildJsonReport (exported for testing) ────────────────────────────────────

/**
 * Build the `--json` report from the same rows formatReport() prints. Every
 * row is kept in order, including rows that share an id (a plugin can return
 * several rows under one id), so the JSON matches the text report row for row.
 * The shape of status, exitCode and checks is shared with the customer support lines'
 * `doctor --json`; version, tier and line are extra top-level fields read from
 * the hub's own files. A hub that records no line is the `main` line.
 *
 * @param {Array}  checks   Results from runChecks, plugin arrays already flattened.
 * @param {string} [hubRoot] Hub root for version, tier and line; null when omitted.
 * @param {object} [fsMod]
 * @returns {{status: 'ready'|'not-ready', exitCode: 0|1|2, checks: Array<{id: number, name: string, status: string, message: string, hint: string|null}>, version: string|null, tier: string|null, line: string|null}}
 */
export function buildJsonReport(checks, hubRoot, fsMod = fs) {
	let version = null;
	let tier = null;
	let line = null;
	if (hubRoot) {
		try {
			const raw = fsMod.readFileSync(path.join(hubRoot, 'VERSION'), 'utf-8');
			version = raw.trim().match(/^\d+\.\d+\.\d+/)?.[0] ?? null;
		} catch {
			// No VERSION file: report null.
		}
		tier = readHubConfig(hubRoot, fsMod).config?.hubType ?? null;
		line = readPackagedHubLine(hubRoot, fsMod) ?? 'main';
	}
	const exitCode = computeExitCode(checks);
	return {
		status: exitCode === 0 ? 'ready' : 'not-ready',
		exitCode,
		checks: checks.map((check) => ({
			id: check.id,
			name: check.label,
			status: check.status,
			message: check.message,
			hint: check.hint ?? null,
		})),
		version,
		tier,
		line,
	};
}

// ── CLI entry point ────────────────────────────────────────────────────────────

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	installCrashReporter({ source: 'npm-run' });
	const outputIdx = process.argv.indexOf('--output');
	const hubRoot =
		outputIdx !== -1
			? path.resolve(process.argv[outputIdx + 1])
			: process.cwd();
	// --json replaces the text report with one JSON object on stdout. Only the
	// printed report changes: markDoctorRun and the exit code still run.
	const json = process.argv.includes('--json');

	const checks = await runChecks({ hubRoot });
	if (json) {
		process.stdout.write(
			`${JSON.stringify(buildJsonReport(checks, hubRoot), null, 2)}\n`,
		);
	} else {
		const useColor = Boolean(process.stdout.isTTY);
		process.stdout.write(formatReport(checks, useColor));
	}
	const exitCode = computeExitCode(checks);
	// Recording the run rewrites the file, which would lose an unusable one.
	const configFile = path.join(hubRoot, 'workspace.config.json');
	if (readWorkspaceConfigFile(configFile).status !== 'unusable') {
		markDoctorRun(hubRoot, { exitCode });
	}
	// Trial reminder or end notice: terminal output only, after the report and
	// before the tip. It ignores tips.enabled. Suppressed under --json, and not
	// called at all so the end notice is not marked shown when nobody saw it.
	if (!json) printTrialNotice({ hubRoot });
	// After an update: one line pointing at CHANGELOG.md, shown once.
	if (!json) {
		const line = changelogNoticeLine({ hubRoot });
		if (line) process.stdout.write(`\n${line}\n`);
	}
	// Tip of the day: printed last, after the result banner. Never affects the
	// exit code; any failure here is swallowed. Silent under --json and in CI.
	try {
		process.stdout.write(buildTipFooter({ hubRoot, json }));
	} catch {
		// A tip is optional output.
	}
	// Error reports go last, after the report is printed, and never change the
	// output or the exit code. They are sent together, so a failing run waits
	// for one send timeout at most.
	await reportDoctorChecks(checks, { hubRoot });
	// Set process.exitCode instead of calling process.exit(exitCode) directly.
	// process.exit() forces immediate, synchronous process termination, which
	// on Windows can race libuv's teardown of any handle still mid-close (a
	// dynamic import(), a real network probe made by an optional-tier
	// doctor-plugin check, or a spawned child process) — producing
	// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c"
	// and a crash after the report has already printed correctly. Setting
	// process.exitCode instead lets Node drain the event loop naturally and
	// close every pending handle before exiting on its own with the same
	// code.
	process.exitCode = exitCode;
}
