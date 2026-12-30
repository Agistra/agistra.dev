/**
 * status-summary.js: plain-language reads of a status document.
 *
 * The `--summary` option of `npm run status` prints `summaryLines`: two or three short
 * sentences a chat reply can quote. The live terminal view uses `needsYouItems`
 * and `healthIssues` for the same lists, so the screen and the summary count
 * the same things.
 *
 * Everything here reads the document `buildStatus` returns. Nothing reads a
 * ticket, a run record or GitHub.
 */
import { nightlyLines } from './status-nightly.js';
import { sanitize } from './terminal-text.js';

const IRREGULAR_PLURALS = { 'pull request': 'pull requests' };

/** "1 agent", "2 agents". */
export function plural(n, word) {
	return `${n} ${n === 1 ? word : (IRREGULAR_PLURALS[word] ?? `${word}s`)}`;
}

function clip(text, max) {
	const chars = Array.from(text);
	return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** A project-qualified ticket reference without its project: the project is rarely needed on a short line. */
export function shortRef(ref) {
	const text = String(ref ?? '');
	const at = text.indexOf('#');
	return at >= 0 ? text.slice(at + 1) : text;
}

/** "Builder 2", from a run or a waiting-agent row and the document's agent labels. */
export function agentName(status, row) {
	const label = agentLabel(status, row.agent);
	return sanitize(row.instance ? `${label} ${row.instance}` : label);
}

/** The display name of an agent id: such as "Architect". */
export function agentLabel(status, agentId) {
	const label =
		status.by_agent?.[agentId]?.label ??
		String(agentId).charAt(0).toUpperCase() + String(agentId).slice(1);
	return sanitize(label);
}

/** Ticket states in plain words. */
const STATE_WORDS = {
	todo: 'not started',
	'in-progress': 'in progress',
	'ready-for-qa': 'ready for QA',
	'ready-for-review': 'ready for review',
	'qa-passed': 'passed QA',
	'changes-requested': 'changes requested',
	'qa-failed': 'QA failed',
};

export function stateWords(state) {
	const text = String(state ?? '');
	return STATE_WORDS[text] ?? text.replace(/-/g, ' ');
}

/** "12m", "1h05m". */
export function duration(minutes) {
	const m = Math.max(0, Math.round(Number(minutes) || 0));
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/**
 * Everything waiting on the team lead, in the order to read it: agents waiting
 * first, then tickets, merges, memory, plugin blocks and nightly failures.
 *
 * @param {object} status  a status document
 * @param {object[]} [plugins]  loaded status plugins (for their lines)
 * @returns {{ kind: string, text: string, urgent: boolean, raw: object }[]}
 *   `raw` is the source row of the document, for a details view.
 */
export function needsYouItems(status, plugins = []) {
	const need = status.needs_you ?? {};
	const items = [];
	for (const w of need.waiting_agents ?? []) {
		const what = w.activity_text ?? w.ticket;
		const name = agentName(status, w);
		items.push({
			kind: 'agent',
			raw: w,
			agent: w.agent,
			urgent: true,
			name,
			what: what ? sanitize(what) : '',
			reason: w.message ? sanitize(w.message) : '',
			short: `${name}${what ? ` (${sanitize(what)})` : ''}${w.message ? `: ${sanitize(w.message)}` : ''}`,
			text: `${name} is waiting for you${what ? ` (${sanitize(what)})` : ''}${w.message ? `: ${sanitize(w.message)}` : ''}`,
		});
	}
	for (const t of need.tickets ?? []) {
		const key = shortRef(t.ticket);
		items.push({
			kind: 'ticket',
			raw: t,
			key,
			urgent: false,
			text: `${key} ${sanitize(t.title)}: ${t.ask ? sanitize(t.ask) : `waiting for ${sanitize(t.waiting_on)}`}`,
		});
	}
	for (const p of need.prs_to_merge ?? []) {
		items.push({
			kind: 'pr',
			raw: p,
			key: `PR ${p.number}`,
			urgent: false,
			text: `PR ${p.number}: passed QA, not merged: ${sanitize(p.title)}`,
		});
	}
	for (const m of need.memory ?? []) {
		const key = agentLabel(status, m.agent);
		items.push({
			kind: 'memory',
			raw: m,
			agent: m.agent,
			key,
			urgent: false,
			text: `${key}: ${sanitize(m.summary)}`,
		});
	}
	for (const plugin of plugins) {
		const out = plugin.needsLines?.(need[plugin.STATUS_PLUGIN_ID]) ?? {
			items: [],
		};
		for (const line of out.items) {
			items.push({ kind: 'plugin', urgent: false, text: sanitize(line) });
		}
	}
	for (const line of nightlyLines(need.nightly)) {
		items.push({ kind: 'nightly', urgent: false, text: sanitize(line) });
	}
	return items;
}

/**
 * One problem. `lead`, `subject` and `tail` joined are the text; a narrow line
 * cuts the subject and keeps the reason in the tail.
 */
function issue(kind, lead, subject = '', tail = '', key = undefined) {
	const text = `${lead}${subject}${tail}`;
	// `key` names the problem across reads, when the text itself changes
	return { kind, key: key ?? text, text, lead, subject, tail };
}

/** Problems for the health block: red CI, red scheduled runs, stuck agents, drift. */
export function healthIssues(status) {
	const h = status.health ?? {
		ci: [],
		scheduled: [],
		stuck_runs: [],
		drift: [],
	};
	return [
		...(h.ci ?? [])
			.filter((c) => c.failing)
			.map((c) => ({
				kind: 'ci',
				text: `Tests are failing on ${c.branch} in ${c.repo} (${sanitize(c.workflow)})`,
			})),
		...(h.scheduled ?? [])
			.filter((c) => c.failing)
			.map((c) => ({
				kind: 'scheduled',
				text: `A scheduled run is failing in ${c.repo} (${sanitize(c.workflow)})`,
			})),
		...(h.stuck_runs ?? []).map((r) =>
			issue(
				'stuck',
				`${agentName(status, r)} looks stuck on `,
				sanitize(
					r.activity_text ??
						r.ticket ??
						(r.session ? 'a chat session' : 'no ticket'),
				),
				`, no sign of life for ${duration(r.idle_minutes)}`,
				r.run,
			),
		),
		...(h.stale_runs ?? []).map((r) => {
			const what = sanitize(r.activity_text ?? r.ticket ?? 'no ticket');
			return r.stale_reason === 'open-after-report'
				? issue(
						'stale',
						`${agentName(status, r)}: reported ${duration(r.quiet_minutes)} ago on `,
						what,
						', run still open',
						r.run,
					)
				: issue(
						'stale',
						`${agentName(status, r)}: no activity for ${duration(r.quiet_minutes)} on `,
						what,
						', run still open',
						r.run,
					);
		}),
		...(h.drift ?? []).map((d) => {
			// "[project] file: reason": the file is what a narrow line may cut
			const text = sanitize(d);
			const at = text.indexOf(': ');
			const azure =
				text.includes('the work item is') ||
				(status.azure_devops?.projects ?? []).some((p) =>
					text.startsWith(`[${p}]`),
				);
			const where = azure ? 'Azure DevOps' : 'GitHub';
			return at > 0
				? issue(
						'drift',
						`Ticket and ${where} do not match: `,
						text.slice(0, at),
						text.slice(at),
					)
				: issue('drift', `Ticket and ${where} do not match: ${text}`);
		}),
	];
}

/** Unique tickets sitting in QA, across every agent's list. */
function ticketsInQa(status) {
	const seen = new Set();
	for (const a of Object.values(status.by_agent ?? {})) {
		for (const t of [...(a.ready ?? []), ...(a.waiting_for_go ?? [])]) {
			if (t.state === 'ready-for-qa') seen.add(t.ticket);
		}
	}
	return seen.size;
}

function problemCounts(issues, perProject = false) {
	const count = (...kinds) =>
		issues.filter((i) => kinds.includes(i.kind)).length;
	const runs = count('ci', 'scheduled');
	const parts = [];
	if (runs > 0) parts.push(`${plural(runs, 'failing test run')}`);
	if (count('stuck') > 0) parts.push(`${count('stuck')} stuck`);
	if (count('stale') > 0)
		parts.push(`${plural(count('stale'), 'open run')} gone quiet`);
	if (count('drift') > 0) {
		const n = count('drift');
		parts.push(
			`${plural(n, 'ticket')} that ${n === 1 ? 'does' : 'do'} not match ${perProject ? `${n === 1 ? 'its' : 'their'} tracker` : 'GitHub'}`,
		);
	}
	return parts.join(', ');
}

/**
 * Two or three plain lines for a chat reply.
 *
 *   2 agents working, 1 waiting for you: Builder 1 (Implementing a ticket): needs a permission.
 *   Nothing else needs you.
 *   3 tickets in QA, 2 queued, 1 done today.
 */
export function summaryLines(status, plugins = []) {
	const active = status.active ?? [];
	const waiting = active.filter((a) => a.live_state === 'waiting');
	const idle = active.filter((a) => a.live_state === 'idle');
	const stuck = active.filter(
		(a) => a.live_state !== 'waiting' && a.live_state !== 'idle' && a.stuck,
	);
	const working = active.length - waiting.length - idle.length;

	// Line 1: who is doing what.
	let first;
	if (active.length === 0) {
		first = 'No agents are running.';
	} else {
		const parts = [];
		// The first phrase names the agents; later phrases only give the number.
		const phrase = (n, rest) =>
			parts.length === 0 ? `${plural(n, 'agent')} ${rest}` : `${n} ${rest}`;
		const stuckNote = stuck.length > 0 ? ` (${stuck.length} stuck)` : '';
		if (working > 0) parts.push(`${phrase(working, 'working')}${stuckNote}`);
		if (waiting.length > 0)
			parts.push(phrase(waiting.length, 'waiting for you'));
		if (idle.length > 0) parts.push(phrase(idle.length, 'idle'));
		first = parts.join(', ');
		first += '.';
	}
	const needs = needsYouItems(status, plugins);
	const agentItems = needs.filter((n) => n.kind === 'agent');
	if (agentItems.length > 0) {
		const shown = agentItems
			.slice(0, 2)
			.map((n) => clip(n.short, 110))
			.join('; ');
		const more =
			agentItems.length > 2 ? `; and ${agentItems.length - 2} more` : '';
		first = `${first.slice(0, -1)}: ${shown}${more}.`;
	}

	// Line 2: what else needs the team lead.
	const others = needs.filter((n) => n.kind !== 'agent');
	let second;
	if (others.length === 0) {
		second =
			agentItems.length > 0 ? 'Nothing else needs you.' : 'Nothing needs you.';
	} else {
		const tickets = others.filter((n) => n.kind === 'ticket').length;
		const prs = others.filter((n) => n.kind === 'pr').length;
		const rest = others.length - tickets - prs;
		const parts = [];
		if (tickets > 0)
			parts.push(`${plural(tickets, 'ticket')} waiting for your answer`);
		if (prs > 0) parts.push(`${plural(prs, 'pull request')} to merge`);
		if (rest > 0) {
			parts.push(plural(rest, tickets + prs > 0 ? 'other item' : 'item'));
		}
		second = `${agentItems.length > 0 ? 'Also needs you' : 'Needs you'}: ${parts.join(', ')}.`;
	}

	// Line 3: the rest of the picture, and problems.
	const queued = (status.queue ?? []).reduce((n, g) => n + g.tickets.length, 0);
	const inQa = ticketsInQa(status);
	const done = status.done_today?.tickets?.length ?? 0;
	const third = [
		...(inQa > 0 ? [`${plural(inQa, 'ticket')} in QA`] : []),
		`${queued} queued`,
		`${done} done today`,
	].join(', ');
	const problems = problemCounts(
		healthIssues(status),
		Boolean(status.azure_devops),
	);
	// One last pass: whatever a field held, no line can carry a control character.
	return [
		first,
		second,
		`${third}.${problems ? ` Problems: ${problems}.` : ''}`,
	].map(sanitize);
}

/** The summary as printed text. */
export function summaryText(status, plugins = []) {
	return `${summaryLines(status, plugins).join('\n')}\n`;
}
