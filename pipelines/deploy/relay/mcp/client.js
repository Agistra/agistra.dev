import fs from 'node:fs';
import { loadRelayConfig } from '../core/config.js';
import { bearerHeader, readRelayApiToken } from '../core/secrets.js';
import { npmCommand } from '../../lib/npm-command.js';

/**
 * HTTP client for the local relay daemon. Every request carries the daemon's
 * API token (relay/api-token, read per request: the daemon creates it on its
 * first start, which may come after this client starts).
 *
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {typeof fetch} [options.fetchFn]
 * @param {typeof fs} [options.fsMod]
 */
export function createRelayClient({ hubRoot, fetchFn = fetch, fsMod = fs }) {
	const config = loadRelayConfig({ hubRoot, fsMod, requireBotToken: false });
	const baseUrl = `http://127.0.0.1:${config.daemonPort}`;

	async function request(method, urlPath, body) {
		const token = readRelayApiToken({ hubRoot, fsMod });
		if (!token) {
			throw new Error(
				`relay API token not found (relay/api-token); the daemon creates it on start: ${npmCommand()} run relay -- --hub ${hubRoot}`,
			);
		}
		const headers = { Authorization: bearerHeader(token) };
		if (body !== undefined) headers['Content-Type'] = 'application/json';
		let response;
		try {
			response = await fetchFn(`${baseUrl}${urlPath}`, {
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(
				`relay daemon not reachable at ${baseUrl} — start with: ${npmCommand()} run relay -- --hub ${hubRoot} (${msg})`,
				{ cause: err },
			);
		}

		let data;
		try {
			data = await response.json();
		} catch {
			throw new Error(
				`relay daemon returned non-JSON response (${response.status})`,
			);
		}

		if (!response.ok || data.ok === false) {
			throw new Error(data.error || `relay daemon error (${response.status})`);
		}
		return data;
	}

	return {
		status: () => request('GET', '/health'),
		send: ({ text, reply_to_message_id }) =>
			request('POST', '/outbound', { text, reply_to_message_id }),
		inboxPeek: () => request('POST', '/inbox/next', {}),
		inboxAck: (job_id) => request('POST', '/inbox/ack', { job_id }),
	};
}
