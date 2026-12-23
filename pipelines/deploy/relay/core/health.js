import { bearerHeader } from './secrets.js';

const PROBE_TIMEOUT_MS = 2000;

/**
 * Probe the relay daemon's /health. A port that accepts the connection but
 * does not answer in time counts as 'bad', not 'unreachable': something still
 * holds it.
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
			headers: token ? { Authorization: bearerHeader(token) } : {},
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const data = await res.json();
		return res.ok && data?.ok === true ? 'ok' : 'bad';
	} catch (err) {
		return err?.name === 'TimeoutError' ? 'bad' : 'unreachable';
	}
}
