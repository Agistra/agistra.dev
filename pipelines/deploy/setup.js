#!/usr/bin/env node
/**
 * Workspace setup wizard.
 *
 * Collects user / org / agent configuration and writes a gitignored
 * workspace.config.json to the target output directory. Then generates
 * platform-specific personalisation overlays for each detected platform.
 *
 * Run from the source repo:   npm run setup "D:/path/to/hub"
 * Run from a deployed hub:    npm run setup
 */
import { PROBE_TIMEOUT_MS } from './lib/npm-install.js';
import {
	DEFAULT_TRACKER,
	activeTracker,
	hasProjectTrackers,
	projectTrackers,
	selectTracker,
} from './lib/tracker.js';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	wireRelayMcp,
	readJsonSafe,
	writeJsonSafe,
	readSettingsForMerge,
	stringifySettings,
	unusableSettingsMessage,
	SETTINGS_SHAPE,
	readWorkspaceConfigFile,
} from './wizard.js';
import { mergeRelaySessionStartHook } from './lib/claude-hooks.js';
import {
	configHoldsTelegramBotToken,
	migrateTelegramBotToken,
	readTelegramBotToken,
	storeTelegramBotToken as storeTelegramBotTokenInEnv,
} from './relay/core/secrets.js';
import { ensureHubSettings } from './lib/hub-settings.js';
import { ensureHubMcpJson } from './lib/hub-mcp.js';
import {
	ensureVaultPluginConfig,
	APP_JSON_RESTART_NOTICE,
	APP_JSON_UNUSABLE_WARNING,
} from './lib/vault-plugin-config.js';
import {
	ensureVaultPlugins as ensureVaultPluginsDefault,
	VAULT_PLUGIN_REPAIR_COMMAND,
} from './lib/vault-plugin-install.js';
import {
	isVaultBackedHubType,
	resolveMemoryRoot,
	resolveTasksRootSegment,
} from './lib/memory-root.js';
import { scaffoldRulesFiles } from './lib/memory-scaffold.js';
import { discoverAgentIds as discoverDeployedAgentIds } from './lib/agent-discovery.js';
import { ensureCustomFiles } from './lib/custom-files.js';
import { removeRetiredHubSkills } from './lib/skills.js';
import {
	NIGHTLY_DREAMING_TASK_NAME,
	computeNightlyDreamingTaskName,
	registerNightlyDreamingTask as registerNightlyDreamingTaskDefault,
	queryNightlyDreamingTaskXml as queryNightlyDreamingTaskXmlDefault,
	planNightlyDreamingRefresh,
	removeNightlyDreamingTask as removeNightlyDreamingTaskDefault,
	isNightlyDreamingTaskRegistered as isNightlyDreamingTaskRegisteredDefault,
} from './lib/nightly-dreaming.js';
import {
	offerTaskCliPermissions as offerTaskCliPermissionsDefault,
	taskPermissionQuestion,
} from './lib/task-permission.js';
import {
	defineQuestion,
	stampSetupCompleted,
	unusableWorkspaceConfigMessage,
} from './lib/setup-questions.js';
import { failuresOf, warningsOf } from './lib/setup-step-result.js';
import {
	readHubConfig,
	resolveHubType,
	hubTypeQuestion,
} from './lib/hub-tier.js';

// Re-exported: these used to live here, and callers import them from setup.js.
export { readHubConfig, resolveHubType };
import { createMaskableOutput } from './lib/masked-output.js';
import { ensureHubRootDepsInstalled as ensureHubRootDepsInstalledDefault } from './lib/hub-root-install.js';
import {
	runSetupTipStep as runSetupTipStepDefault,
	tipQuestion,
} from './lib/tips.js';
import {
	printTrialNotice,
	runErrorReportOptIn,
	runErrorReportsFlag,
	errorReportQuestion,
} from './lib/error-report-optin.js';
import {
	offerOptionalSkillsInstall as offerOptionalSkillsInstallDefault,
	optionalSkillsInstallQuestion,
} from './lib/optional-skills-setup.js';
import {
	installCrashReporter,
	reportSetupFailure,
	reportFailedSetupSteps,
} from './lib/error-sources.js';
import { hubTypesWith } from './lib/tier-descriptor.js';
import {
	ensureLabelsInRepos,
	labelsNote,
	projectRepos,
} from './lib/github-labels.js';
import { npmCommand } from './lib/npm-command.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Import a lib module that only some hub tiers ship. Returns null when the
 * module is not in this hub; any other load error is thrown.
 *
 * @param {string} specifier  Relative to this file, e.g. './lib/vault-index.js'.
 */
async function importIfShipped(specifier) {
	try {
		return await import(specifier);
	} catch (err) {
		const file = specifier.slice(specifier.lastIndexOf('/') + 1);
		if (err?.code === 'ERR_MODULE_NOT_FOUND' && err.message.includes(file)) {
			return null;
		}
		throw err;
	}
}

/** Run position of a setup plugin that does not export `setupOrder`. */
export const DEFAULT_SETUP_ORDER = 50;

/**
 * Setup runs plugins in two phases. A plugin runs in the `tier` phase (the
 * tier-plugin step, mid-setup) unless it exports `setupPhase = 'last'`, which
 * puts it after the optional skills and before the summary. Its questions
 * follow the same split in `--questions`.
 */
export const SETUP_PHASE_TIER = 'tier';
export const SETUP_PHASE_LAST = 'last';

/** The hub types whose tier-plugin step runs; the last-phase step follows it. */
const LAST_PLUGIN_HUB_TYPES = ['dev:sub', 'dev:graph', 'ops'];

/**
 * Imports the given plugin files and returns them in run order. A plugin sets
 * its place with `export const setupOrder = <number>` (lower runs first;
 * DEFAULT_SETUP_ORDER when absent); equal values keep filename order. A tier
 * plugin that builds on a base plugin sets a later number than the base, so the
 * order is stated in the plugins and does not depend on their file names.
 *
 * @param {string} libDir
 * @param {string[]} pluginFiles  Sorted "*.setup-plugin.js" file names.
 * @param {string} [phase]  Only the plugins of this phase (see SETUP_PHASE_*).
 * @returns {Promise<Array<{file: string, mod: object, order: number}>>}
 */
export async function loadSetupPlugins(
	libDir,
	pluginFiles,
	phase = SETUP_PHASE_TIER,
) {
	const loaded = [];
	for (const file of pluginFiles) {
		const mod = await import(pathToFileURL(path.join(libDir, file)).href);
		if ((mod.setupPhase ?? SETUP_PHASE_TIER) !== phase) continue;
		const order = Number.isFinite(mod.setupOrder)
			? mod.setupOrder
			: DEFAULT_SETUP_ORDER;
		loaded.push({ file, mod, order });
	}
	return loaded.sort((a, b) => a.order - b.order);
}

/**
 * Manifest-driven, not hardcoded: some hub tiers ship one or more additional
 * setup steps as self-contained plugin modules under lib/ (filename
 * convention: "*.setup-plugin.js"). deployExtras() only copies plugin files
 * into non-free hub tiers (see pipelines/deploy/lib/extras.js); a free "dev"
 * hub never receives any of them, and its own setup wizard always writes
 * hubType: 'dev', so it can never reach the branch below that would call this
 * loader. This keeps setup.js itself generic and free of any tier-specific
 * feature names.
 *
 * Discovers every plugin file present on disk and runs each one in turn, in the
 * order loadSetupPlugins() gives (each plugin's `setupOrder`, then file name),
 * with the same opts, awaiting each before starting the next. This mirrors
 * doctor.js's checkOptionalTierReadiness(), which runs every
 * "*.doctor-plugin.js" file. A hub ships several: an ops hub ships
 * dev-sub.setup-plugin.js (the paid-tier base) and ops.setup-plugin.js, and a
 * hub built with --with-graphify also ships dev-graph.setup-plugin.js. Every
 * one must run; a tier's base setup is not optional because an add-on exists.
 *
 * @param {object} opts  Forwarded unchanged to every discovered plugin's run(opts) —
 *   each plugin destructures only the properties it needs, so passing the
 *   union of every tier's opts to every plugin is safe (unused properties on
 *   a destructured parameter object are simply ignored).
 * @param {object} [deps]
 * @param {string} [deps.libDir]  Directory to scan for "*.setup-plugin.js" files.
 *   Defaults to this file's own lib/ dir (production). Overridable for testing.
 * @param {string} [deps.phase]  Run only the plugins of this phase (default
 *   `tier`; see SETUP_PHASE_*).
 * @returns {Promise<{failures: Array<{step: string, message: string}>, warnings: Array<{step: string, message: string, summary: string}>}>}
 *   The steps that failed and the advisory warnings, across every plugin (each
 *   plugin's run() returns a result; see lib/setup-step-result.js). Both are
 *   empty when every step finished. A plugin that returns nothing is treated as
 *   having neither.
 */
export async function defaultSetupTierPlugin(
	opts,
	{ libDir = path.join(__dirname, 'lib'), phase = SETUP_PHASE_TIER } = {},
) {
	let pluginFiles;
	try {
		pluginFiles = fs
			.readdirSync(libDir)
			.filter((f) => f.endsWith('.setup-plugin.js'))
			.sort();
	} catch {
		pluginFiles = [];
	}
	const failures = [];
	const warnings = [];
	for (const { mod } of await loadSetupPlugins(libDir, pluginFiles, phase)) {
		const result = await mod.run(opts);
		failures.push(...failuresOf(result));
		warnings.push(...warningsOf(result));
	}
	return { failures, warnings };
}

/**
 * The questions every discovered "*.setup-plugin.js" would ask, in the same
 * order defaultSetupTierPlugin() runs the plugins. A plugin describes its own
 * questions by exporting `questions(opts)` (opts is the same object its run()
 * receives, minus the prompt helpers); a plugin that asks nothing exports none.
 * setup.js never names a plugin's questions.
 *
 * @param {object} opts
 * @param {object} [deps]
 * @param {string} [deps.libDir]
 * @returns {Promise<object[]>}
 */
export async function defaultSetupTierPluginQuestions(
	opts,
	{ libDir = path.join(__dirname, 'lib'), phase = SETUP_PHASE_TIER } = {},
) {
	let pluginFiles;
	try {
		pluginFiles = fs
			.readdirSync(libDir)
			.filter((f) => f.endsWith('.setup-plugin.js'))
			.sort();
	} catch {
		pluginFiles = [];
	}
	const out = [];
	for (const { mod } of await loadSetupPlugins(libDir, pluginFiles, phase)) {
		if (typeof mod.questions === 'function') {
			out.push(...(await mod.questions(opts)));
		}
	}
	return out;
}
// Source-repo agents/profiles/ dir, relative to this script's own location (not cliOutputRoot).
// Present when running `npm run setup` from inside the profiles source repository itself.
// Absent in a deployed hub (agents/profiles/ is a source-repo-only concept there).
const SOURCE_PROFILES_ROOT = path.resolve(
	__dirname,
	'..',
	'..',
	'agents',
	'profiles',
);

// ── Claude Code statusline (exported for testing) ──────────────────────────────

/**
 * Filenames this feature copies to $HOME/.claude/, one per platform family.
 * Windows gets a native PowerShell port (statusline-command.ps1) rather than
 * the bash script: Claude Code's statusLine setting has no exec form (unlike
 * hooks), so the configured command always runs through a shell, and on
 * Windows that shell cannot resolve `bash` on its own child-process PATH even
 * when Git Bash is installed. This hub's own documented constraint
 * (skills/agent-foundations/reference/environment.md, "Windows + PowerShell") requires
 * status-line scripts to be .ps1 on Windows, never .sh invoked through a
 * shell that may not have bash resolvable.
 */
export const STATUSLINE_SCRIPT_FILENAME_UNIX = 'statusline-command.sh';
export const STATUSLINE_SCRIPT_FILENAME_WINDOWS = 'statusline-command.ps1';

/**
 * statusLine command value for non-Windows platforms — unchanged from the
 * pre-existing behaviour. `~` is bash/zsh shell-expansion syntax, resolved
 * correctly by the shell Claude Code spawns to run shell-form statusLine
 * commands on Mac/Linux.
 */
export const STATUSLINE_COMMAND_UNIX = `bash ~/.claude/${STATUSLINE_SCRIPT_FILENAME_UNIX}`;

/**
 * Resolve the filename this feature copies to $HOME/.claude/ for a given
 * platform.
 *
 * @param {NodeJS.Platform} [platform] Defaults to the real process.platform.
 * @returns {string}
 */
export function resolveStatuslineScriptFilename(platform = process.platform) {
	return platform === 'win32'
		? STATUSLINE_SCRIPT_FILENAME_WINDOWS
		: STATUSLINE_SCRIPT_FILENAME_UNIX;
}

/**
 * Absolute path to the canonical shipped statusline script, resolved
 * relative to this file's own location (not cliOutputRoot/hubRoot) — same
 * convention other tier-gated setup plugin files use for their own
 * script-path resolution, so this works identically whether setup.js is
 * running from the source repo or from a deployed hub's own copy of
 * pipelines/deploy/setup.js.
 *
 * @param {NodeJS.Platform} [platform] Defaults to the real process.platform.
 * @returns {string}
 */
export function resolveStatuslineScriptSourcePath(platform = process.platform) {
	return path.join(__dirname, 'lib', resolveStatuslineScriptFilename(platform));
}

/**
 * Build the exact statusLine command string for a given $HOME and platform.
 * Non-Windows: unchanged bash-form command (`~` shell-expansion). Windows:
 * `~` does not reliably expand outside bash, so the absolute installed script
 * path is baked in and invoked directly via `powershell -NoProfile -File`
 * (the pattern Claude Code's own docs use for a Windows statusLine script:
 * https://code.claude.com/docs/en/statusline).
 *
 * @param {string} homeDir
 * @param {NodeJS.Platform} [platform] Defaults to the real process.platform.
 * @returns {string}
 */
export function buildStatuslineCommand(homeDir, platform = process.platform) {
	if (platform === 'win32') {
		const scriptPath = path.join(
			homeDir,
			'.claude',
			STATUSLINE_SCRIPT_FILENAME_WINDOWS,
		);
		return `powershell -NoProfile -File "${scriptPath}"`;
	}
	return STATUSLINE_COMMAND_UNIX;
}

/**
 * Build the exact statusLine settings.json entry this feature installs.
 *
 * @param {string} homeDir
 * @param {NodeJS.Platform} [platform] Defaults to the real process.platform.
 * @returns {{type: 'command', command: string}}
 */
export function buildStatuslineSettingsEntry(
	homeDir,
	platform = process.platform,
) {
	return {
		type: 'command',
		command: buildStatuslineCommand(homeDir, platform),
	};
}

/**
 * Is the given settings.json `statusLine` value an entry of this feature: its
 * command is the one setup writes, or the bash command setup wrote on Windows
 * before it used PowerShell there? Any other value is the user's own and is
 * never replaced without the overwrite question.
 *
 * @param {object|string|undefined|null} statusLineEntry
 * @param {string} homeDir
 * @param {NodeJS.Platform} [platform] Defaults to the real process.platform.
 * @returns {boolean}
 */
export function isAgistraStatusline(
	statusLineEntry,
	homeDir,
	platform = process.platform,
) {
	return (
		!!statusLineEntry &&
		typeof statusLineEntry === 'object' &&
		[
			buildStatuslineCommand(homeDir, platform),
			STATUSLINE_COMMAND_UNIX,
		].includes(statusLineEntry.command)
	);
}

const STATUSLINE_INSTALL_QUESTION = defineQuestion({
	id: 'statusline_install',
	prompt:
		'Install the Claude Code statusline (context/rate-limit/cost visibility in your terminal)?',
	type: 'yes/no',
	default: true,
});

function statuslineOverwriteQuestion(existingStatusLine) {
	return defineQuestion({
		id: 'statusline_overwrite',
		prompt: `  An existing statusLine command is already configured (${JSON.stringify(existingStatusLine)}). Overwrite it with the Agistra statusline?`,
		type: 'yes/no',
		default: false,
		when: { id: 'statusline_install', equals: true },
	});
}

function statuslineUpdateQuestion({
	writeScript,
	writeSettings,
	scriptTargetPath,
	settingsPath,
	scriptExists,
}) {
	const changes = [];
	if (writeScript)
		changes.push(`write the shipped script to ${scriptTargetPath}`);
	if (writeSettings) {
		changes.push(`update the statusLine entry in ${settingsPath}`);
	}
	const replaced =
		writeScript && scriptExists
			? ' Changes made to the script by hand are replaced.'
			: '';
	return defineQuestion({
		id: 'statusline_update',
		prompt: `  The Agistra statusline is not up to date. Setup will ${changes.join(' and ')}, outside the hub folder.${replaced} Update it?`,
		type: 'yes/no',
		default: false,
	});
}

/**
 * Compare the two files in the user's Claude Code folder with what setup would
 * write. Reads only. Line endings do not matter to PowerShell; a shell script
 * with CRLF line endings does not run, so there they count.
 */
function inspectStatusline({
	fsMod,
	homeDir,
	platform,
	scriptSourcePath,
	statusLine,
}) {
	const claudeDir = path.join(homeDir, '.claude');
	const state = {
		claudeDir,
		settingsPath: path.join(claudeDir, 'settings.json'),
		scriptTargetPath: path.join(
			claudeDir,
			resolveStatuslineScriptFilename(platform),
		),
		entry: buildStatuslineSettingsEntry(homeDir, platform),
	};
	// Only the keys setup writes count. Any other key in the entry is the user's.
	state.writeSettings = Object.entries(state.entry).some(
		([key, value]) => statusLine?.[key] !== value,
	);
	try {
		state.scriptSource = fsMod.readFileSync(scriptSourcePath, 'utf-8');
	} catch (err) {
		return { ...state, sourceError: err.message };
	}
	let installedScript = null;
	if (fsMod.existsSync(state.scriptTargetPath)) {
		try {
			installedScript = fsMod.readFileSync(state.scriptTargetPath, 'utf-8');
		} catch (err) {
			return { ...state, scriptError: err.code ?? err.message };
		}
	}
	const comparable = (text) =>
		platform === 'win32' ? text?.replace(/\r\n/g, '\n') : text;
	state.scriptExists = installedScript !== null;
	state.writeScript =
		comparable(installedScript) !== comparable(state.scriptSource);
	return state;
}

/**
 * Write the files that differ, the script first. A write that fails (read-only
 * file, no permission, full disk) stops there and is returned, not thrown, so
 * the rest of setup still runs.
 *
 * @returns {{written: string[], error?: string}}
 */
function writeStatuslineFiles(fsMod, state, settingsRead, ownEntry) {
	const planned = [
		...(state.writeScript ? [state.scriptTargetPath] : []),
		...(state.writeSettings ? [state.settingsPath] : []),
	];
	const written = [];
	try {
		fsMod.mkdirSync(state.claudeDir, { recursive: true });
		if (state.writeScript) {
			fsMod.writeFileSync(state.scriptTargetPath, state.scriptSource, 'utf-8');
			written.push(state.scriptTargetPath);
		}
		if (state.writeSettings) {
			const updated = {
				...(settingsRead.settings ?? {}),
				statusLine: { ...ownEntry, ...state.entry },
			};
			fsMod.writeFileSync(
				state.settingsPath,
				statuslineSettingsText(updated, settingsRead),
				'utf-8',
			);
			written.push(state.settingsPath);
		}
	} catch (err) {
		const missed = planned.slice(written.length);
		const done = written.length
			? `Written: ${written.join(', ')}.`
			: 'Nothing was written.';
		return {
			written,
			error: `could not write ${missed[0]}: ${err.message}. ${done} Not written: ${missed.join(', ')}.`,
		};
	}
	return { written };
}

/** settings.json text that keeps the file's indentation and line endings. */
function statuslineSettingsText(settings, { raw, indent }) {
	const body = (raw ?? '').trim();
	if (!body) return stringifySettings(settings, indent, 2);
	const oneLine = !body.includes('\n') && body !== '{}';
	let text = stringifySettings(settings, oneLine ? 0 : indent, 2);
	if (!raw.endsWith('\n')) text = text.slice(0, -1);
	if (raw.includes('\r\n')) text = text.replace(/\n/g, '\r\n');
	return raw.startsWith('\uFEFF') ? `\uFEFF${text}` : text;
}

/**
 * The questions maybeInstallStatusline would ask for this home directory: none
 * when a file cannot be read or both are current.
 *
 * @returns {object[]}
 */
export function statuslineQuestions({
	fsMod,
	homeDir,
	platform = process.platform,
	scriptSourcePath = resolveStatuslineScriptSourcePath(platform),
}) {
	const settingsRead = readSettingsForMerge(
		path.join(homeDir, '.claude', 'settings.json'),
		{ fsMod },
	);
	if (settingsRead.status === 'unusable') return [];
	const existing = settingsRead.settings?.statusLine;
	if (!isAgistraStatusline(existing, homeDir, platform)) {
		return existing
			? [STATUSLINE_INSTALL_QUESTION, statuslineOverwriteQuestion(existing)]
			: [STATUSLINE_INSTALL_QUESTION];
	}
	const state = inspectStatusline({
		fsMod,
		homeDir,
		platform,
		scriptSourcePath,
		statusLine: existing,
	});
	if (state.sourceError || state.scriptError) return [];
	return state.writeScript || state.writeSettings
		? [statuslineUpdateQuestion(state)]
		: [];
}

/**
 * Interactive install/update step for the Claude Code statusline feature —
 * tier-agnostic, called unconditionally for every hubType (same "applies
 * uniformly across hub tiers, not gated by hubType" precedent as the
 * nightly-dreaming block below). Platform-conditional on script *shape*
 * (bash .sh vs native PowerShell .ps1 — see resolveStatuslineScriptFilename),
 * but not platform-gated as a whole feature: it still installs on every
 * platform, just with the platform-appropriate script and command.
 *
 * Both files are outside the hub folder, so nothing there is written without a
 * yes: the install questions the first time, one update question on a rerun.
 * Only a file that differs is written, and one that cannot be read is never
 * written over.
 *
 * All filesystem access goes through the same injectable fsMod the rest of
 * createRun() already uses — this keeps the step fully mockable in tests and
 * ensures a mocked fsMod can never leak a write onto the real machine's
 * $HOME, regardless of what homeDir string is used to build paths.
 *
 * A missing/unreadable script source (e.g. a broken deploy) warns and skips
 * rather than throwing — this step must never crash the rest of the wizard,
 * same non-fatal posture as the nightly Scheduled Task registration failure
 * warning below.
 *
 * @param {object} opts
 * @param {function(string, boolean=): Promise<boolean>} opts.askYN
 * @param {object} opts.fsMod  Injectable fs module.
 * @param {string} opts.homeDir  Absolute path to $HOME.
 * @param {string} opts.scriptSourcePath  Absolute path to the canonical shipped script.
 * @param {NodeJS.Platform} [opts.platform]  Defaults to the real process.platform.
 * @param {function(string): void} [opts.log]
 * @returns {Promise<{installed: boolean, current?: boolean, declinedUpdate?: boolean, skippedExisting?: boolean, refreshed?: boolean, writeFailed?: boolean, error?: string}>}
 */
export async function maybeInstallStatusline({
	askYN,
	fsMod,
	homeDir,
	scriptSourcePath,
	platform = process.platform,
	log = (s) => process.stdout.write(s),
}) {
	const settingsPath = path.join(homeDir, '.claude', 'settings.json');

	// A settings file that does not parse is never rewritten: it would lose every
	// other key the user has in it. Skip the install and say why.
	const settingsRead = readSettingsForMerge(settingsPath, { fsMod });
	if (settingsRead.status === 'unusable') {
		const reason = unusableSettingsMessage(
			settingsPath,
			settingsRead.reason,
			'The statusline was not installed.',
		);
		log(`  WARNING: ${reason}\n`);
		return { installed: false, error: reason };
	}
	const existingStatusLine = settingsRead.settings?.statusLine;
	const alreadyInstalledByThisMechanism = isAgistraStatusline(
		existingStatusLine,
		homeDir,
		platform,
	);

	if (!alreadyInstalledByThisMechanism) {
		const wantsInstall = await askYN(
			STATUSLINE_INSTALL_QUESTION.prompt,
			STATUSLINE_INSTALL_QUESTION.default,
			STATUSLINE_INSTALL_QUESTION,
		);
		if (!wantsInstall) return { installed: false };

		if (existingStatusLine) {
			const overwriteQuestion = statuslineOverwriteQuestion(existingStatusLine);
			const overwrite = await askYN(
				overwriteQuestion.prompt,
				overwriteQuestion.default,
				overwriteQuestion,
			);
			if (!overwrite) {
				log(
					'  Skipping statusline install — existing statusLine command left untouched.\n',
				);
				return { installed: false, skippedExisting: true };
			}
		}
	}

	const state = inspectStatusline({
		fsMod,
		homeDir,
		platform,
		scriptSourcePath,
		statusLine: existingStatusLine,
	});
	const { scriptTargetPath, writeScript, writeSettings } = state;
	if (state.sourceError) {
		log(
			`  WARNING: could not read the statusline script (${state.sourceError}) — skipping install.\n`,
		);
		return { installed: false, error: state.sourceError };
	}
	if (state.scriptError) {
		const reason = `${scriptTargetPath} was left untouched: it could not be read (${state.scriptError}). The statusline was not installed.`;
		log(`  WARNING: ${reason}\n`);
		return { installed: false, error: reason };
	}

	if (alreadyInstalledByThisMechanism) {
		if (!writeScript && !writeSettings) {
			log(`  Statusline is current → ${scriptTargetPath}. Nothing written.\n`);
			return { installed: false, current: true };
		}
		const question = statuslineUpdateQuestion(state);
		if (!(await askYN(question.prompt, question.default, question))) {
			log(
				`  Statusline left as it is. To get the update later, run ${npmCommand(platform)} run setup again and answer yes.\n`,
			);
			return { installed: false, declinedUpdate: true };
		}
	}

	const { written, error } = writeStatuslineFiles(
		fsMod,
		state,
		settingsRead,
		alreadyInstalledByThisMechanism ? existingStatusLine : {},
	);
	if (error) {
		log(`  WARNING: ${error}\n`);
		return { installed: false, writeFailed: true, error };
	}
	log(
		`  Statusline ${alreadyInstalledByThisMechanism ? 'updated' : 'installed'} → ${written.join(', ')}\n`,
	);
	return { installed: true, refreshed: alreadyInstalledByThisMechanism };
}

/**
 * Create <hubRoot>/projects when it is missing.
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {object} [opts.fsMod]
 * @returns {string} one-line outcome for the setup log
 */
export function ensureProjectsDir({ hubRoot, fsMod = fs }) {
	const dir = path.join(hubRoot, 'projects');
	if (fsMod.existsSync(dir)) return `projects/ already present → ${dir}`;
	fsMod.mkdirSync(dir, { recursive: true });
	return `projects/ created → ${dir}`;
}

// ── Pure helpers (exported for testing) ───────────────────────────────────────

/**
 * Detect which platform agent directories are present in the given root.
 *
 * @param {string} root  Absolute path to the workspace root.
 * @returns {{ claude: boolean, cursor: boolean, github: boolean }}
 */
export function detectPlatforms(root) {
	return {
		claude: fs.existsSync(path.join(root, '.claude', 'agents')),
		cursor: fs.existsSync(path.join(root, '.cursor', 'agents')),
		github: fs.existsSync(path.join(root, '.github', 'agents')),
	};
}

/**
 * Discover known agent IDs at runtime, without hardcoding the list.
 *
 * Tries, in order:
 *   1. agents/profiles/*-workspace directories next to this script (source-repo run) —
 *      e.g. agents/profiles/architect-workspace → id "architect".
 *   2. Deployed-hub agent directories under cliOutputRoot — .claude/agents/*.md,
 *      .cursor/agents/*.md, .github/agents/*.agent.md, .codex/agents/*.toml —
 *      whichever are present (lib/agent-discovery.js).
 *
 * Returns a sorted, de-duplicated array of lowercase agent IDs. Empty array if
 * neither source is available (never throws).
 *
 * @param {string} cliOutputRoot  Absolute path to the workspace root being configured.
 * @param {object} fsMod          Injectable fs module (real fs or an in-memory mock).
 * @returns {string[]}
 */
export function discoverAgentIds(cliOutputRoot, fsMod) {
	const ids = new Set();

	// 1. Source-repo profiles/*-workspace dirs
	if (fsMod.existsSync(SOURCE_PROFILES_ROOT)) {
		try {
			for (const name of fsMod.readdirSync(SOURCE_PROFILES_ROOT)) {
				const match = /^(.+)-workspace$/i.exec(name);
				if (match) ids.add(match[1].trim().toLowerCase());
			}
		} catch {
			// Unreadable profiles/ dir — fall through to deployed-hub discovery
		}
	}

	// 2. Deployed-hub agent directories: every installed adapter's folder
	for (const id of discoverDeployedAgentIds({
		hubRoot: cliOutputRoot,
		fsMod,
	})) {
		ids.add(id.trim().toLowerCase());
	}

	return [...ids].sort();
}

/**
 * Check whether the `gh` CLI is installed and authenticated.
 *
 * Used by the GitHub-workflow opt-in question during setup. Never blocks
 * setup from completing — callers decide how to surface the result (warn,
 * not exit).
 *
 * @param {function(string, string[], object): void} [execFn]
 *   Injectable exec function for testing. Defaults to execFileSync.
 * @returns {{ installed: boolean, authenticated: boolean }}
 */
export function checkGhCli(execFn = execFileSync, config) {
	// With trackers per project, GitHub is what this step is about; otherwise
	// the hub's own tracker.
	const tracker = hasProjectTrackers(config)
		? selectTracker({}).tracker
		: activeTracker();
	return tracker.detect({ execFn, timeout: PROBE_TIMEOUT_MS });
}

/**
 * Build the shared personalisation body text from a workspace config object.
 * Used by both the Cursor and GitHub generators.
 *
 * @param {object} config  Parsed workspace.config.json object.
 * @returns {string}
 */
export function buildPersonalisationContent(config) {
	const lines = [];

	// User identity
	lines.push('## Workspace Identity');
	lines.push('');
	lines.push(`- **Name:** ${config.user?.name ?? ''}`);
	lines.push(`- **Role:** ${config.user?.role ?? ''}`);
	lines.push(`- **Organisation:** ${config.org ?? ''}`);

	// Agent display names
	const agents = config.agents ?? {};
	const agentEntries = Object.entries(agents);
	if (agentEntries.length > 0) {
		lines.push('');
		lines.push('## Agent Display Names');
		lines.push('');
		for (const [id, { displayName }] of agentEntries) {
			lines.push(`- **${id}:** ${displayName}`);
		}
	}

	// Remote team
	const rt = config.remoteTeam;
	if (rt?.enabled) {
		lines.push('');
		lines.push('## Remote Team');
		lines.push('');
		lines.push(`- **Remote team name:** ${rt.name ?? ''}`);
		lines.push(`- **Remote agent name:** ${rt.agentName ?? ''}`);

		const handle = rt.telegram?.handle;
		if (handle) {
			lines.push(`- **Telegram handle:** ${handle}`);
		}
	}

	return lines.join('\n');
}

const GENERATED_HEADER =
	'<!-- Generated by setup.js — do not edit manually -->';

/**
 * Generate .cursor/rules/workspace-identity.mdc for the given workspace root.
 *
 * @param {string} root    Absolute path to the workspace root.
 * @param {object} config  Parsed workspace.config.json object.
 */
export function generateCursorIdentity(root, config) {
	const rulesDir = path.join(root, '.cursor', 'rules');
	fs.mkdirSync(rulesDir, { recursive: true });

	const frontmatter = [
		'---',
		'description: Workspace identity and personalisation for Cursor agents',
		'alwaysApply: true',
		'---',
	].join('\n');

	const body = buildPersonalisationContent(config);
	const content = `${GENERATED_HEADER}\n${frontmatter}\n\n${body}\n`;

	fs.writeFileSync(
		path.join(rulesDir, 'workspace-identity.mdc'),
		content,
		'utf-8',
	);
}

/**
 * Generate .github/copilot-instructions.md for the given workspace root.
 *
 * @param {string} root    Absolute path to the workspace root.
 * @param {object} config  Parsed workspace.config.json object.
 */
export function generateGithubCopilotInstructions(root, config) {
	const githubDir = path.join(root, '.github');
	fs.mkdirSync(githubDir, { recursive: true });

	const body = buildPersonalisationContent(config);
	const content = `${GENERATED_HEADER}\n\n${body}\n`;

	fs.writeFileSync(
		path.join(githubDir, 'copilot-instructions.md'),
		content,
		'utf-8',
	);
}

// ── Setup questions (exported for `--questions`, `--answers` and tests) ───────

function nightlyDreamingQuestion(prevEnabled) {
	return defineQuestion({
		id: 'nightly_dreaming',
		prompt: 'Enable nightly automated end-of-day memory consolidation?',
		type: 'yes/no',
		default: prevEnabled,
	});
}

/**
 * Store the Telegram bot token the way setup records it: in the hub's
 * gitignored .env (TELEGRAM_BOT_TOKEN), never in workspace.config.json. A
 * token an older setup left in the config is moved out first.
 */
function storeTelegramBotToken({ hubRoot, fsMod = fs }, value) {
	migrateTelegramBotToken({ hubRoot, fsMod });
	storeTelegramBotTokenInEnv({ hubRoot, fsMod }, value);
}

/**
 * A Telegram bot token is already stored: in .env, or still in the config
 * (setup moves that one to .env before it asks).
 */
function hasStoredTelegramBotToken(hubRoot, prev, fsMod = fs) {
	return (
		readTelegramBotToken({ hubRoot, fsMod }) !== null ||
		configHoldsTelegramBotToken(prev)
	);
}

export const TELEGRAM_IDS_PATTERN = '^\\s*\\d+(?:[\\s,]+\\d+)*\\s*$';

/**
 * Parse the allowed-senders answer into a list of numeric ID strings, or null
 * when the answer is empty or holds anything that is not a numeric ID.
 *
 * @param {unknown} answer
 * @returns {string[]|null}
 */
export function parseTelegramIds(answer) {
	const text = String(answer ?? '');
	if (!new RegExp(TELEGRAM_IDS_PATTERN).test(text)) return null;
	return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

/**
 * The questions setup.js itself asks before the tier plugins run, keyed by name.
 * run() takes its prompt text and default from these objects, so the interactive
 * wizard and the question listing cannot drift apart.
 *
 * @param {object} o
 * @param {object} [o.prev]      The existing workspace.config.json, if any.
 * @param {string[]} [o.agentIds]
 */
export function buildCoreQuestions({ prev = {}, agentIds = [] } = {}) {
	const prevRemoteTeam = prev.remoteTeam ?? {};
	const remote = { id: 'remote_team', equals: true };
	const telegram = [remote, { id: 'remote_telegram', equals: true }];
	return {
		userName: defineQuestion({
			id: 'user_name',
			prompt: 'Your name',
			default: prev.user?.name ?? '',
			required: true,
		}),
		userRole: defineQuestion({
			id: 'user_role',
			prompt: 'Your role (e.g. Technical Lead)',
			default: prev.user?.role ?? 'Technical Lead',
		}),
		org: defineQuestion({
			id: 'org_name',
			prompt: 'Organisation or team name',
			default: prev.org ?? '',
			required: true,
		}),
		agentNames: agentIds.map((id) =>
			Object.assign(
				defineQuestion({
					id: `agent_display_name_${id}`,
					prompt: `Display name for ${id} (optional)`,
					default: prev.agents?.[id]?.displayName ?? '',
				}),
				{ agentId: id },
			),
		),
		remoteTeam: defineQuestion({
			id: 'remote_team',
			prompt: 'Do you work with a remote team?',
			type: 'yes/no',
			default: prevRemoteTeam.enabled === true,
		}),
		remoteTeamName: defineQuestion({
			id: 'remote_team_name',
			prompt: 'Remote team name',
			default: prevRemoteTeam.name ?? 'Remote Team',
			when: remote,
		}),
		remoteAgentName: defineQuestion({
			id: 'remote_agent_name',
			prompt: 'Remote agent name',
			default: prevRemoteTeam.agentName ?? 'Remote Agent',
			when: remote,
		}),
		remoteTelegram: defineQuestion({
			id: 'remote_telegram',
			prompt: 'Does the remote team use Telegram?',
			type: 'yes/no',
			default: prevRemoteTeam.telegram != null,
			when: remote,
		}),
		telegramHandle: defineQuestion({
			id: 'telegram_handle',
			prompt: 'Telegram bot handle (e.g. @mybot)',
			default: prevRemoteTeam.telegram?.handle ?? '',
			required: true,
			when: telegram,
		}),
		telegramToken: defineQuestion({
			id: 'telegram_bot_token',
			prompt: 'Telegram bot token (from @BotFather)',
			secret: true,
			when: telegram,
			store: storeTelegramBotToken,
		}),
		telegramKeepToken: defineQuestion({
			id: 'telegram_keep_stored_token',
			prompt: 'Telegram bot token already stored. Keep it?',
			type: 'yes/no',
			default: true,
			when: telegram,
		}),
		telegramGroupId: defineQuestion({
			id: 'telegram_group_id',
			prompt: 'Relay group ID (e.g. -1001234567890)',
			default: prev.telegram?.relay_group_id ?? '',
			required: true,
			when: telegram,
		}),
		telegramAllowedSenders: defineQuestion({
			id: 'telegram_allowed_senders',
			prompt:
				'Telegram user IDs allowed to address the hub, comma-separated (your own ID first)',
			default: Array.isArray(prev.relay?.allowedSenders)
				? prev.relay.allowedSenders.map(String).join(', ')
				: '',
			required: true,
			nonEmpty: true,
			pattern: TELEGRAM_IDS_PATTERN,
			when: telegram,
			note: 'Numeric Telegram user IDs (bots included). The relay rejects every sender not listed; an empty list rejects everyone. Stored as relay.allowedSenders.',
		}),
		githubWorkflows: defineQuestion({
			id: 'github_workflows',
			prompt:
				'Do you intend to use GitHub-based workflows (PR creation via Builder/Tester)?',
			type: 'yes/no',
			default: (prev.githubWorkflows ?? {}).enabled === true,
		}),
		cursorRule: defineQuestion({
			id: 'cursor_identity_rule',
			prompt: 'Generate Cursor workspace identity rule?',
			type: 'yes/no',
			default: true,
		}),
		copilotInstructions: defineQuestion({
			id: 'github_copilot_instructions',
			prompt: 'Generate GitHub Copilot instructions?',
			type: 'yes/no',
			default: true,
		}),
		relayTrackingIssue: defineQuestion({
			id: 'relay_tracking_issue',
			prompt: 'Relay tracking issue (owner/repo#N)',
			default: (prev.relay ?? {}).github?.trackingIssue ?? '',
			when: remote,
		}),
	};
}

/**
 * Every question `npm run setup` can ask on this hub, in prompt order: the core
 * questions, then each tier plugin's own (via the plugin interface), then the
 * tier-agnostic steps that close the run. A question that applies only for some
 * answers carries a `when`; a step this hub's environment never reaches (no
 * Cursor directory, a non-Windows machine, an unusable settings file) is left
 * out. Reads only; writes nothing.
 *
 * @param {object} deps
 * @param {string} deps.cliOutputRoot
 * @param {Record<string, unknown>} [deps.answers]  Resolves answer-dependent
 *   steps, such as which hubType the plugins see.
 * @param {boolean} [deps.allSecrets]  Also list every secret a plugin could ask
 *   for, whatever this hub's current state (used by `--secret <id>`).
 * @returns {Promise<object[]>}
 */
export async function listSetupQuestions({
	cliOutputRoot,
	fsMod = fs,
	cliArgs = {},
	platform = process.platform,
	homeDir = os.homedir(),
	readHubConfig: readHubConfigFn = readHubConfig,
	tierPluginQuestions = defaultSetupTierPluginQuestions,
	lastPluginQuestions = (opts) =>
		defaultSetupTierPluginQuestions(opts, { phase: SETUP_PHASE_LAST }),
	tierPluginPort,
	isNightlyDreamingTaskRegistered = isNightlyDreamingTaskRegisteredDefault,
	env = process.env,
	answers = {},
	allSecrets = false,
}) {
	let prev = {};
	try {
		prev = JSON.parse(
			fsMod.readFileSync(
				path.join(cliOutputRoot, 'workspace.config.json'),
				'utf-8',
			),
		);
	} catch {
		// No readable config: a fresh hub.
	}
	const platforms = detectPlatforms(cliOutputRoot);
	const packagedHubType = readHubConfigFn()?.hubType;
	const cq = buildCoreQuestions({
		prev,
		agentIds: discoverAgentIds(cliOutputRoot, fsMod),
	});

	// The error-reports question is asked straight after the agent names, before
	// any install step, so a setup that fails later can still be reported.
	const earlyErrorQuestion = errorReportQuestion({
		hubRoot: cliOutputRoot,
		tier: earlyHubType(prev, packagedHubType),
		fsMod,
	});

	const list = [
		cq.userName,
		cq.userRole,
		cq.org,
		...cq.agentNames,
		...(earlyErrorQuestion ? [earlyErrorQuestion] : []),
		cq.remoteTeam,
		cq.remoteTeamName,
		cq.remoteAgentName,
		cq.remoteTelegram,
		cq.telegramHandle,
		...(hasStoredTelegramBotToken(cliOutputRoot, prev, fsMod)
			? [cq.telegramKeepToken]
			: []),
		cq.telegramToken,
		cq.telegramGroupId,
		cq.telegramAllowedSenders,
		cq.githubWorkflows,
	];
	if (platforms.cursor) list.push(cq.cursorRule);
	if (platforms.github)
		list.push(cq.copilotInstructions, cq.relayTrackingIssue);

	let hubType;
	if (!prev.hubType) {
		hubType = packagedHubType ?? 'dev';
	} else if (!packagedHubType || packagedHubType === prev.hubType) {
		hubType = prev.hubType;
	} else {
		list.push(hubTypeQuestion(packagedHubType));
		hubType =
			answers.correct_hub_type === false ? prev.hubType : packagedHubType;
	}

	if (platforms.claude) {
		const permission = taskPermissionQuestion({
			hubRoot: cliOutputRoot,
			fsMod,
			reAsk: Boolean(cliArgs['ask-permissions']),
		});
		if (permission) list.push(permission);
	}

	const pluginQuestionOpts = {
		hubRoot: cliOutputRoot,
		portOverride: tierPluginPort,
		platforms,
		hubType,
		readJsonSafe: (p) => readJsonSafe(p, fsMod),
		writeJsonSafe: (p, v) => writeJsonSafe(p, v, fsMod),
		cliArgs,
		allSecrets,
	};
	const tierPlugins = hubTypesWith('tierPluginQuestions').includes(hubType);
	if (tierPlugins)
		list.push(...(await tierPluginQuestions(pluginQuestionOpts)));

	list.push(...statuslineQuestions({ fsMod, homeDir, platform }));

	if (platform === 'win32') {
		const prevNightly = prev.nightlyDreaming ?? {};
		const enabled = prevNightly.enabled === true;
		const live = enabled
			? isNightlyDreamingTaskRegistered({
					taskName: prevNightly.taskName ?? NIGHTLY_DREAMING_TASK_NAME,
				})
			: false;
		if (!(enabled && live)) list.push(nightlyDreamingQuestion(enabled));
	}

	for (const q of [
		tipQuestion({ hubRoot: cliOutputRoot, fsMod, env, hubType }),
		optionalSkillsInstallQuestion({
			catalogPath: path.join(cliOutputRoot, 'skill-catalog.json'),
		}),
	]) {
		if (q) list.push(q);
	}

	// The last-phase plugins (Azure DevOps) ask after everything else, as in run().
	if (tierPlugins)
		list.push(...(await lastPluginQuestions(pluginQuestionOpts)));

	const seen = new Set();
	for (const q of list) {
		if (seen.has(q.id)) throw new Error(`Duplicate setup question id: ${q.id}`);
		seen.add(q.id);
	}
	return list;
}

/**
 * The tier the error-reports question is asked for. It is asked before the
 * tier is settled, so it follows the packaged tier when there is one.
 */
function earlyHubType(prev, packagedHubType) {
	return packagedHubType ?? prev.hubType ?? 'dev';
}

// ── Testable run factory (exported for unit tests) ─────────────────────────────

/**
 * Create a run() function with injectable I/O and filesystem.
 * Separating the run logic from the real readline/fs lets unit tests drive the
 * wizard without spawning a subprocess or touching real files.
 *
 * @param {object} deps
 * @param {function(string, string=): Promise<string>} deps.ask
 *   Prompt for a string value. Should honour a defaultValue parameter.
 * @param {function(string, boolean=): Promise<boolean>} deps.askYN
 *   Prompt for a yes/no value. Should honour a defaultYes parameter.
 * @param {function(string=): void} deps.line
 *   Print a visual section separator.
 * @param {object} deps.fsMod
 *   Injectable fs module (real fs or an in-memory mock).
 * @param {string} deps.cliOutputRoot
 *   Absolute path to the workspace root being configured.
 * @param {function(): {installed: boolean, authenticated: boolean}} [deps.checkGh]
 *   Injectable `gh` CLI probe (see checkGhCli). Defaults to the real probe.
 * @param {function(string=): ({hubType?: string}|null)} [deps.readHubConfig]
 *   Injectable packaged-tier sentinel reader (see readHubConfig). Defaults to the real
 *   reader, which reads .hub-config.json from disk (not via fsMod — see readHubConfig's
 *   own doc comment for why it is a separate, always-real-fs read).
 * @param {string} [deps.platform]
 *   Injectable process.platform, used only to pick the right `gh` CLI install
 *   instructions to print when it's missing. Defaults to the real process.platform.
 * @param {function} [deps.registerNightlyDreamingTask]
 *   Injectable nightly dreaming Scheduled Task registration (see lib/nightly-dreaming.js).
 * @param {function} [deps.removeNightlyDreamingTask]
 *   Injectable nightly dreaming Scheduled Task removal (see lib/nightly-dreaming.js).
 * @param {function} [deps.queryNightlyDreamingTaskXml]
 *   Injectable live Scheduled Task definition query (see lib/nightly-dreaming.js). Used to
 *   add the logon trigger to a task registered before it existed.
 * @param {function} [deps.isNightlyDreamingTaskRegistered]
 *   Injectable live Scheduled Task presence check (see lib/nightly-dreaming.js). Used to
 *   skip the interactive re-prompt on a true no-op re-run (config already says enabled
 *   AND the live task is still registered).
 * @param {string} [deps.homeDir]
 *   Injectable absolute path to $HOME, used only by the statusline install step below.
 *   Defaults to the real os.homedir() — tests point this at a scratch fixture directory.
 * @param {function} [deps.installStatusline]
 *   Injectable statusline install/refresh step (see maybeInstallStatusline above).
 * @param {function} [deps.ensureHubRootDepsInstalled]
 *   Injectable hub-root npm dependency install step (see lib/hub-root-install.js).
 *   Defaults to the real implementation (runs a real `npm ci`/`npm install` when
 *   node_modules/ is missing or stale). Overridable so unit tests can verify this
 *   step's own wiring (runs early, every hubType) without spawning a real npm install.
 * @param {function} [deps.offerTaskPermissions]
 *   Injectable task-CLI permission offer step (see lib/task-permission.js).
 * @param {function(): boolean} [deps.isInteractive]
 *   Injectable TTY probe. Setup has no other non-interactive mode, so a run without a
 *   TTY on both stdin and stdout never adds permission rules or records a decline.
 * @param {boolean} [deps.askPermissions]
 *   Ask about the task-CLI rules again even after a recorded decline (--ask-permissions).
 * @param {object} [deps.cliArgs]
 *   Raw parsed CLI flags (see parseCliArgs() below), forwarded verbatim into every
 *   discovered tier plugin's opts as `cliArgs` — a generic passthrough, deliberately
 *   never destructured or named here. This is how a tier plugin's own non-interactive
 *   flags (e.g. an enable/disable pair for one of that plugin's own opt-in features)
 *   reach the plugin's run() without setup.js itself ever naming that flag or the
 *   feature it controls — unlike tierPluginPort/hubType below, which setup.js's own
 *   generic wiring needs by value and so names explicitly. Defaults to {} so callers
 *   that never pass cliArgs behave exactly as before this parameter existed.
 * @param {function} [deps.runTipStep]
 *   Injectable end-of-setup tip step (see lib/tips.js runSetupTipStep).
 * @param {function} [deps.offerOptionalSkillsInstall]
 *   Injectable optional-skills opt-in install step (see
 *   lib/optional-skills-setup.js offerOptionalSkillsInstall). Tier-agnostic —
 *   see that function's own doc comment for why it differs from the
 *   dev:sub-only marketing-skills prompt it mirrors.
 * @param {function} [deps.ensureVaultPlugins]
 *   Injectable vault plugin install step (see lib/vault-plugin-install.js).
 * @param {function} [deps.buildVaultIndex]
 *   Injectable `buildVaultIndex({ vaultRoot, fsMod })` (lib/vault-index.js).
 *   Defaults to a lazy import, because free tiers do not ship that file.
 * @param {string} [deps.setupVersion]
 *   Version recorded as bootstrap.setupVersion on success. Defaults to the
 *   hub's own version (see readSetupVersion in lib/setup-questions.js).
 * @returns {function(): Promise<void>}
 */
export function createRun({
	ask,
	askYN,
	askSecret,
	line,
	fsMod,
	cliOutputRoot,
	checkGh = checkGhCli,
	ensureStatusLabels = ensureLabelsInRepos,
	readHubConfig: readHubConfigFn = readHubConfig,
	setupTierPlugin = defaultSetupTierPlugin,
	setupLastPlugin = (opts) =>
		defaultSetupTierPlugin(opts, { phase: SETUP_PHASE_LAST }),
	tierPluginPort,
	cliArgs = {},
	platform = process.platform,
	registerNightlyDreamingTask = registerNightlyDreamingTaskDefault,
	removeNightlyDreamingTask = removeNightlyDreamingTaskDefault,
	isNightlyDreamingTaskRegistered = isNightlyDreamingTaskRegisteredDefault,
	queryNightlyDreamingTaskXml = queryNightlyDreamingTaskXmlDefault,
	homeDir = os.homedir(),
	installStatusline = maybeInstallStatusline,
	ensureHubRootDepsInstalled = ensureHubRootDepsInstalledDefault,
	offerTaskPermissions = offerTaskCliPermissionsDefault,
	isInteractive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
	// The answers file's object when one stands in for the person.
	answers = null,
	askPermissions = false,
	runTipStep = runSetupTipStepDefault,
	offerOptionalSkillsInstall = offerOptionalSkillsInstallDefault,
	ensureVaultPlugins = ensureVaultPluginsDefault,
	buildVaultIndex = null,
	setupVersion,
	reportFailedSteps = reportFailedSetupSteps,
}) {
	const deps = {
		ask,
		askYN,
		askSecret,
		line,
		fsMod,
		cliOutputRoot,
		checkGh,
		ensureStatusLabels,
		readHubConfigFn,
		setupTierPlugin,
		setupLastPlugin,
		tierPluginPort,
		cliArgs,
		platform,
		registerNightlyDreamingTask,
		removeNightlyDreamingTask,
		isNightlyDreamingTaskRegistered,
		queryNightlyDreamingTaskXml,
		homeDir,
		installStatusline,
		ensureHubRootDepsInstalled,
		offerTaskPermissions,
		isInteractive,
		answers,
		askPermissions,
		runTipStep,
		offerOptionalSkillsInstall,
		ensureVaultPlugins,
		buildVaultIndex,
		setupVersion,
		reportFailedSteps,
	};

	// The steps run in this order; each is one function below. Order matters: it
	// is the order of the printed prompts, so a reorder changes which answer each
	// prompt consumes.
	return async function run() {
		const { prev, configPath } = stepLoadExistingConfig(deps);
		const q = stepBuildQuestions(deps, prev);
		stepPrintBanner();
		stepPersistInitialHubType(deps, prev, configPath);
		const { userName, userRole, orgName, agents } = await stepAskIdentity(
			deps,
			q,
		);
		await stepErrorReports(
			deps,
			prev,
			earlyHubType(prev, readHubConfigFn()?.hubType),
		);
		const hubRootDeps = stepHubRootDeps(deps);
		const { remoteTeam, telegramMcp, allowedSenders } = await stepAskRemoteTeam(
			deps,
			q,
			prev,
		);
		const githubWorkflows = await stepAskGithubWorkflows(deps, q, prev);
		const { platforms, configureCursor, configureGithub, relayBlock } =
			await stepAskPlatformsAndRelay(deps, q, prev, remoteTeam, allowedSenders);
		const hubType = await stepResolveHubType(deps, prev);
		const config = stepWriteConfig(deps, configPath, prev, {
			userName,
			userRole,
			orgName,
			hubType,
			remoteTeam,
			githubWorkflows,
			telegramMcp,
			relayBlock,
			agents,
		});
		stepScaffoldRules(deps, hubType);
		const gitignoreCovers = stepCheckGitignore(deps);
		stepWireRelayMcp(deps, config, telegramMcp, platforms);
		stepHubSettings(deps, platforms);
		stepHubMcpConfig(deps);
		stepVaultPluginConfig(deps);
		await stepVaultPlugins(deps);
		stepProjectsFolder(deps, config);
		stepCustomFolder(deps);
		stepRetiredSkills(deps);
		await stepTaskPermissions(deps, platforms);
		const tierPluginOpts = buildTierPluginOpts(deps, config, platforms);
		const { failedSteps, warnings, collectPluginFailures } =
			createFailureCollector();
		if (hubRootDeps?.repairFailed) {
			failedSteps.push({
				step: 'hub-root dependencies',
				message: hubRootDeps.error,
			});
		}
		await stepVaultIndex(deps, config, warnings);
		await stepTierPlugins(deps, config, tierPluginOpts, collectPluginFailures);
		await stepStatusline(deps, warnings);
		await stepNightlyDreaming(deps, prev, config, configPath);
		await stepFinalOutput(deps, {
			configPath,
			config,
			remoteTeam,
			configureCursor,
			configureGithub,
			gitignoreCovers,
		});
		await stepLastPlugins(deps, config, tierPluginOpts, collectPluginFailures);
		return await stepFinish(deps, failedSteps, warnings);
	};
}

/**
 * Setup step: install the hub-root npm dependencies. Runs first, before anything
 * else, on every hubType.
 */
function stepHubRootDeps({
	line,
	ensureHubRootDepsInstalled,
	cliOutputRoot,
	fsMod,
}) {
	// ── Hub-root npm dependencies ──────────────────────────────────────────────
	// Runs first, before anything else: buildPackageJson() (lib/extras.js)
	// writes this hub's own package.json unconditionally on every hubType, and
	// several steps further down (the relay MCP wiring, any tier plugin that
	// spawns the vault write guard indirectly via a prior-hub
	// migration) assume node_modules/ is already populated from it. Idempotent —
	// see lib/hub-root-install.js's own doc comment for the presence-check that
	// makes a re-run against an already-installed hub a true no-op.
	line('Hub-root dependencies ');
	return ensureHubRootDepsInstalled({ hubRoot: cliOutputRoot, fsMod });
}

/**
 * Setup step: read the existing workspace.config.json (pre-populate defaults).
 * Runs before anything is written, and throws when the file is unusable.
 * @returns {{prev: object, configPath: string}}
 */
function stepLoadExistingConfig({ cliOutputRoot, fsMod }) {
	const problem = unusableWorkspaceConfigMessage(cliOutputRoot, { fsMod });
	if (problem) throw new Error(problem);

	// A Telegram bot token an older setup wrote into workspace.config.json moves
	// to .env first, so the config every agent session reads holds no secret.
	try {
		const moved = migrateTelegramBotToken({ hubRoot: cliOutputRoot, fsMod });
		if (moved.moved) {
			process.stdout.write(
				`  Telegram bot token moved from workspace.config.json to .env; config backup without it: ${path.relative(cliOutputRoot, moved.backupPath)}\n`,
			);
		}
	} catch (err) {
		process.stdout.write(
			`  WARNING: could not move the Telegram bot token out of workspace.config.json (${err.code ?? 'error'}); run setup again\n`,
		);
	}

	// ── Read existing config (pre-populate defaults) ──────────────────────────
	const configPath = path.join(cliOutputRoot, 'workspace.config.json');
	const prev = readWorkspaceConfigFile(configPath, { fsMod }).config ?? {};
	return { prev, configPath };
}

/**
 * Setup step: build the core question set and the prompt dispatcher that
 * routes each question to the right (masked, yes/no or plain) prompt.
 */
function stepBuildQuestions(
	{ ask, askYN, askSecret, cliOutputRoot, fsMod },
	prev,
) {
	const cq = buildCoreQuestions({
		prev,
		agentIds: discoverAgentIds(cliOutputRoot, fsMod),
	});
	// A secret question always goes through the masked prompt, so a new one
	// cannot be added with an echoing prompt by accident.
	const askQ = (q, defaultValue = q.default) =>
		q.secret
			? askSecret(q.prompt, q)
			: q.type === 'yes/no'
				? askYN(q.prompt, defaultValue, q)
				: ask(q.prompt, defaultValue, q);
	return { cq, askQ };
}

/** Setup step: print the banner. */
function stepPrintBanner() {
	process.stdout.write('\n╔══════════════════════════════════════════════╗\n');
	process.stdout.write('║           Agent Workspace Setup              ║\n');
	process.stdout.write('╚══════════════════════════════════════════════╝\n');
}

/** Setup step: persist hubType before the first prompt. */
function stepPersistInitialHubType(
	{ cliOutputRoot, fsMod, readHubConfigFn },
	prev,
	configPath,
) {
	// hubType comes from the packaged sentinel and needs no answer, so persist it
	// before the first prompt: a run that stops early still leaves the tier set.
	// A stored hubType is left alone here; resolveHubType() reconciles it later.
	if (!prev.hubType) {
		fsMod.mkdirSync(cliOutputRoot, { recursive: true });
		fsMod.writeFileSync(
			configPath,
			JSON.stringify(
				{ ...prev, hubType: readHubConfigFn()?.hubType ?? 'dev' },
				null,
				2,
			) + '\n',
			'utf-8',
		);
	}
}

/**
 * Setup step: ask who the operator is, the organisation and the agent display names.
 * @returns {{userName: *, userRole: *, orgName: *, agents: object}}
 */
async function stepAskIdentity({ line }, { cq, askQ }) {
	line('You ');
	const userName = await askQ(cq.userName);
	const userRole = await askQ(cq.userRole);

	line('Organisation ');
	const orgName = await askQ(cq.org);

	line('Agent display names ');
	const agents = {};
	for (const q of cq.agentNames) {
		const displayName = await askQ(q);
		if (displayName) {
			agents[q.agentId] = { displayName };
		}
	}
	return { userName, userRole, orgName, agents };
}

/**
 * Setup step: remote team and its optional Telegram relay.
 * @returns {{remoteTeam: object, telegramMcp: (object|null), allowedSenders: (string[]|null)}}
 */
async function stepAskRemoteTeam(
	{ line, askYN, cliOutputRoot, fsMod },
	{ cq, askQ },
	prev,
) {
	const hasStoredToken = hasStoredTelegramBotToken(cliOutputRoot, prev, fsMod);
	line('Remote team ');
	const hasRemoteTeam = await askQ(cq.remoteTeam);

	let remoteTeam = { enabled: false };
	let telegramMcp = null;
	let allowedSenders = null;
	if (hasRemoteTeam) {
		const remoteTeamName = await askQ(cq.remoteTeamName);
		const remoteAgentName = await askQ(cq.remoteAgentName);
		const hasTelegram = await askQ(cq.remoteTelegram);
		if (hasTelegram) {
			const telegramHandle = await askQ(cq.telegramHandle);
			// Same pattern as the Graphify key: offer to keep a stored token
			// without printing it, and read a new one with the masked prompt.
			// The token goes to .env, never into workspace.config.json.
			const keepToken = hasStoredToken
				? await askYN(
						cq.telegramKeepToken.prompt,
						cq.telegramKeepToken.default,
						cq.telegramKeepToken,
					)
				: false;
			if (!keepToken) {
				const telegramToken = String(
					(await askQ(cq.telegramToken)) ?? '',
				).trim();
				if (telegramToken) {
					storeTelegramBotToken(
						{ hubRoot: cliOutputRoot, fsMod },
						telegramToken,
					);
				}
			}
			const telegramGroupId = await askQ(cq.telegramGroupId);
			allowedSenders = await askAllowedSenders(askQ, cq.telegramAllowedSenders);
			remoteTeam = {
				enabled: true,
				name: remoteTeamName,
				agentName: remoteAgentName,
				telegram: { handle: telegramHandle },
			};
			telegramMcp = {
				enabled: true,
				relay_group_id: telegramGroupId,
			};
		} else {
			remoteTeam = {
				enabled: true,
				name: remoteTeamName,
				agentName: remoteAgentName,
			};
		}
	}
	return { remoteTeam, telegramMcp, allowedSenders };
}

const ALLOWED_SENDERS_ATTEMPTS = 3;

/**
 * Ask for the Telegram IDs the relay accepts, re-asking on an empty answer or
 * one that is not a list of numeric IDs. An empty list is never written: after
 * the last failed attempt setup stops before it writes the config.
 *
 * @returns {Promise<string[]>}
 */
async function askAllowedSenders(askQ, question) {
	for (let attempt = 1; attempt <= ALLOWED_SENDERS_ATTEMPTS; attempt++) {
		const ids = parseTelegramIds(await askQ(question));
		if (ids) return ids;
		process.stdout.write(
			'  Enter one or more numeric Telegram user IDs, separated by commas (for example 123456789, 987654321).\n',
		);
	}
	throw new Error(
		`Setup stopped: no valid Telegram user IDs entered. The relay needs at least one allowed ID (yours first); run ${npmCommand()} run setup again and enter them.`,
	);
}

/** False only when every project has a tracker of its own that is not GitHub. */
function usesGithub(config) {
	if (!hasProjectTrackers(config)) return true;
	return projectTrackers(config).some(
		(s) => !s.ok || s.name === DEFAULT_TRACKER,
	);
}

/**
 * Setup step: GitHub workflows opt-in, with the `gh` CLI probe.
 * @returns {object} githubWorkflows config block
 */
async function stepAskGithubWorkflows(
	{ line, checkGh, platform, ensureStatusLabels, cliOutputRoot, fsMod },
	{ askQ, cq },
	prev = {},
) {
	line('GitHub workflows ');
	const wantsGithubWorkflows = await askQ(cq.githubWorkflows);
	let githubWorkflows = { enabled: false };
	// Said only to someone who wants GitHub, and before any label is created.
	if (wantsGithubWorkflows) process.stdout.write(labelsNote());
	if (wantsGithubWorkflows && !usesGithub(prev)) {
		// No project is on GitHub: no call goes there.
		githubWorkflows = { enabled: true };
	} else if (wantsGithubWorkflows) {
		const { installed, authenticated } = checkGh(undefined, prev);
		githubWorkflows = { enabled: true };
		if (!installed) {
			process.stdout.write(
				'  WARNING: `gh` CLI not found on PATH. Builder/Tester will not be able to create PRs until it is installed.\n',
			);
			if (platform === 'win32') {
				process.stdout.write(
					'  Install it with:  winget install --id GitHub.cli --source winget\n',
				);
			} else if (platform === 'darwin') {
				process.stdout.write('  Install it with:  brew install gh\n');
			} else {
				process.stdout.write(
					'  Install instructions for your platform: https://github.com/cli/cli/blob/trunk/docs/install_linux.md\n',
				);
			}
		} else if (!authenticated) {
			process.stdout.write(
				'  WARNING: `gh` CLI is installed but not authenticated. Run `gh auth login` before Builder/Tester create PRs.\n',
			);
		}
		if (installed && authenticated) {
			// Create the status labels each project's repository lacks. A
			// repository that cannot be reached is a warning; setup goes on.
			const repos = projectRepos(prev, cliOutputRoot, fsMod);
			if (repos.length === 0) {
				process.stdout.write(
					'  No project of yours is registered on GitHub yet. Its status labels are created when the project is added.\n',
				);
			} else {
				try {
					ensureStatusLabels(repos, {
						...(hasProjectTrackers(prev) && {
							tracker: selectTracker({}).tracker,
						}),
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
	return githubWorkflows;
}

/**
 * Setup step: detect deployed platforms, ask per-platform confirmations and
 * build the relay block.
 * @returns {{platforms: object, configureCursor: boolean, configureGithub: boolean, relayBlock: object}}
 */
async function stepAskPlatformsAndRelay(
	{ line, cliOutputRoot },
	{ cq, askQ },
	prev,
	remoteTeam,
	allowedSenders = null,
) {
	const prevRelay = prev.relay ?? {};
	// Detect which platforms are present
	const platforms = detectPlatforms(cliOutputRoot);

	// Ask confirmation per detected platform (skip Claude — workspace.config.json is sufficient)
	let configureCursor = false;
	let configureGithub = false;

	if (platforms.cursor) {
		line('Cursor ');
		configureCursor = await askQ(cq.cursorRule);
	}

	if (platforms.github) {
		line('GitHub ');
		configureGithub = await askQ(cq.copilotInstructions);
	}

	let relayBlock = { ...prevRelay };
	if (allowedSenders) relayBlock.allowedSenders = allowedSenders;

	if (platforms.github && remoteTeam.enabled) {
		line('GitHub relay ');
		const trackingIssue = await askQ(cq.relayTrackingIssue);
		if (trackingIssue) {
			relayBlock.github = { trackingIssue };
		}
		if (!platforms.claude && !platforms.cursor) {
			relayBlock.primaryRuntime = 'github';
		}
		process.stdout.write(
			'  Install workflow: copy pipelines/deploy/relay/adapters/github-action.yml to .github/workflows/relay-notify.yml (copy it again if you already have one)\n' +
				'  It needs the repository secret RELAY_API_TOKEN: the contents of relay/api-token, which the relay daemon creates on its first start\n',
		);
	}

	if (platforms.claude && remoteTeam.enabled && !relayBlock.primaryRuntime) {
		relayBlock.primaryRuntime = 'claude-code';
		if (relayBlock.autoDispatch === undefined) {
			relayBlock.autoDispatch = false;
		}
	}
	return { platforms, configureCursor, configureGithub, relayBlock };
}

/** Setup step: resolve the hub type (packaged sentinel versus stored value). */
async function stepResolveHubType({ askYN, readHubConfigFn }, prev) {
	// hubType controls which agent profiles are expected by `npm run doctor`.
	//   "dev"       — expects: architect, builder, tester, router (nothing else)
	//   "dev:graph" — same profiles as dev; Graphify setup and doctor checks active
	//   "dev:sub"   — expects the four dev profiles plus the subscription-only one
	//   "ops"       — expects the four dev profiles plus the subscription-only one
	// On first setup in a packaged archive, .hub-config.json (injected by the
	// packaging profile) provides the hub type rather than defaulting to "dev".
	// A stored hubType that disagrees with the packaged sentinel is never
	// silently trusted — resolveHubType() warns and asks.
	const hubType = await resolveHubType({
		prevHubType: prev.hubType,
		packagedHubType: readHubConfigFn()?.hubType,
		askYN,
		warn: (msg) => process.stdout.write(msg),
	});
	return hubType;
}

/**
 * Setup step: assemble and write workspace.config.json.
 * @returns {object} the config that was written
 */
function stepWriteConfig(
	{ cliOutputRoot, fsMod },
	configPath,
	prev,
	{
		userName,
		userRole,
		orgName,
		hubType,
		remoteTeam,
		githubWorkflows,
		telegramMcp,
		relayBlock,
		agents,
	},
) {
	// The settings setup manages: every run writes them from this run's answers,
	// and `undefined` removes one that was turned off or emptied. Every other
	// setting in the file is left as it is, so nothing has to be listed to keep it.
	const managed = {
		user: { name: userName, role: userRole },
		org: orgName,
		hubType,
		remoteTeam,
		githubWorkflows,
		telegram: telegramMcp ?? undefined,
		relay: Object.keys(relayBlock).length > 0 ? relayBlock : undefined,
		agents: Object.keys(agents).length > 0 ? agents : undefined,
	};
	// Managed settings first, then the rest in the order the file has them.
	const config = Object.fromEntries([
		...Object.entries(managed).filter(([, value]) => value !== undefined),
		// A string or number in the file holds no settings either.
		...Object.entries(typeof prev === 'object' ? prev : {}).filter(
			([key]) => !Object.hasOwn(managed, key),
		),
	]);

	fsMod.mkdirSync(cliOutputRoot, { recursive: true });
	fsMod.writeFileSync(
		configPath,
		JSON.stringify(config, null, 2) + '\n',
		'utf-8',
	);
	return config;
}

/** Setup step: scaffold the free-tier rules files (create-if-absent). */
function stepScaffoldRules({ cliOutputRoot, fsMod }, hubType) {
	// Free tiers keep permanent rules in memory/rules/ (team.md plus one file per
	// agent). Create them now, create-if-absent, so the first Session Start finds
	// them; `npm run doctor` repairs any that go missing. Vault tiers write rules
	// through `npm run memory`.
	if (!isVaultBackedHubType(hubType)) {
		try {
			const agentIds = discoverDeployedAgentIds({
				hubRoot: cliOutputRoot,
				fsMod,
			});
			if (agentIds.length > 0) {
				scaffoldRulesFiles({
					memoryRoot: resolveMemoryRoot(cliOutputRoot, hubType),
					agentIds,
					fsMod,
				});
			}
		} catch {
			// Not fatal: doctor creates any missing rules file.
		}
	}
}

/**
 * Setup step: check whether .gitignore covers the config file.
 * @returns {boolean}
 */
function stepCheckGitignore({ cliOutputRoot, fsMod }) {
	// Warn if .gitignore does not cover the config file
	const gitignorePath = path.join(cliOutputRoot, '.gitignore');
	let gitignoreCovers = false;
	if (fsMod.existsSync(gitignorePath)) {
		const gi = fsMod.readFileSync(gitignorePath, 'utf-8');
		gitignoreCovers = gi
			.split('\n')
			.some((l) => l.trim() === 'workspace.config.json');
	}
	return gitignoreCovers;
}

/** Setup step: wire the relay MCP into the detected platform configs. */
function stepWireRelayMcp(
	{ line, cliOutputRoot, fsMod, homeDir },
	config,
	telegramMcp,
	platforms,
) {
	// Wire relay MCP into detected platform configs
	if (telegramMcp) {
		const targets = [
			...(platforms.claude ? ['claude-code'] : []),
			...(platforms.cursor ? ['cursor'] : []),
		];
		line('Relay MCP ');
		const { wrote, skipped = [] } = wireRelayMcp({
			config,
			workspaceRoot: cliOutputRoot,
			targets,
			fsMod,
			homeDir,
		});
		if (wrote.length > 0) {
			for (const f of wrote) process.stdout.write(`  MCP wired → ${f}\n`);
		}
		for (const { message } of skipped) {
			process.stdout.write(`  WARNING: ${message}\n`);
		}
		if (platforms.claude) {
			const settingsPath = path.join(cliOutputRoot, '.claude', 'settings.json');
			const read = readSettingsForMerge(settingsPath, {
				fsMod,
				expect: SETTINGS_SHAPE.sessionStartHook,
			});
			if (read.status === 'unusable') {
				process.stdout.write(
					`  WARNING: ${unusableSettingsMessage(settingsPath, read.reason, 'The relay autostart hook was not added.')}\n`,
				);
			} else {
				const existing = read.settings ?? {
					enableAllProjectMcpServers: true,
				};
				writeJsonSafe(
					settingsPath,
					mergeRelaySessionStartHook(existing),
					fsMod,
					read.indent,
				);
				process.stdout.write(`  Relay autostart hook → ${settingsPath}\n`);
			}
		}
	}
}

/** Setup step: hub .claude/settings.json (Claude Code). */
function stepHubSettings({ line, cliOutputRoot, fsMod }, platforms) {
	// ── Hub .claude/settings.json (Claude Code) ──────────────────────────────
	// Creates the file when a clone has none, or adds whatever baseline hook or
	// key is missing, through the same code deploy uses (lib/hub-settings.js).
	// The user's own entries are kept; an unusable file is left untouched.
	if (platforms.claude) {
		line('Hub settings ');
		const result = ensureHubSettings({ hubRoot: cliOutputRoot, fsMod });
		const msg =
			result.status === 'unusable'
				? `  WARNING: ${unusableSettingsMessage(result.settingsPath, result.reason, 'The hub hooks and settings were not added.')}`
				: result.status === 'unchanged'
					? `  Hub settings already complete → ${result.settingsPath}`
					: `  Hub settings ${result.status} → ${result.settingsPath}`;
		process.stdout.write(`${msg}\n`);
	}
}

/** Setup step: hub .mcp.json. */
function stepHubMcpConfig({ line, cliOutputRoot, fsMod }) {
	// ── Hub .mcp.json ───────────────────────────────────────────────────────
	// Ignored in release tier branches, so a clone has none. Created from the
	// shipped template, or the template's servers are synced into an existing
	// file (operator-added servers stay). Runs on every tier.
	line('Hub MCP config ');
	{
		const result = ensureHubMcpJson({
			hubRoot: cliOutputRoot,
			fsMod,
			log: (m) =>
				process.stdout.write(`  ${m}
`),
		});
		const msg =
			result.status === 'unusable'
				? `  WARNING: ${result.mcpPath} cannot be used (${result.reason}); the hub MCP servers were not added.`
				: result.status === 'no-template'
					? `  No MCP template shipped; ${result.mcpPath} left as is`
					: `  Hub MCP config ${result.status} → ${result.mcpPath}`;
		process.stdout.write(`${msg}
`);
	}
}

/** Setup step: vault plugin config files. */
function stepVaultPluginConfig({ line, cliOutputRoot, fsMod }) {
	// ── Vault plugin config ─────────────────────────────────────────────────
	// Release tier branches do not track the vault's two plugin config files;
	// they ship as templates. Created when missing, otherwise the shipped
	// plugins are added and the user's own entries stay. No vault, no step.
	{
		const results = ensureVaultPluginConfig({
			hubRoot: cliOutputRoot,
			fsMod,
		});
		if (results.some((r) => r.status !== 'no-vault')) {
			line('Vault plugin config ');
			for (const r of results) {
				process.stdout.write(`  ${r.file} ${r.status}\n`);
				if (r.file === 'app.json' && r.status === 'unusable') {
					process.stdout.write(`  ${APP_JSON_UNUSABLE_WARNING}\n`);
				}
				if (
					r.file === 'app.json' &&
					(r.status === 'created' || r.status === 'updated')
				) {
					process.stdout.write(`  ${APP_JSON_RESTART_NOTICE}\n`);
				}
			}
		}
	}
}

/** Setup step: vault plugins. */
async function stepVaultPlugins({
	line,
	cliOutputRoot,
	fsMod,
	ensureVaultPlugins,
}) {
	// ── Vault plugins ───────────────────────────────────────────────────────
	// Release trees carry no plugin code. Each missing plugin is downloaded from
	// its pinned release and checked against its pinned SHA-256; one that is
	// already present (including an upgraded copy) is left alone. A plugin that
	// cannot be installed is a warning, never a failed setup. No vault, no step.
	{
		const results = await ensureVaultPlugins({
			hubRoot: cliOutputRoot,
			fsMod,
		});
		if (results.some((r) => r.status !== 'no-vault')) {
			line('Vault plugins ');
			for (const r of results) {
				const label = `${r.id} ${r.version}`;
				if (r.status === 'installed') {
					process.stdout.write(`  ${label} installed\n`);
				} else if (r.status === 'present') {
					process.stdout.write(`  ${r.id} already present, left as is\n`);
				} else {
					process.stdout.write(
						`  WARNING: ${r.id} was not installed (${r.status}): ${r.detail}\n` +
							`  Setup continues. Run "${VAULT_PLUGIN_REPAIR_COMMAND}" again to retry the install.\n`,
					);
				}
			}
		}
	}
}

/** Setup step: projects folder (repo-files tasks root only). */
function stepProjectsFolder({ line, cliOutputRoot, fsMod }, config) {
	// ── Projects folder ─────────────────────────────────────────────────────
	// Release tier branches do not track projects/ (the hub .gitignore lists
	// it), so a fresh clone has none. Only the repo-files tasks root is made
	// here; a vault-backed tier ships its own vault/Projects.
	if (resolveTasksRootSegment(config.hubType) === 'projects') {
		line('Projects folder ');
		process.stdout.write(
			`  ${ensureProjectsDir({ hubRoot: cliOutputRoot, fsMod })}
`,
		);
	}
}

/** Setup step: custom folder (every tier). */
function stepCustomFolder({ line, cliOutputRoot, fsMod }) {
	// ── Custom folder ──────────────────────────────────────────────────────
	// Every tier. Release archives do not carry custom/, so copying a new
	// release over the hub never replaces the organisation's own files; this
	// step creates the header-only files that are missing and leaves every
	// existing file under custom/ as it is.
	line('Custom folder ');
	{
		const { created } = ensureCustomFiles({
			hubRoot: cliOutputRoot,
			agentIds: discoverDeployedAgentIds({ hubRoot: cliOutputRoot, fsMod }),
			fsMod,
		});
		process.stdout.write(
			created.length > 0
				? `  ${created.length} custom file(s) created under custom/ (your own files are never changed)\n`
				: '  custom/ already present, left as it is\n',
		);
	}
}

/**
 * Setup step: delete the old scan skills (every tier). Copying a new
 * release over a hub leaves their folders, and their discovery stubs, behind.
 */
function stepRetiredSkills({ cliOutputRoot, fsMod }) {
	for (const name of removeRetiredHubSkills(cliOutputRoot, fsMod)) {
		process.stdout.write(`  Removed retired skill: ${name}\n`);
	}
}

/** Setup step: task CLI permission rules (Claude Code). */
async function stepTaskPermissions(
	{
		line,
		cliOutputRoot,
		fsMod,
		askYN,
		isInteractive,
		askPermissions,
		offerTaskPermissions,
	},
	platforms,
) {
	// ── Task CLI permission rules (Claude Code) ──────────────────────────────
	// Tier-agnostic. Only meaningful where a Claude Code adapter is deployed.
	if (platforms.claude) {
		line('Task CLI permissions ');
		await offerTaskPermissions({
			hubRoot: cliOutputRoot,
			fsMod,
			askYN,
			isInteractive,
			reAsk: askPermissions,
		});
	}
}

/**
 * Setup step input: the opts every tier plugin receives.
 * @returns {object}
 */
function buildTierPluginOpts(
	{
		cliOutputRoot,
		tierPluginPort,
		ask,
		askYN,
		askSecret,
		fsMod,
		cliArgs,
		isInteractive,
		answers,
	},
	config,
	platforms,
) {
	// Each branch below builds the same superset of opts (ask/askYN/askSecret/
	// portOverride/platforms/readJsonSafe/writeJsonSafe) regardless of which one
	// fires, rather than a narrower per-tier subset. A hub built with
	// --with-graphify ships dev-graph.setup-plugin.js ALONGSIDE the tier's own
	// plugin file, and setupTierPlugin() (defaultSetupTierPlugin()) now runs every
	// "*.setup-plugin.js" file present, not just one — so whichever tier branch
	// below fires must supply everything ANY discovered plugin might need (e.g.
	// askSecret, for the Graphify add-on's masked API-key prompt), not just what
	// that tier's own primary plugin uses. Each plugin's own run() destructures
	// only the properties it needs; unused ones are ignored.
	const tierPluginOpts = {
		hubRoot: cliOutputRoot,
		portOverride: tierPluginPort,
		platforms,
		ask,
		askYN,
		askSecret,
		// Forwarded so a tier plugin shared across multiple hubTypes (e.g.
		// bedrock.setup-plugin.js) can gate hubType-specific steps
		// internally — see that plugin's own eligibility check.
		hubType: config.hubType,
		readJsonSafe: (p) => readJsonSafe(p, fsMod),
		writeJsonSafe: (p, v) => writeJsonSafe(p, v, fsMod),
		// Generic passthrough of every raw CLI flag this run was invoked with — see
		// createRun()'s own doc comment on cliArgs above. setup.js never inspects or
		// names any specific flag inside this object; only a tier plugin's own run()
		// interprets whichever flag names are its concern.
		cliArgs,
		// For a question whose default must not be taken for an answer: can a
		// person answer it (a terminal, or the answers file holds it), and can a
		// refused answer be asked again.
		canAsk: (question) =>
			answers ? Object.hasOwn(answers, question.id) : isInteractive(),
		canAskAgain: !answers && isInteractive(),
	};
	return tierPluginOpts;
}

/**
 * Collects the failed steps and warnings the later steps report.
 * @returns {{failedSteps: Array, warnings: Array, collectPluginFailures: function}}
 */
function createFailureCollector() {
	// Steps a plugin reported as failed. Setup still runs its remaining steps,
	// but a run with any failure is not recorded as a completed setup.
	const failedSteps = [];
	// Advisory steps that did not finish: listed at the end, never blocking.
	const warnings = [];
	const collectPluginFailures = (outcome) => {
		if (Array.isArray(outcome)) {
			failedSteps.push(...outcome);
		} else if (
			outcome &&
			outcome.ok === undefined &&
			(Array.isArray(outcome.failures) || Array.isArray(outcome.warnings))
		) {
			failedSteps.push(...(outcome.failures ?? []));
			warnings.push(...(outcome.warnings ?? []));
		} else {
			failedSteps.push(...failuresOf(outcome));
			warnings.push(...warningsOf(outcome));
		}
	};
	return { failedSteps, warnings, collectPluginFailures };
}

/** Setup step: vault index (vault-backed tiers only). */
async function stepVaultIndex(
	{ line, cliOutputRoot, fsMod, buildVaultIndex },
	config,
	warnings,
) {
	// ── Vault index ───────────────────────────────────────────────────────────
	// Builds vault-index.md, the section index notes and the memory archive
	// index, so the tier plugins below can pin the Extended Graph starter's
	// Hub map nodes to notes that exist.
	// Only nightly dreaming or `npm run vault:index` built them before. Vault-
	// backed tiers only; a failure is a warning, not a failed setup. Re-running
	// it changes nothing (writeIfChanged).
	if (isVaultBackedHubType(config.hubType)) {
		const vaultRoot = path.join(cliOutputRoot, 'vault');
		// A tier that does not ship vault-index.js has no index to build.
		const build =
			buildVaultIndex ??
			(await importIfShipped('./lib/vault-index.js'))?.buildVaultIndex;
		if (build && fsMod.existsSync(vaultRoot)) {
			line('Vault index ');
			try {
				// The vault's empty scaffold folders (Projects/ and others) do not
				// survive packaging; make them first so each gets its index.
				const layout = await importIfShipped('./lib/vault-layout.js');
				for (const folder of layout?.vaultScaffoldFolders(
					layout.LAYOUT_PROJECTS,
				) ?? []) {
					fsMod.mkdirSync(path.join(vaultRoot, folder), { recursive: true });
				}
				const stats = build({ vaultRoot, fsMod });
				process.stdout.write(
					`  created ${stats.created}, updated ${stats.updated}, unchanged ${stats.unchanged}
`,
				);
				if (stats.errors?.length > 0) {
					throw new Error(stats.errors.join('; '));
				}
			} catch (err) {
				const message = `vault index build failed: ${err.message}`;
				process.stdout.write(
					`  WARNING: ${message}
  Setup continues. Run "${npmCommand()} run vault:index" to retry.
`,
				);
				warnings.push({
					step: 'vault-index',
					message,
					summary: `vault index not built; run "${npmCommand()} run vault:index"`,
				});
			}
		}
	}
}

/** Setup step: tier plugins (dev:sub, dev:graph, ops). */
async function stepTierPlugins(
	{ line, setupTierPlugin },
	config,
	tierPluginOpts,
	collectPluginFailures,
) {
	if (config.hubType === 'dev:sub') {
		line('Knowledge retrieval ');
		// The tier plugin (dev:sub-only, discovered generically above) owns
		// both the knowledge retrieval setup and its own runtime lifecycle
		// hook wiring (SessionStart/PostToolUse/Stop) — passing
		// platforms/readJsonSafe/writeJsonSafe lets it merge into
		// .claude/settings.json itself without setup.js importing anything
		// tier-specific directly. ask/askYN are also passed through so the
		// plugin can prompt for a prior-hub migration using the same
		// injectable I/O as the rest of setup — mirroring how the
		// dev:graph tier plugin already receives them.
		collectPluginFailures(await setupTierPlugin(tierPluginOpts));
	}

	if (config.hubType === 'dev:graph') {
		// The tier plugin (dev:graph-only, discovered generically by filename
		// convention) handles Graphify installation and semantic extraction opt-in.
		// ask/askYN/askSecret are passed so the plugin can prompt the user
		// interactively using the same injectable I/O as the rest of setup.
		// askSecret masks the API key input — it is never echoed to the terminal.
		collectPluginFailures(await setupTierPlugin(tierPluginOpts));
	}

	if (config.hubType === 'ops') {
		line('Knowledge retrieval ');
		// An ops hub ships the paid-tier base plugin and its own ops-only plugin;
		// the one call runs both, base first (each plugin's `setupOrder`). The
		// base plugin does knowledge retrieval, the Obsidian MCP server, hooks,
		// the opt-in questions and the prior-hub migration; the ops plugin adds
		// the LangGraph runtime install.
		collectPluginFailures(await setupTierPlugin(tierPluginOpts));
	}
}

/**
 * Setup step: the plugins that run last (`setupPhase = 'last'`), after the
 * optional skills and before the summary. Azure DevOps is one: its questions
 * and the person-run sign-in come last, and a problem there is a warning.
 */
async function stepLastPlugins(
	{ setupLastPlugin },
	config,
	tierPluginOpts,
	collectPluginFailures,
) {
	if (LAST_PLUGIN_HUB_TYPES.includes(config.hubType)) {
		collectPluginFailures(await setupLastPlugin(tierPluginOpts));
	}
}

/** Setup step: Claude Code statusline. */
async function stepStatusline(
	{ line, installStatusline, askYN, fsMod, homeDir, platform },
	warnings,
) {
	// ── Claude Code statusline ────────────────────────────────────────────────
	// Tier-agnostic — applies uniformly across hub tiers, not gated by hubType,
	// same precedent as the nightly-dreaming block below. Installs
	// unconditionally on every platform; the script shape and command it
	// writes are platform-conditional (bash .sh vs native PowerShell .ps1 —
	// see resolveStatuslineScriptFilename/buildStatuslineCommand).
	line('Claude Code statusline ');
	const result = await installStatusline({
		askYN,
		fsMod,
		homeDir,
		scriptSourcePath: resolveStatuslineScriptSourcePath(platform),
		platform,
	});
	// Like the vault index: a warning, not a failed setup.
	if (result?.writeFailed) {
		warnings.push({
			step: 'statusline',
			message: result.error,
			summary: `statusline files not all written; run "${npmCommand(platform)} run setup" again`,
		});
	}
}

/** Setup step: nightly dreaming (Windows only). */
async function stepNightlyDreaming(
	{
		line,
		platform,
		askYN,
		fsMod,
		cliOutputRoot,
		isNightlyDreamingTaskRegistered,
		queryNightlyDreamingTaskXml,
		registerNightlyDreamingTask,
		removeNightlyDreamingTask,
	},
	prev,
	config,
	configPath,
) {
	// ── Nightly dreaming (Windows only) ──────────────────────────────────────
	// Applies uniformly across hub tiers — not gated by hubType. Runs last (after
	// the tier plugin steps above) and does its own read-merge-write of
	// workspace.config.json, the same incremental-update pattern
	// dev-graph.setup-plugin.js already uses for its own `graphify` block, so the
	// earlier base `config` write above never needs to know about this feature.
	if (platform === 'win32') {
		line('Nightly dreaming (Windows only) ');
		process.stdout.write(
			'  Nightly dreaming runs "Good night Team" automatically every night via a\n' +
				'  Windows Scheduled Task, so end-of-day memory consolidation does not depend\n' +
				'  on remembering to say it. Off by default; you can turn it off again at any\n' +
				`  time (${npmCommand()} run setup -- --disable-nightly-dreaming, or decline here).\n` +
				'  It runs on the same Claude subscription as your daytime work, so it counts\n' +
				'  against the same usage limit. If the limit is reached the night is skipped\n' +
				'  and retried once after the reset. Its hour (default 02:00) is the task\n' +
				'  trigger in Task Scheduler. It also starts about 10 minutes after you log\n' +
				'  on, and runs then only if the last night was missed.\n',
		);
		const prevNightlyDreaming = prev.nightlyDreaming ?? {};
		const prevNightlyEnabled = prevNightlyDreaming.enabled === true;
		const prevNightlyTaskName =
			prevNightlyDreaming.taskName ?? NIGHTLY_DREAMING_TASK_NAME;
		// Presence-check before prompting: if the wizard's own record already says
		// nightly dreaming is enabled AND the live Windows Scheduled Task is confirmed
		// still registered, this run is a true no-op re-run — skip the interactive
		// re-prompt and just confirm. Drift (config says enabled but the live task was
		// deleted, e.g. manually in Task Scheduler) still falls through to the normal
		// prompt below, which is the existing self-healing (re-register) path.
		const liveTaskRegistered = prevNightlyEnabled
			? isNightlyDreamingTaskRegistered({ taskName: prevNightlyTaskName })
			: false;

		let nightlyDreaming;
		if (prevNightlyEnabled && liveTaskRegistered) {
			process.stdout.write(
				`  Nightly dreaming already enabled — task ${prevNightlyTaskName} is registered.\n`,
			);
			nightlyDreaming = { enabled: true, taskName: prevNightlyTaskName };
			// A task registered before the logon catch-up existed gets the new trigger.
			// Same action, same principal and the daily time it already has, so there is
			// nothing to ask. A failure leaves the task as it was.
			const refresh = planNightlyDreamingRefresh(
				queryNightlyDreamingTaskXml({ taskName: prevNightlyTaskName }),
			);
			if (refresh.refresh) {
				const result = registerNightlyDreamingTask({
					hubRoot: cliOutputRoot,
					taskName: prevNightlyTaskName,
					time: refresh.time,
				});
				process.stdout.write(
					result.ok
						? '  Added the logon catch-up trigger to the nightly task.\n'
						: `  WARNING: could not add the logon catch-up trigger to the nightly task: ${result.error}\n`,
				);
			}
		} else {
			const nightlyQuestion = nightlyDreamingQuestion(prevNightlyEnabled);
			const enableNightlyDreaming = await askYN(
				nightlyQuestion.prompt,
				nightlyQuestion.default,
				nightlyQuestion,
			);

			if (enableNightlyDreaming) {
				// Per-hub unique name — a shared/generic name across every hub on this
				// machine would let a second hub's `schtasks /create ... /f` silently
				// overwrite a first hub's already-registered task. See
				// computeNightlyDreamingTaskName's doc comment in lib/nightly-dreaming.js.
				const taskName = computeNightlyDreamingTaskName(cliOutputRoot);
				const result = registerNightlyDreamingTask({
					hubRoot: cliOutputRoot,
					taskName,
				});
				if (result.ok) {
					process.stdout.write(
						`  Nightly Scheduled Task registered (${taskName}).\n`,
					);
					nightlyDreaming = { enabled: true, taskName };
				} else {
					process.stdout.write(
						`  WARNING: could not register the nightly Scheduled Task: ${result.error}\n`,
					);
					process.stdout.write(
						`  Setup will continue — re-run ${npmCommand()} run setup to retry.\n`,
					);
					nightlyDreaming = { enabled: false };
				}
			} else {
				if (prevNightlyEnabled) {
					const removeResult = removeNightlyDreamingTask({
						taskName: prevNightlyTaskName,
					});
					if (removeResult.ok) {
						process.stdout.write('  Nightly Scheduled Task removed.\n');
					} else {
						process.stdout.write(
							`  WARNING: could not remove the existing nightly Scheduled Task: ${removeResult.error}\n`,
						);
					}
				}
				nightlyDreaming = { enabled: false };
			}
		}

		const onDisk = fsMod.existsSync(configPath)
			? JSON.parse(fsMod.readFileSync(configPath, 'utf-8'))
			: config;
		fsMod.writeFileSync(
			configPath,
			JSON.stringify({ ...onDisk, nightlyDreaming }, null, 2) + '\n',
			'utf-8',
		);
	}
}

/** Setup step: the opt-in question for sending crash data (asked once). */
async function stepErrorReports(
	{ line, cliOutputRoot, askYN, isInteractive, fsMod },
	prev,
	hubType,
) {
	// ── Error reports opt-in ─────────────────────────────────────────────────
	// Asked once, only in an interactive run, and only while no yes or no is
	// saved. An unattended run asks nothing and leaves reporting off.
	// The answer is held in memory, not written: a setup stopped halfway saves
	// only the tier. `prev` carries it into the config write, and a failed step
	// collected later is reported from that written config.
	const result = await runErrorReportOptIn({
		hubRoot: cliOutputRoot,
		tier: hubType,
		askYN,
		isInteractive,
		announce: () => line('Error reports '),
		fsMod,
		persist: false,
	});
	if (result.errorReports) prev.errorReports = result.errorReports;
}

/** Setup step: closing output, optional skills and the tip. */
async function stepFinalOutput(
	{
		line,
		cliOutputRoot,
		fsMod,
		askYN,
		platform,
		runTipStep,
		offerOptionalSkillsInstall,
	},
	{
		configPath,
		config,
		remoteTeam,
		configureCursor,
		configureGithub,
		gitignoreCovers,
	},
) {
	line('Done ');
	process.stdout.write(`  Config written → ${configPath}\n`);

	if (configureCursor) {
		generateCursorIdentity(cliOutputRoot, config);
		process.stdout.write(
			`  Cursor identity → ${path.join(cliOutputRoot, '.cursor', 'rules', 'workspace-identity.mdc')}\n`,
		);
	}

	if (configureGithub) {
		generateGithubCopilotInstructions(cliOutputRoot, config);
		process.stdout.write(
			`  GitHub Copilot → ${path.join(cliOutputRoot, '.github', 'copilot-instructions.md')}\n`,
		);
	}

	if (!gitignoreCovers) {
		process.stdout.write(
			'\n  WARNING: workspace.config.json is not listed in .gitignore.\n',
		);
		process.stdout.write(
			'  Add the following line to prevent committing personal config:\n\n',
		);
		process.stdout.write('    workspace.config.json\n');
	}

	if (!remoteTeam.enabled) {
		process.stdout.write(
			'\n  Remote team disabled — Router will run in minimal mode.\n',
		);
		process.stdout.write(
			'  Re-run setup and enable remote team to unlock relay skills.\n',
		);
	}

	// Trial reminder or end notice: terminal output only. It ignores
	// tips.enabled and prints before the tip.
	printTrialNotice({ hubRoot: cliOutputRoot, fsMod });

	// -- Tip of the day: prints last among the "normal" steps, so the tip is
	// one of the final things the user reads. Prints and asks nothing for a
	// hub type without tips or in CI.
	await runTipStep({ hubRoot: cliOutputRoot, askYN, fsMod, platform });

	// ── Optional skills ────────────────────────────────────────────────────────
	// Tier-agnostic, runs genuinely last: Builder/Architect declare
	// frontend-design/skill-development/codebase-design `optional: true` in
	// every hub tier's own manifest (docs/product/optional-third-party-skills-PRD.md),
	// not gated to one tier the way the dev:sub-only marketing-skills prompt is.
	// Placed after every other prompt in this run so a declined/empty answer
	// here can never shift which answer an earlier prompt in this same run
	// consumes.
	await offerOptionalSkillsInstall({
		hubRoot: cliOutputRoot,
		catalogPath: path.join(cliOutputRoot, 'skill-catalog.json'),
		askYN,
	});
}

/**
 * Setup step: report failed steps, or stamp the setup as completed.
 * @returns {{ok: boolean, failedSteps: Array, warnings: Array}}
 */
async function stepFinish(
	{ cliOutputRoot, fsMod, setupVersion, reportFailedSteps },
	failedSteps,
	warnings,
) {
	// A failed plugin step means setup did not finish its job: no stamp, so the
	// first-start flow does not take this hub for a completed setup. The caller
	// turns the result into a non-zero exit. A re-run that succeeds stamps.
	const warningLines = warnings.map((w) => `  - ${w.summary}\n`).join('');
	if (failedSteps.length > 0) {
		process.stdout.write(
			'\n  Setup did not complete. Failed step(s): ' +
				failedSteps.map((f) => f.step).join(', ') +
				`\n  Fix the problem above, then re-run: ${npmCommand()} run setup\n` +
				(warnings.length > 0
					? `  Also ${warnings.length} warning(s):\n${warningLines}`
					: '') +
				'\n',
		);
		// Each collected failure is reported once when the operator opted in;
		// reporting does nothing otherwise.
		await reportFailedSteps(failedSteps, { hubRoot: cliOutputRoot });
		return { ok: false, failedSteps, warnings };
	}

	// A run that got this far finished every step. Only now is it recorded as a
	// completed setup; a run that fails or is stopped earlier leaves no stamp.
	stampSetupCompleted({
		hubRoot: cliOutputRoot,
		fsMod,
		...(setupVersion ? { version: setupVersion } : {}),
	});

	if (warnings.length > 0) {
		process.stdout.write(
			`\nSetup complete, with ${warnings.length} warning(s):\n${warningLines}`,
		);
	}

	process.stdout.write('\n');
	return { ok: true, failedSteps: [], warnings };
}

/**
 * The process exit code for what run() returned: 1 when a plugin step failed
 * (run() returns `{ ok: false }`), else 0. A run that throws never gets here.
 *
 * @param {{ok?: boolean}|undefined} outcome
 * @returns {number}
 */
export function setupExitCode(outcome) {
	return outcome && outcome.ok === false ? 1 : 0;
}

/**
 * Disable/remove the nightly dreaming Scheduled Task without running the full
 * interactive wizard. Windows-only — a no-op safe-degrade on any other
 * platform, matching this feature's own "Windows-only for v1" scope everywhere else.
 *
 * Also flips `nightlyDreaming.enabled` to false in workspace.config.json when that key
 * already exists, so a subsequent `npm run setup` re-run's default answer reflects the
 * disable rather than re-offering the previously-accepted "enabled: true" default.
 *
 * @param {object} opts
 * @param {string} opts.cliOutputRoot
 * @param {object} [opts.fsMod]
 * @param {string} [opts.platform]
 * @param {function} [opts.removeTask]  Injectable removeNightlyDreamingTask (testing).
 * @param {string} [opts.taskName]
 * @param {function(string): void} [opts.log]
 * @returns {{ ok: boolean, removed?: boolean, skipped?: boolean, error?: string }}
 */
export function runDisableNightlyDreaming({
	cliOutputRoot,
	fsMod = fs,
	platform = process.platform,
	removeTask = removeNightlyDreamingTaskDefault,
	taskName = NIGHTLY_DREAMING_TASK_NAME,
	log = (s) => process.stdout.write(s),
}) {
	if (platform !== 'win32') {
		log(
			'Nightly dreaming is Windows-only — nothing to disable on this platform.\n',
		);
		return { ok: true, skipped: true };
	}
	const result = removeTask({ taskName });
	if (result.ok) {
		log(
			result.removed
				? 'Nightly dreaming Scheduled Task removed.\n'
				: 'Nightly dreaming Scheduled Task was not registered — nothing to remove.\n',
		);
	} else {
		log(
			`ERROR: could not remove nightly dreaming Scheduled Task: ${result.error}\n`,
		);
	}

	const configPath = path.join(cliOutputRoot, 'workspace.config.json');
	if (fsMod.existsSync(configPath)) {
		try {
			const cfg = JSON.parse(fsMod.readFileSync(configPath, 'utf-8'));
			if (cfg.nightlyDreaming) {
				cfg.nightlyDreaming.enabled = false;
				fsMod.writeFileSync(
					configPath,
					JSON.stringify(cfg, null, 2) + '\n',
					'utf-8',
				);
			}
		} catch {
			// Unparseable/unreadable config — never block the disable flow on this.
		}
	}
	return result;
}

// ── CLI entry point (only runs when executed directly, not when imported) ──────

export function parseCliArgs(argv) {
	const result = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith('--')) {
			const equalsIndex = arg.indexOf('=');
			if (equalsIndex !== -1) {
				result[arg.slice(2, equalsIndex)] = arg.slice(equalsIndex + 1);
				continue;
			}
			const key = arg.slice(2);
			const next = argv[i + 1];
			result[key] = next && !next.startsWith('--') ? next : true;
			if (next && !next.startsWith('--')) i++;
		}
	}
	return result;
}

/**
 * Build the ask / askYN / askSecret prompt helpers over a readline interface.
 *
 * Interactive (TTY) runs use rl.question() exactly as before.
 *
 * When stdin is not a terminal, lines are read through our own queue instead.
 * rl.question() on a closed stdin never settles, which let Node exit 0 with
 * setup half done, and readline drops piped lines that arrive while no
 * question is pending. With the queue, piped answers are used in order, and
 * once input has ended every remaining prompt resolves to its default (ask:
 * the default value or empty; askYN: its default; askSecret: empty). Each
 * defaulted prompt prints one "using default" line so the run is auditable.
 *
 * @param {object} deps
 * @param {import('node:readline/promises').Interface} deps.rl
 * @param {boolean} deps.isTty
 * @param {{ write: function(string): unknown }} deps.output
 */
export function createPromptHelpers({ rl, isTty, output }) {
	const queue = [];
	let waiter = null;
	let closed = false;

	if (!isTty) {
		rl.on('line', (l) => {
			if (waiter) {
				const w = waiter;
				waiter = null;
				w(l);
			} else {
				queue.push(l);
			}
		});
		rl.on('close', () => {
			closed = true;
			if (waiter) {
				const w = waiter;
				waiter = null;
				w(null);
			}
		});
	}

	// Resolves to the next answer line, or null once piped input is exhausted.
	function readLine(prompt) {
		output.write(prompt);
		if (queue.length > 0) return Promise.resolve(queue.shift());
		if (closed) return Promise.resolve(null);
		return new Promise((resolve) => {
			waiter = resolve;
		});
	}

	function noteDefault(question, shown) {
		output.write(`\nusing default for "${question}": ${shown || '(blank)'}\n`);
	}

	function ask(question, defaultValue = '') {
		const hint = defaultValue ? ` [${defaultValue}]` : '';
		const prompt = `${question}${hint}: `;
		if (isTty) return rl.question(prompt).then((a) => a.trim() || defaultValue);
		return readLine(prompt).then((a) => {
			if (a === null) {
				noteDefault(question, defaultValue);
				return defaultValue;
			}
			return a.trim() || defaultValue;
		});
	}

	function askYN(question, defaultYes = false) {
		const hint = defaultYes ? ' [Y/n]' : ' [y/N]';
		const prompt = `${question}${hint}: `;
		const parse = (a) => {
			const v = a.trim().toLowerCase();
			if (!v) return defaultYes;
			return v === 'y' || v === 'yes';
		};
		if (isTty) return rl.question(prompt).then(parse);
		return readLine(prompt).then((a) => {
			if (a === null) {
				noteDefault(question, defaultYes ? 'yes' : 'no');
				return defaultYes;
			}
			return parse(a);
		});
	}

	// Masked/non-echoing prompt for secrets (API keys, the Telegram bot token).
	// On a terminal, `output` must be the maskable output the readline interface
	// was created with (lib/masked-output.js): readline echoes by writing to it,
	// and for the length of one question only the prompt and the newline get
	// through. Without one we cannot hide the echo, so we refuse to read a secret
	// rather than show it.
	function askSecret(question) {
		const prompt = `${question}: `;
		if (!isTty) {
			return readLine(prompt).then((a) => {
				if (a === null) {
					noteDefault(question, '');
					return '';
				}
				return a.trim();
			});
		}
		if (
			typeof output?.beginMask !== 'function' ||
			typeof output?.endMask !== 'function'
		) {
			return Promise.reject(
				new Error(
					'Cannot read a secret on a terminal without a maskable output (see lib/masked-output.js).',
				),
			);
		}
		output.beginMask(prompt);
		return rl
			.question(prompt)
			.then((answer) => answer.trim())
			.finally(() => output.endMask());
	}

	return { ask, askYN, askSecret };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	installCrashReporter({ source: 'npm-run' });
	const cliArgs = parseCliArgs(process.argv.slice(2));
	const cliOutputRoot = cliArgs.output
		? path.resolve(cliArgs.output)
		: path.resolve('.');

	if (cliArgs['disable-nightly-dreaming']) {
		const result = runDisableNightlyDreaming({ cliOutputRoot });
		if (!result.ok) {
			await reportSetupFailure(
				{ code: 'setup-disable-nightly-dreaming' },
				{ hubRoot: cliOutputRoot },
			);
		}
		process.exit(result.ok ? 0 : 1);
	}

	const jsonMode =
		cliArgs.questions !== undefined ||
		cliArgs.answers !== undefined ||
		cliArgs.secret !== undefined;

	// The JSON modes report this in their own output (lib/setup-cli-modes.js).
	const problem = !jsonMode && unusableWorkspaceConfigMessage(cliOutputRoot);
	if (problem) {
		process.stderr.write(`${problem}\n`);
		process.exit(1);
	}

	if (cliArgs['error-reports'] !== undefined) {
		const result = runErrorReportsFlag({
			hubRoot: cliOutputRoot,
			value: cliArgs['error-reports'],
		});
		(result.ok ? process.stdout : process.stderr).write(`${result.message}
`);
		process.exit(result.ok ? 0 : 1);
	}

	if (jsonMode) {
		// Machine output: stdout carries only the final JSON. Child processes the
		// setup steps start (npm install, uv) inherit file descriptor 1, so the
		// mode re-runs itself with fd 1 pointed at stderr and the real stdout
		// passed down as fd 3, which only the JSON is written to.
		const jsonFd = process.env.AGISTRA_SETUP_JSON_FD;
		if (!jsonFd) {
			const child = spawnSync(process.execPath, process.argv.slice(1), {
				stdio: [0, 2, 2, 1],
				env: { ...process.env, AGISTRA_SETUP_JSON_FD: '3' },
			});
			process.exit(child.status ?? 1);
		}
		const { runSetupCliMode, writeAllSync } =
			await import('./lib/setup-cli-modes.js');
		let outcome;
		try {
			outcome = await runSetupCliMode({
				cliArgs,
				cliOutputRoot,
				setup: { createRun, createPromptHelpers, listSetupQuestions },
			});
		} catch (err) {
			outcome = {
				exitCode: 1,
				error: err,
				json: { ok: false, error: 'setup-failed', message: err.message },
			};
		}
		if (outcome.error) {
			await reportSetupFailure(
				{ heading: outcome.step ?? '', error: outcome.error },
				{ hubRoot: cliOutputRoot },
			);
		}
		writeAllSync(Number(jsonFd), JSON.stringify(outcome.json, null, 2) + '\n');
		process.exit(outcome.exitCode);
	}

	// The gate lets askSecret hide what readline echoes (see lib/masked-output.js).
	const gate = createMaskableOutput(output);
	const rl = readline.createInterface({ input, output: gate });
	const { ask, askYN, askSecret } = createPromptHelpers({
		rl,
		isTty: Boolean(input.isTTY),
		output: gate,
	});

	// The last step setup announced. If setup stops with an error, this names the
	// step in the error report.
	let currentStep = '';
	function line(label = '') {
		currentStep = label;
		const dashes = '─'.repeat(Math.max(0, 44 - label.length));
		process.stdout.write(`\n── ${label}${dashes}\n\n`);
	}

	const tierPluginPort = cliArgs['tier-plugin-port'];
	const run = createRun({
		ask,
		askYN,
		askSecret,
		line,
		fsMod: fs,
		cliOutputRoot,
		tierPluginPort,
		cliArgs,
		askPermissions: Boolean(cliArgs['ask-permissions']),
	});

	run()
		.then((outcome) => {
			rl.close();
			const code = setupExitCode(outcome);
			if (code !== 0) process.exit(code);
		})
		.catch(async (err) => {
			rl.close();
			process.stderr.write(err.message + '\n');
			await reportSetupFailure(
				{ heading: currentStep, error: err },
				{ hubRoot: cliOutputRoot },
			);
			process.exit(1);
		});
}
