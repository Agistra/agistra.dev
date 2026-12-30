#!/usr/bin/env node
/**
 * ensure-relay-daemon.js — Claude Code SessionStart hook.
 *
 * When remoteTeam + telegram are enabled in workspace.config.json, ensures the
 * relay daemon is listening on localhost. Spawns detached if not running, and
 * replaces a daemon from before the API token existed (the updated relay tools
 * cannot use one).
 *
 * Always exits 0 so Claude session start is never blocked.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	configHoldsTelegramBotToken,
	readRelayApiToken,
	readTelegramBotToken,
} from '../pipelines/deploy/relay/core/secrets.js';
import { probeRelayHealth } from '../pipelines/deploy/relay/core/health.js';
import {
	isProcessAlive,
	readLockPid,
	stopRelayDaemon,
} from '../pipelines/deploy/relay/telegram-relay/stop.js';
import { npmCommand } from '../pipelines/deploy/lib/npm-command.js';

export { probeRelayHealth };

const DEFAULT_DAEMON_PORT = 17391;
const STOP_COMMAND =
	'node pipelines/deploy/relay/telegram-relay/stop.js --hub .';
const START_COMMAND = `${npmCommand()} run relay`;

/**
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {typeof fs} [options.fsMod]
 */
export function shouldEnsureRelay({ hubRoot, fsMod = fs }) {
	const configPath = path.join(hubRoot, 'workspace.config.json');
	if (!fsMod.existsSync(configPath)) return false;
	try {
		const config = JSON.parse(fsMod.readFileSync(configPath, 'utf-8'));
		if (!config?.remoteTeam?.enabled) return false;
		const telegram = config?.telegram;
		if (!telegram || telegram.enabled === false) return false;
		return Boolean(
			telegram.relay_group_id && readTelegramBotToken({ hubRoot, fsMod }),
		);
	} catch {
		return false;
	}
}

/**
 * @param {string} hubRoot
 * @param {typeof fs} [fsMod]
 * @returns {string|null}
 */
export function resolveDaemonScript(hubRoot, fsMod = fs) {
	const script = path.join(
		hubRoot,
		'pipelines',
		'deploy',
		'relay',
		'telegram-relay',
		'daemon.js',
	);
	return fsMod.existsSync(script) ? script : null;
}

function readDaemonPort(hubRoot, fsMod = fs) {
	try {
		const config = JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		);
		return Number(config?.relay?.daemonPort) || DEFAULT_DAEMON_PORT;
	} catch {
		return DEFAULT_DAEMON_PORT;
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The relay is on, but its bot token was never moved from the config to .env. */
function botTokenOnlyInConfig(hubRoot, fsMod) {
	try {
		const config = JSON.parse(
			fsMod.readFileSync(path.join(hubRoot, 'workspace.config.json'), 'utf-8'),
		);
		return (
			Boolean(config?.remoteTeam?.enabled) &&
			config?.telegram?.enabled !== false &&
			configHoldsTelegramBotToken(config) &&
			!readTelegramBotToken({ hubRoot, fsMod })
		);
	} catch {
		return false;
	}
}

/**
 * True when the process runs the relay daemon script. A lock file can outlive
 * its daemon and its pid can be reused, so the pid alone is not enough to stop
 * a process without asking. Any lookup failure counts as "no".
 *
 * @param {number} pid
 * @param {object} [options]
 * @param {typeof execFileSync} [options.execFn]
 * @param {string} [options.platform]
 * @returns {boolean}
 */
export function isRelayDaemonProcess(
	pid,
	{ execFn = execFileSync, platform = process.platform } = {},
) {
	const opts = {
		encoding: 'utf-8',
		timeout: 5000,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'ignore'],
	};
	try {
		const commandLine =
			platform === 'win32'
				? execFn(
						path.win32.join(
							process.env.SystemRoot || 'C:\\Windows',
							'System32',
							'WindowsPowerShell',
							'v1.0',
							'powershell.exe',
						),
						[
							'-NoProfile',
							'-NonInteractive',
							'-Command',
							`(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`,
						],
						opts,
					)
				: execFn('ps', ['-ww', '-p', String(pid), '-o', 'args='], opts);
		return /telegram-relay[\\/]+daemon\.js/.test(String(commandLine));
	} catch {
		return false;
	}
}

/**
 * Stop this hub's pre-token daemon. Returns null when the port is free for a
 * new one, or the reason it is not safe to start one. Never throws.
 */
async function stopOldDaemon({
	hubRoot,
	port,
	fsMod,
	fetchFn,
	killFn,
	isDaemonProcess,
	stopWaitMs,
}) {
	const byHand = `stop the process listening on port ${port} by hand, then run: ${START_COMMAND}`;
	try {
		const pid = readLockPid(hubRoot, fsMod);
		if (!pid) return `relay/.daemon.lock holds no pid; ${byHand}`;
		// Alive is checked again after the lookup: another session's hook may be
		// stopping the same daemon.
		if (
			isProcessAlive(pid, killFn) &&
			!isDaemonProcess(pid) &&
			isProcessAlive(pid, killFn)
		) {
			return `pid ${pid} in relay/.daemon.lock could not be confirmed as the relay daemon; ${byHand}`;
		}
		const result = await stopRelayDaemon({
			hubRoot,
			fsMod,
			killFn,
			fetchFn,
			...(stopWaitMs === undefined ? {} : { waitMs: stopWaitMs }),
		});
		if (result.action === 'stop_timeout') {
			return `pid ${pid} did not stop; run: ${STOP_COMMAND} and then: ${START_COMMAND}`;
		}
		// The lock's pid is gone, but another hub's daemon may own the port.
		if ((await probeRelayHealth(port, fetchFn)) === 'ok') {
			return `an older daemon that is not this hub's still answers; ${byHand}`;
		}
		return null;
	} catch (err) {
		return `${err.message}; run: ${STOP_COMMAND} and then: ${START_COMMAND}`;
	}
}

/**
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {typeof fs} [options.fsMod]
 * @param {typeof spawn} [options.spawnFn]
 * @param {typeof fetch} [options.fetchFn]
 * @param {typeof process.kill} [options.killFn]
 * @param {(pid: number) => boolean} [options.isDaemonProcess]
 * @param {number} [options.stopWaitMs]
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<{ action: string, port?: number, reason?: string, pid?: number }>}
 */
export async function ensureRelayDaemon({
	hubRoot,
	fsMod = fs,
	spawnFn = spawn,
	fetchFn = globalThis.fetch,
	killFn = process.kill.bind(process),
	isDaemonProcess = isRelayDaemonProcess,
	stopWaitMs,
	log = (msg) => process.stderr.write(`${msg}\n`),
}) {
	if (!shouldEnsureRelay({ hubRoot, fsMod })) {
		if (botTokenOnlyInConfig(hubRoot, fsMod)) {
			log(
				`relay autostart: skipped — the Telegram bot token is still in workspace.config.json; run: ${npmCommand()} run setup (moves it to .env)`,
			);
			return { action: 'skip', reason: 'bot token still in config' };
		}
		return { action: 'skip', reason: 'relay not enabled' };
	}

	const port = readDaemonPort(hubRoot, fsMod);
	// Read the token per probe: a daemon started below creates it.
	const probe = () =>
		probeRelayHealth(port, fetchFn, readRelayApiToken({ hubRoot, fsMod }));
	// Only a daemon from before the API token answers without one.
	const isOldDaemon = (await probeRelayHealth(port, fetchFn)) === 'ok';
	if (!isOldDaemon && (await probe()) === 'ok') {
		return { action: 'already_running', port };
	}

	const daemonScript = resolveDaemonScript(hubRoot, fsMod);
	if (!daemonScript) {
		log(
			'relay autostart: skipped — pipelines/deploy/relay not found (redeploy hub)',
		);
		return { action: 'skip', reason: 'daemon script missing' };
	}

	if (isOldDaemon) {
		const blocked = await stopOldDaemon({
			hubRoot,
			port,
			fsMod,
			fetchFn,
			killFn,
			isDaemonProcess,
			stopWaitMs,
		});
		if (blocked) {
			log(
				`relay autostart: a relay daemon from before the update is still running and the relay tools cannot use it — ${blocked}`,
			);
			return { action: 'old_daemon_running', port };
		}
		// Another session's hook may have started the new daemon already.
		if ((await probe()) === 'ok') {
			return { action: 'already_running', port };
		}
		log(
			'relay autostart: stopped the relay daemon from before the update; starting the new one',
		);
	}

	const child = spawnFn(
		process.execPath,
		[daemonScript, '--hub', path.resolve(hubRoot)],
		{
			cwd: hubRoot,
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
		},
	);
	child.unref();

	for (let attempt = 0; attempt < 10; attempt++) {
		await sleep(200);
		if ((await probe()) === 'ok') {
			log(`relay autostart: daemon listening on http://127.0.0.1:${port}`);
			return { action: 'started', port, pid: child.pid };
		}
	}

	log(
		`relay autostart: spawned pid ${child.pid} but /health not ready yet — check manually`,
	);
	return { action: 'spawned', port, pid: child.pid };
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	ensureRelayDaemon({ hubRoot: process.cwd() })
		.catch(async (err) => {
			process.stderr.write(`relay autostart error: ${err.message}\n`);
			await import('./hook-error-report.js').then(
				(m) => m.reportHookFailure('hook-relay-autostart', err),
				() => {},
			);
		})
		.finally(() => process.exit(0));
}
