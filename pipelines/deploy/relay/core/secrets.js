import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

/**
 * Relay secrets: the Telegram bot token (kept in the hub's gitignored .env)
 * and the per-install API token the daemon's localhost HTTP API requires
 * (kept in relay/api-token, readable by the current user only).
 *
 * Nothing here prints or logs a secret value: errors name the file or the
 * variable, never its contents.
 */

export const TELEGRAM_BOT_TOKEN_VAR = 'TELEGRAM_BOT_TOKEN';
export const RELAY_API_TOKEN_FILE = 'api-token';
export const RELAY_API_TOKEN_BYTES = 32;

const API_TOKEN_PATTERN = new RegExp(
	`^[0-9a-f]{${RELAY_API_TOKEN_BYTES * 2}}$`,
);

// ── .env ──────────────────────────────────────────────────────────────────────

/** @param {string} hubRoot */
export function envFilePath(hubRoot) {
	return path.join(hubRoot, '.env');
}

function readEnvLines(hubRoot, fsMod) {
	try {
		return fsMod.readFileSync(envFilePath(hubRoot), 'utf-8').split(/\r?\n/);
	} catch {
		return [];
	}
}

function envLineKey(line) {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith('#')) return null;
	const eq = trimmed.indexOf('=');
	if (eq === -1) return null;
	return trimmed
		.slice(0, eq)
		.replace(/^export\s+/, '')
		.trim();
}

/**
 * Read one variable from the hub's .env. Surrounding quotes are dropped.
 *
 * @param {string} hubRoot
 * @param {string} name
 * @param {typeof fs} [fsMod]
 * @returns {string|null}  null when the file or the variable is absent or empty
 */
export function readEnvValue(hubRoot, name, fsMod = fs) {
	let value = null;
	for (const line of readEnvLines(hubRoot, fsMod)) {
		if (envLineKey(line) !== name) continue;
		const raw = line.slice(line.indexOf('=') + 1).trim();
		value = raw.replace(/^(['"])(.*)\1$/, '$2');
	}
	return value ? value : null;
}

/**
 * Set one variable in the hub's .env, keeping every other line (comments
 * included) as it was.
 *
 * @param {string} hubRoot
 * @param {string} name
 * @param {string} value
 * @param {typeof fs} [fsMod]
 */
export function setEnvValue(hubRoot, name, value, fsMod = fs) {
	if (/[\r\n]/.test(value)) {
		throw new Error(`${name} cannot contain a line break`);
	}
	const lines = readEnvLines(hubRoot, fsMod);
	while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
	let replaced = false;
	const out = [];
	for (const line of lines) {
		if (envLineKey(line) === name) {
			if (!replaced) out.push(`${name}=${value}`);
			replaced = true;
		} else {
			out.push(line);
		}
	}
	if (!replaced) out.push(`${name}=${value}`);
	fsMod.mkdirSync(hubRoot, { recursive: true });
	fsMod.writeFileSync(envFilePath(hubRoot), out.join('\n') + '\n', 'utf-8');
}

/**
 * Make sure the hub's .gitignore lists .env (when the hub has a .gitignore).
 *
 * @param {string} hubRoot
 * @param {typeof fs} [fsMod]
 */
export function ensureEnvGitignored(hubRoot, fsMod = fs) {
	const gitignorePath = path.join(hubRoot, '.gitignore');
	if (!fsMod.existsSync(gitignorePath)) return;
	const content = fsMod.readFileSync(gitignorePath, 'utf-8');
	const lines = content.split(/\r?\n/).map((l) => l.trim());
	if (lines.includes('.env') || lines.includes('/.env')) return;
	fsMod.writeFileSync(gitignorePath, content.trimEnd() + '\n.env\n', 'utf-8');
}

// ── Telegram bot token ───────────────────────────────────────────────────────

/**
 * @param {{ hubRoot: string, fsMod?: typeof fs }} options
 * @returns {string|null}
 */
export function readTelegramBotToken({ hubRoot, fsMod = fs }) {
	return readEnvValue(hubRoot, TELEGRAM_BOT_TOKEN_VAR, fsMod);
}

/**
 * Store the Telegram bot token in the hub's .env and keep .env out of git.
 *
 * @param {{ hubRoot: string, fsMod?: typeof fs }} options
 * @param {string} value
 */
export function storeTelegramBotToken({ hubRoot, fsMod = fs }, value) {
	setEnvValue(hubRoot, TELEGRAM_BOT_TOKEN_VAR, value, fsMod);
	ensureEnvGitignored(hubRoot, fsMod);
}

/**
 * True when a parsed workspace.config.json still holds a Telegram bot token
 * (the layout older setups wrote).
 *
 * @param {object|null|undefined} config
 */
export function configHoldsTelegramBotToken(config) {
	const token = config?.telegram?.bot_token;
	return typeof token === 'string' ? token.length > 0 : token != null;
}

function backupStamp(now) {
	return now
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d+Z$/, 'Z');
}

/**
 * Move a Telegram bot token still kept in workspace.config.json to .env and
 * remove it from the config. A token already in .env wins: the config one is
 * then just removed. Before the config is rewritten, a backup of it without
 * the token goes to .setup/ (gitignored on a hub).
 *
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {typeof fs} [options.fsMod]
 * @param {Date} [options.now]
 * @returns {{ moved: boolean, envAlreadySet?: boolean, backupPath?: string }}
 */
export function migrateTelegramBotToken({
	hubRoot,
	fsMod = fs,
	now = new Date(),
}) {
	const configPath = path.join(hubRoot, 'workspace.config.json');
	let config;
	try {
		config = JSON.parse(fsMod.readFileSync(configPath, 'utf-8'));
	} catch {
		return { moved: false };
	}
	if (!configHoldsTelegramBotToken(config)) return { moved: false };

	const token = String(config.telegram.bot_token);
	const envAlreadySet = readTelegramBotToken({ hubRoot, fsMod }) !== null;
	if (!envAlreadySet) storeTelegramBotToken({ hubRoot, fsMod }, token);

	const telegramRest = { ...config.telegram };
	delete telegramRest.bot_token;
	const cleaned = { ...config, telegram: telegramRest };
	const serialized = JSON.stringify(cleaned, null, 2) + '\n';

	const backupDir = path.join(hubRoot, '.setup');
	const backupPath = path.join(
		backupDir,
		`workspace.config.backup-${backupStamp(now)}.json`,
	);
	fsMod.mkdirSync(backupDir, { recursive: true });
	fsMod.writeFileSync(backupPath, serialized, 'utf-8');
	fsMod.writeFileSync(configPath, serialized, 'utf-8');
	return { moved: true, envAlreadySet, backupPath };
}

// ── Relay API token ──────────────────────────────────────────────────────────

/** @param {string} hubRoot */
export function relayApiTokenPath(hubRoot) {
	return path.join(hubRoot, 'relay', RELAY_API_TOKEN_FILE);
}

/**
 * Read the relay API token, or null when the file is missing or does not
 * hold a well-formed token.
 *
 * @param {{ hubRoot: string, fsMod?: typeof fs }} options
 * @returns {string|null}
 */
export function readRelayApiToken({ hubRoot, fsMod = fs }) {
	try {
		const token = String(
			fsMod.readFileSync(relayApiTokenPath(hubRoot), 'utf-8'),
		).trim();
		return API_TOKEN_PATTERN.test(token) ? token : null;
	} catch {
		return null;
	}
}

function systemTool(name, env) {
	const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
	// Absolute path: a Git-for-Windows or MSYS `whoami` earlier on PATH takes
	// different arguments.
	return path.win32.join(root, 'System32', name);
}

/**
 * The current Windows user's SID, from `whoami /user`.
 *
 * @param {{ execFn?: typeof execFileSync, env?: object }} [options]
 * @returns {string}
 */
export function currentWindowsUserSid({
	execFn = execFileSync,
	env = process.env,
} = {}) {
	const out = String(
		execFn(systemTool('whoami.exe', env), ['/user', '/fo', 'csv', '/nh'], {
			encoding: 'utf-8',
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
		}),
	);
	const match = out.match(/"(S-1-[0-9-]+)"/);
	if (!match) throw new Error('could not read the current user SID');
	return match[1];
}

/**
 * Limit a file to the current user. POSIX: mode 0600. Windows: drop inherited
 * and explicit entries, then grant full control to the current user's SID
 * only (icacls). Throws when the restriction cannot be applied.
 *
 * @param {string} filePath
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {typeof fs} [options.fsMod]
 * @param {typeof execFileSync} [options.execFn]
 * @param {object} [options.env]
 */
export function restrictToCurrentUser(
	filePath,
	{
		platform = process.platform,
		fsMod = fs,
		execFn = execFileSync,
		env = process.env,
	} = {},
) {
	if (platform !== 'win32') {
		fsMod.chmodSync(filePath, 0o600);
		return;
	}
	const sid = currentWindowsUserSid({ execFn, env });
	const icacls = systemTool('icacls.exe', env);
	const opts = { windowsHide: true, stdio: 'ignore' };
	execFn(icacls, [filePath, '/reset'], opts);
	execFn(icacls, [filePath, '/inheritance:r', '/grant:r', `*${sid}:F`], opts);
}

/**
 * Return the relay API token, creating it on first call: 32 random bytes,
 * hex-encoded, in relay/api-token limited to the current user. The file is
 * written to a temporary name, restricted, filled and then renamed, so the
 * token is never readable by others, even briefly.
 *
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {typeof fs} [options.fsMod]
 * @param {string} [options.platform]
 * @param {typeof execFileSync} [options.execFn]
 * @param {object} [options.env]
 * @param {(n: number) => Buffer} [options.randomBytes]
 * @returns {string}
 */
export function ensureRelayApiToken({
	hubRoot,
	fsMod = fs,
	platform = process.platform,
	execFn = execFileSync,
	env = process.env,
	randomBytes = crypto.randomBytes,
}) {
	const tokenPath = relayApiTokenPath(hubRoot);
	const restrict = (p) =>
		restrictToCurrentUser(p, { platform, fsMod, execFn, env });

	const existing = readRelayApiToken({ hubRoot, fsMod });
	if (existing) {
		try {
			restrict(tokenPath);
		} catch (err) {
			throw new Error(
				`could not limit ${tokenPath} to the current user: ${err.message}`,
				{ cause: err },
			);
		}
		return existing;
	}

	fsMod.mkdirSync(path.dirname(tokenPath), { recursive: true });
	const token = randomBytes(RELAY_API_TOKEN_BYTES).toString('hex');
	const tmpPath = `${tokenPath}.${process.pid}.tmp`;
	try {
		fsMod.writeFileSync(tmpPath, '', { mode: 0o600 });
		restrict(tmpPath);
		// r+ opens the restricted empty file in place: no re-create, so the
		// mode/ACL just applied stays.
		fsMod.writeFileSync(tmpPath, token, { encoding: 'utf-8', flag: 'r+' });
		fsMod.renameSync(tmpPath, tokenPath);
	} catch (err) {
		try {
			fsMod.unlinkSync(tmpPath);
		} catch {
			// best-effort
		}
		throw new Error(
			`could not create ${tokenPath} readable by the current user only: ${err.message}`,
			{ cause: err },
		);
	}
	return token;
}

/**
 * Compare a presented token with the expected one in constant time (both are
 * hashed first, so their lengths do not leak either).
 *
 * @param {string|null|undefined} presented
 * @param {string} expected
 * @returns {boolean}
 */
export function tokensMatch(presented, expected) {
	if (typeof presented !== 'string' || typeof expected !== 'string') {
		return false;
	}
	if (expected.length === 0) return false;
	const a = crypto.createHash('sha256').update(presented).digest();
	const b = crypto.createHash('sha256').update(expected).digest();
	return crypto.timingSafeEqual(a, b);
}

/**
 * The `Authorization` header value for a relay API token.
 *
 * @param {string} token
 */
export function bearerHeader(token) {
	return `Bearer ${token}`;
}
