/**
 * task-moves.js — the one table of allowed ticket moves, and the check against
 * it. The "Transition Permissions" table in the ticket-lifecycle-mode skill
 * shows the same rows (a test compares the two).
 *
 * A move is checked on from, to and the ticket's verifier. `role` says who is
 * meant to make it; the script cannot know who runs it, so it is not checked.
 */

/** The table's word for a ticket that has no status or one of the old todo names. */
export const NOT_STARTED = 'not started';

const NOT_STARTED_VALUES = [
	'',
	'todo',
	'state:todo',
	'state:ready-for-implementation',
];

const row = (from, to, role, verifier) =>
	Object.freeze({ from, to, role, ...(verifier && { verifier }) });

export const MOVES = Object.freeze([
	row([NOT_STARTED], 'state:ready-for-implementation', 'Technical Lead'),
	row([NOT_STARTED], 'state:in-progress', 'Developer'),
	row(['state:in-progress'], 'state:ready-for-review', 'Developer'),
	row(['state:ready-for-review'], 'state:changes-requested', 'Technical Lead'),
	row(
		['state:ready-for-review'],
		'state:qa-passed',
		'Technical Lead',
		'Architect',
	),
	row(
		['state:ready-for-review', 'state:in-progress'],
		'state:ready-for-qa',
		'Technical Lead',
	),
	row(['state:ready-for-qa'], 'state:qa-passed', 'Technical Lead', 'Automated'),
	row(['state:ready-for-qa'], 'state:qa-passed', 'QA', 'Tester'),
	row(['state:ready-for-qa'], 'state:changes-requested', 'QA', 'Tester'),
	row(
		['state:ready-for-qa'],
		'state:changes-requested',
		'Technical Lead',
		'Automated',
	),
	row(['state:changes-requested'], 'state:in-progress', 'Developer'),
	row([NOT_STARTED], 'dropped', 'Team Lead'),
	row(['state:qa-passed'], 'closed', 'Team Lead'),
]);

export const OVERRIDE_FORM = '--override "<reason>" --by architect|team-lead';

/** A status value as the table names it: the todo names and `done` folded in. */
function stateOf(status) {
	const text = String(status ?? '')
		.trim()
		.replace(/^(["'])(.*)\1$/, '$2');
	if (NOT_STARTED_VALUES.includes(text)) return NOT_STARTED;
	return text === 'done' ? 'closed' : text;
}

/** What `task create --status` accepts: not started, or in progress. */
export const CREATE_STATES = Object.freeze([
	...NOT_STARTED_VALUES.filter(Boolean),
	'state:in-progress',
]);

const sameVerifier = (a, b) =>
	String(a ?? '')
		.trim()
		.toLowerCase() === b.toLowerCase();

const rowsFrom = (from) => MOVES.filter((m) => m.from.includes(from));

const OPEN_STATES = new Set([NOT_STARTED, ...MOVES.flatMap((m) => m.from)]);

/**
 * Null when the move is allowed, else the refusal as one line. Staying in the
 * same state is always allowed. `mergeCheck` is set by the merge check only:
 * it may close a ticket from any open state.
 */
export function refuseMove({ from, to, verifier, mergeCheck = false }) {
	const current = stateOf(from);
	const target = stateOf(to);
	if (current === target) return null;
	if (mergeCheck && target === 'closed' && OPEN_STATES.has(current)) {
		return null;
	}
	const fits = (m) => !m.verifier || sameVerifier(verifier, m.verifier);
	const wanted = rowsFrom(current).filter((m) => stateOf(m.to) === target);
	if (wanted.some(fits)) return null;

	const next = [
		...new Set(
			rowsFrom(current)
				.filter((m) => fits(m) && stateOf(m.to) !== current)
				.map((m) => m.to),
		),
	];
	const shown = String(from ?? '').trim() || '(no status)';
	const why = wanted.length
		? `needs verifier ${wanted.map((m) => m.verifier).join(' or ')} (this ticket: ${String(verifier ?? '').trim() || 'none'})`
		: 'is not a move in the flow';
	return `${shown} -> ${to} ${why}. Allowed next: ${next.join(', ') || 'none'}. Override: ${OVERRIDE_FORM}.`;
}
