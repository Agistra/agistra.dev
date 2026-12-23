/**
 * Where the relay talks to the Telegram Bot API.
 *
 * The address is https://api.telegram.org. One override exists so tests can
 * point a real daemon at a fake server on this machine. It cannot redirect a
 * real hub's bot token by accident:
 * - it is an environment variable of the daemon process, not a config or .env
 *   setting, so setup and a copied hub never carry it;
 * - it accepts only an http address on the loopback interface, so the token
 *   cannot leave the machine through it;
 * - it applies only to a bot token that starts with "fake-", which no real
 *   token does (real ones are `<digits>:<secret>`);
 * - any other combination throws, so the token is never sent to the real API
 *   while an override is set, and the daemon refuses to start.
 */

export const TELEGRAM_API_OVERRIDE_VAR = 'RELAY_TELEGRAM_API_FOR_TESTS';
export const TELEGRAM_API_DEFAULT = 'https://api.telegram.org';
export const FAKE_BOT_TOKEN_PREFIX = 'fake-';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * @param {string} botToken
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} base address without a trailing slash
 */
export function telegramApiBase(botToken, env = process.env) {
	const override = env[TELEGRAM_API_OVERRIDE_VAR];
	if (override === undefined || override === '') return TELEGRAM_API_DEFAULT;

	let url;
	try {
		url = new URL(override);
	} catch {
		throw new Error(`${TELEGRAM_API_OVERRIDE_VAR} is not a valid URL`);
	}
	if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
		throw new Error(
			`${TELEGRAM_API_OVERRIDE_VAR} must be an http address on 127.0.0.1, localhost or [::1]`,
		);
	}
	if (!String(botToken).startsWith(FAKE_BOT_TOKEN_PREFIX)) {
		throw new Error(
			`${TELEGRAM_API_OVERRIDE_VAR} is set but the bot token is not a test token (it must start with "${FAKE_BOT_TOKEN_PREFIX}"); refusing to use it`,
		);
	}
	return url.origin;
}

/**
 * @param {string} botToken
 * @param {string} method  Bot API method, e.g. getUpdates
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function telegramMethodUrl(botToken, method, env = process.env) {
	return `${telegramApiBase(botToken, env)}/bot${botToken}/${method}`;
}
