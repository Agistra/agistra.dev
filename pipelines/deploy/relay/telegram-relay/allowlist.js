import crypto from 'node:crypto';

/**
 * Why a sender is not allowed, or null when it is. The allowlist fails
 * closed: an empty or missing list rejects every sender.
 *
 * @param {number | string | undefined} senderId
 * @param {string[] | undefined} allowedSenders
 * @returns {'empty_allowlist' | 'no_sender_id' | 'not_in_allowlist' | null}
 */
export function rejectionReason(senderId, allowedSenders) {
	if (!Array.isArray(allowedSenders) || allowedSenders.length === 0) {
		return 'empty_allowlist';
	}
	if (senderId == null) return 'no_sender_id';
	return allowedSenders.map(String).includes(String(senderId))
		? null
		: 'not_in_allowlist';
}

/**
 * @param {number | string | undefined} senderId
 * @param {string[] | undefined} allowedSenders
 * @returns {boolean}
 */
export function isAllowedSender(senderId, allowedSenders) {
	return rejectionReason(senderId, allowedSenders) === null;
}

/**
 * The trace kept for a rejected message: sender ID, chat ID, time, reason and
 * a SHA-256 of the text. The text itself is never kept, and the record goes to
 * the relay log only, never into an agent's memory.
 *
 * @param {object} options
 * @param {number | string | undefined} options.senderId
 * @param {number | string | undefined} options.chatId
 * @param {string} options.text
 * @param {string} options.reason
 * @param {Date} [options.now]
 * @returns {{senderId: string, chatId: string, at: string, reason: string, textSha256: string}}
 */
export function buildRejection({
	senderId,
	chatId,
	text,
	reason,
	now = new Date(),
}) {
	return {
		senderId: senderId == null ? 'unknown' : String(senderId),
		chatId: chatId == null ? 'unknown' : String(chatId),
		at: now.toISOString(),
		reason,
		textSha256: crypto
			.createHash('sha256')
			.update(text ?? '', 'utf8')
			.digest('hex'),
	};
}

/**
 * One relay log line for a rejection.
 *
 * @param {ReturnType<typeof buildRejection>} r
 * @returns {string}
 */
export function formatRejection(r) {
	return `rejected sender=${r.senderId} chat=${r.chatId} at=${r.at} reason=${r.reason} text_sha256=${r.textSha256}`;
}
