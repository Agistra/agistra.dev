import http from 'node:http';
import { validateOutboundPayload, sendTextMessage } from './send.js';
import { formatOutboundToRemote } from '../core/names.js';
import { tokensMatch } from '../core/secrets.js';

/** Method each path accepts. /inbox/next is POST: it moves a job to processing. */
const ROUTES = {
	'/health': 'GET',
	'/inbox/stats': 'GET',
	'/inbox/next': 'POST',
	'/inbox/ack': 'POST',
	'/outbound': 'POST',
};

/**
 * Local HTTP API of the relay daemon. Every request must:
 * - carry no Origin header (browsers send one; the relay's own clients do not),
 * - name this server in Host as 127.0.0.1:<port> or localhost:<port> (blocks
 *   DNS rebinding),
 * - present the per-install token as `Authorization: Bearer <token>`,
 * - for POST, send Content-Type application/json (a no-cors browser POST
 *   cannot).
 *
 * @param {object} options
 * @param {import('../core/config.js').RelayConfig} options.config
 * @param {import('../core/queue.js').InboundQueue} options.queue
 * @param {() => boolean} options.isPolling
 * @param {string} options.apiToken  Token from relay/api-token.
 * @param {typeof fetch} [options.fetchFn]
 * @returns {import('node:http').Server}
 */
export function createHttpServer({
	config,
	queue,
	isPolling,
	apiToken,
	fetchFn = fetch,
}) {
	if (typeof apiToken !== 'string' || apiToken.length === 0) {
		throw new Error('relay API token is required');
	}

	const server = http.createServer(async (req, res) => {
		try {
			const rejection = checkRequest(req, apiToken) ?? checkRoute(req);
			if (rejection) {
				// Drain any body so the connection closes cleanly.
				req.resume();
				json(
					res,
					rejection.status,
					{ ok: false, error: rejection.error },
					rejection.headers,
				);
				return;
			}

			const urlPath = req.url?.split('?')[0] ?? '';
			if (urlPath === '/health') {
				const stats = queue.stats();
				json(res, 200, {
					ok: true,
					channel: 'telegram',
					polling: isPolling(),
					inbox_pending: stats.pending,
					inbox_processing: stats.processing,
				});
				return;
			}

			if (urlPath === '/inbox/stats') {
				json(res, 200, { ok: true, ...queue.stats() });
				return;
			}

			if (urlPath === '/inbox/next') {
				await readJsonBody(req);
				const job = queue.peekNext();
				json(res, 200, { ok: true, job: job ?? null });
				return;
			}

			if (urlPath === '/inbox/ack') {
				const body = await readJsonBody(req);
				if (!body?.job_id) {
					json(res, 400, { ok: false, error: 'job_id is required' });
					return;
				}
				const job = queue.ack(String(body.job_id));
				json(res, 200, { ok: true, job_id: job.id, status: job.status });
				return;
			}

			// /outbound
			const body = await readJsonBody(req);
			const payload = validateOutboundPayload(body, config.relayGroupId);
			const text = formatOutboundToRemote(payload.text, config.remoteAgentName);
			const result = await sendTextMessage({
				botToken: config.botToken,
				chatId: config.relayGroupId,
				text,
				replyToMessageId: payload.reply_to_message_id,
				fetchFn,
			});
			json(res, 200, { ok: true, message_id: result.result?.message_id });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			json(res, 400, { ok: false, error: message });
		}
	});

	return server;
}

/**
 * Origin, Host and token checks, in that order. Returns null when the request
 * may proceed.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} apiToken
 * @returns {{ status: number, error: string, headers?: object }|null}
 */
function checkRequest(req, apiToken) {
	if (req.headers.origin !== undefined) {
		return { status: 403, error: 'cross-origin requests are not accepted' };
	}
	const port = req.socket.localPort;
	const host = String(req.headers.host ?? '').toLowerCase();
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
		return { status: 403, error: 'host not allowed' };
	}
	const match = /^Bearer\s+(\S+)\s*$/i.exec(
		String(req.headers.authorization ?? ''),
	);
	if (!match || !tokensMatch(match[1], apiToken)) {
		return {
			status: 401,
			error: 'missing or wrong relay API token',
			headers: { 'WWW-Authenticate': 'Bearer' },
		};
	}
	return null;
}

/**
 * Path, method and (for POST) Content-Type checks. Returns null when the
 * request may proceed.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ status: number, error: string, headers?: object }|null}
 */
function checkRoute(req) {
	const urlPath = req.url?.split('?')[0] ?? '';
	const method = ROUTES[urlPath];
	if (!method) return { status: 404, error: 'not found' };
	if (req.method !== method) {
		return {
			status: 405,
			error: `use ${method} for ${urlPath}`,
			headers: { Allow: method },
		};
	}
	if (method === 'POST' && !isJsonContentType(req.headers['content-type'])) {
		return { status: 415, error: 'Content-Type must be application/json' };
	}
	return null;
}

function isJsonContentType(value) {
	if (typeof value !== 'string') return false;
	return value.split(';')[0].trim().toLowerCase() === 'application/json';
}

function json(res, status, body, headers = {}) {
	res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	res.end(JSON.stringify(body));
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			try {
				const raw = Buffer.concat(chunks).toString('utf-8');
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error('invalid JSON body'));
			}
		});
		req.on('error', reject);
	});
}
