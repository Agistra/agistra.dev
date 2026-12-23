import { parseTelegramUpdate } from './parse.js';
import {
	rejectionReason,
	buildRejection,
	formatRejection,
} from './allowlist.js';
import { isAddressedToRouter } from '../core/names.js';
import { telegramMethodUrl } from './telegram-api.js';

/** Wait between polls after a good answer. */
export const POLL_INTERVAL_MS = 1000;
/** After an error the wait doubles each time, up to this. */
export const MAX_BACKOFF_MS = 60_000;
/** The longest wait Telegram's retry_after (429) is allowed to impose. */
export const MAX_RETRY_AFTER_MS = 300_000;

/**
 * Wait before the next poll after `failures` errors in a row. Telegram's
 * retry_after (seconds, sent with a 429) is a floor.
 *
 * @param {number} failures  1 for the first error
 * @param {number} [retryAfterSec]
 * @returns {number} milliseconds
 */
export function backoffDelayMs(failures, retryAfterSec) {
	const exponential = Math.min(
		MAX_BACKOFF_MS,
		POLL_INTERVAL_MS * 2 ** Math.max(0, failures - 1),
	);
	const asked = Number.isFinite(retryAfterSec)
		? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAfterSec) * 1000)
		: 0;
	return Math.max(exponential, asked);
}

function defaultLogRejection(line) {
	process.stderr.write(`relay ${line}\n`);
}

/**
 * Process one Telegram update: filter relay group, allowlist, Router address, parse, enqueue.
 *
 * @param {object} options
 * @param {object} options.update
 * @param {string} options.relayGroupId
 * @param {string[]} options.allowedSenders  Empty or missing rejects every sender.
 * @param {string} options.routerDisplayName
 * @param {string} [options.routerTelegramHandle]
 * @param {import('../core/queue.js').InboundQueue} options.queue
 * @param {(job: import('../core/adapter-contract.js').InboundJob) => void | Promise<void>} [options.afterEnqueue]
 * @param {(line: string) => void} [options.logRejection]  Receives one relay
 *   log line per rejected sender (IDs, time, reason, text hash; never the text).
 * @param {() => Date} [options.nowFn]
 * @param {(err: Error) => void} [options.onError]  Receives an afterEnqueue
 *   that rejects. (One that throws before returning still throws out of here.)
 * @returns {'enqueued'|'ignored'|'unknown_sender'|'not_addressed'|null}
 */
export function processTelegramUpdate({
	update,
	relayGroupId,
	allowedSenders,
	routerDisplayName,
	routerTelegramHandle,
	queue,
	afterEnqueue,
	logRejection = defaultLogRejection,
	nowFn = () => new Date(),
	onError = () => {},
}) {
	const msg = update?.message ?? update?.edited_message;
	if (!msg?.chat?.id) return null;
	if (String(msg.chat.id) !== String(relayGroupId)) return 'ignored';

	const messageText = msg.text ?? msg.caption ?? '';
	if (
		!isAddressedToRouter(messageText, msg, {
			routerDisplayName,
			routerTelegramHandle,
		})
	) {
		return 'not_addressed';
	}

	const reason = rejectionReason(msg.from?.id, allowedSenders);
	if (reason) {
		logRejection(
			formatRejection(
				buildRejection({
					senderId: msg.from?.id,
					chatId: msg.chat.id,
					text: messageText,
					reason,
					now: nowFn(),
				}),
			),
		);
		return 'unknown_sender';
	}

	const parsed = parseTelegramUpdate(update, routerDisplayName);
	if (!parsed) return null;

	const job = queue.enqueue(parsed);
	if (afterEnqueue) {
		Promise.resolve(afterEnqueue(job)).catch((err) =>
			onError(err instanceof Error ? err : new Error(String(err))),
		);
	}
	return 'enqueued';
}

/**
 * Long-poll Telegram getUpdates, parse inbound, enqueue structured jobs.
 *
 * @param {object} options
 * @param {string} options.botToken
 * @param {string} options.relayGroupId
 * @param {string[]} options.allowedSenders
 * @param {string} options.routerDisplayName
 * @param {string} [options.routerTelegramHandle]
 * @param {import('../core/queue.js').InboundQueue} options.queue
 * @param {(job: import('../core/adapter-contract.js').InboundJob) => void | Promise<void>} [options.afterEnqueue]
 * @param {(line: string) => void} [options.logRejection]
 * @param {typeof fetch} [options.fetchFn]
 * @param {() => boolean} [options.shouldRun]
 * @param {(err: Error) => void} [options.onError]
 * @param {typeof setTimeout} [options.setTimeoutFn]  Injected clock for tests.
 * @param {typeof clearTimeout} [options.clearTimeoutFn]
 * @returns {{ stop: () => void, polling: boolean }}
 */
export function startPoller({
	botToken,
	relayGroupId,
	allowedSenders,
	routerDisplayName,
	routerTelegramHandle,
	queue,
	afterEnqueue,
	logRejection,
	fetchFn = fetch,
	shouldRun = () => true,
	onError = () => {},
	setTimeoutFn = setTimeout,
	clearTimeoutFn = clearTimeout,
}) {
	let offset = 0;
	let failures = 0;
	let stopped = false;
	let polling = false;
	let timer = null;

	async function tick() {
		if (stopped || !shouldRun()) return;
		polling = true;
		let retryAfterSec;
		try {
			const url = new URL(telegramMethodUrl(botToken, 'getUpdates'));
			url.searchParams.set('timeout', '25');
			url.searchParams.set('offset', String(offset));
			const response = await fetchFn(url.toString());
			const data = await response.json();
			if (!data.ok) {
				const failure = new Error(data.description || 'getUpdates failed');
				failure.errorCode = data.error_code;
				retryAfterSec = Number(data.parameters?.retry_after);
				throw failure;
			}
			failures = 0;
			for (const update of data.result ?? []) {
				if (update.update_id >= offset) {
					offset = update.update_id + 1;
				}
				processTelegramUpdate({
					update,
					relayGroupId,
					allowedSenders,
					routerDisplayName,
					routerTelegramHandle,
					afterEnqueue,
					queue,
					logRejection,
					onError,
				});
			}
		} catch (err) {
			failures += 1;
			onError(err instanceof Error ? err : new Error(String(err)));
		} finally {
			polling = false;
			if (!stopped && shouldRun()) {
				const delay =
					failures === 0
						? POLL_INTERVAL_MS
						: backoffDelayMs(failures, retryAfterSec);
				timer = setTimeoutFn(tick, delay);
			}
		}
	}

	tick();

	return {
		get polling() {
			return polling;
		},
		stop() {
			stopped = true;
			if (timer) clearTimeoutFn(timer);
		},
	};
}
