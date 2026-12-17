/**
 * status-agents.js: the per-agent grouping of the status document (`by_agent`).
 *
 * One entry per agent profile present in the hub (Router only when a remote
 * team is configured): its open runs, the tickets it can act on, and for
 * Architect the PRs to review and the tickets to scope. Everything is derived
 * from what status-cli.js already read; nothing here reads or writes a file.
 *
 * Who a ticket belongs to is the one table below (AGENT_ROLE_TABLE). Build
 * work belongs to the ticket's `agent`; QA belongs to its `verifier`.
 */
import fs from 'node:fs';
import path from 'node:path';

import { closingIssueNumbers } from './status-github.js';
import { AGENT_PROFILE_LOCATIONS } from './agent-discovery.js';

/**
 * The role/state table: which agent acts on a ticket in which state.
 *
 * `agent`        the agent id.
 * `assignedBy`   'agent' matches the ticket's `agent` field; 'verifier' matches its `verifier` field.
 * `state`        the ticket's lifecycle token (see tasks.js stateToToken).
 * `needsGo`      true when the ticket must carry a `go` date to count as ready;
 *                without it the ticket is listed under `waiting_for_go`. `go` gates
 *                dispatch of build work only, so QA and review rows are false.
 *
 * Builder: ready-for-implementation, changes-requested, in-progress.
 * Tester: ready-for-qa where the verifier is Tester.
 * Architect: ready-for-qa and ready-for-review where the verifier is Architect,
 * plus the build states.
 * Every other agent profile in the hub: the build states, for tickets with
 * `agent: <its id>` (see GENERIC_AGENT_STATES); `go` gates them.
 */
export const AGENT_ROLE_TABLE = [
	{ agent: 'builder', assignedBy: 'agent', state: 'todo', needsGo: true },
	{
		agent: 'builder',
		assignedBy: 'agent',
		state: 'changes-requested',
		needsGo: true,
	},
	{
		agent: 'builder',
		assignedBy: 'agent',
		state: 'in-progress',
		needsGo: true,
	},
	{
		agent: 'tester',
		assignedBy: 'verifier',
		state: 'ready-for-qa',
		needsGo: false,
	},
	{
		agent: 'architect',
		assignedBy: 'verifier',
		state: 'ready-for-qa',
		needsGo: false,
	},
	{
		agent: 'architect',
		assignedBy: 'verifier',
		state: 'ready-for-review',
		needsGo: false,
	},
	{ agent: 'architect', assignedBy: 'agent', state: 'todo', needsGo: true },
	{
		agent: 'architect',
		assignedBy: 'agent',
		state: 'changes-requested',
		needsGo: true,
	},
	{
		agent: 'architect',
		assignedBy: 'agent',
		state: 'in-progress',
		needsGo: true,
	},
];

/** States any other agent profile acts on, for tickets assigned to it by `agent`. */
export const GENERIC_AGENT_STATES = [
	'todo',
	'changes-requested',
	'in-progress',
];

const EXPLICIT_AGENTS = new Set(AGENT_ROLE_TABLE.map((r) => r.agent));

/** Table rows plus one generic row per build state for each other agent. */
export function roleRows(agentIds) {
	const rows = [...AGENT_ROLE_TABLE];
	for (const agent of agentIds) {
		if (EXPLICIT_AGENTS.has(agent)) continue;
		for (const state of GENERIC_AGENT_STATES) {
			rows.push({ agent, assignedBy: 'agent', state, needsGo: true });
		}
	}
	return rows;
}

const PROFILE_NAME = /^[\w .&-]{1,40}$/;

/**
 * The `name:` of each agent's deployed profile (its front matter), first
 * adapter folder that has one. An id with no readable name is left out.
 *
 * @returns {Record<string, string>}
 */
export function readProfileNames({ hubRoot, agentIds, fsMod = fs }) {
	const out = {};
	for (const id of agentIds) {
		for (const loc of AGENT_PROFILE_LOCATIONS) {
			let text;
			try {
				text = fsMod.readFileSync(
					path.join(hubRoot, ...loc.dir, `${id}${loc.suffix}`),
					'utf-8',
				);
			} catch {
				continue;
			}
			const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
			const m = front ? /^name:[ \t]*(.+?)[ \t]*$/m.exec(front[1]) : null;
			const name = m ? m[1].replace(/^["']|["']$/g, '').trim() : '';
			if (PROFILE_NAME.test(name)) {
				out[id] = name;
				break;
			}
		}
	}
	return out;
}

/** Raw `status:` values that mean "this still needs scoping" for Architect. */
const TO_SCOPE_STATUSES = new Set([
	'state:todo',
	'todo',
	'state:backlog',
	'backlog',
]);

const norm = (v) =>
	String(v ?? '')
		.trim()
		.toLowerCase();

function brief(t) {
	return {
		ticket: t.ref,
		project: t.project,
		title: t.title,
		state: t.state,
		go: t.go,
		queue: t.queue,
	};
}

/**
 * The agents shown: every profile in the hub, Router only with a remote team.
 * @param {string[]} agentIds  discovered profile ids
 * @param {object|null} config
 */
export function visibleAgents(agentIds, config) {
	const remote = config?.remoteTeam?.enabled === true;
	return [...new Set(agentIds)]
		.filter((id) => id !== 'router' || remote)
		.sort();
}

/**
 * `idle`, `waiting`, `working` or `stuck`. An agent waiting for the team lead
 * is "waiting" first. It is "working" when a run that is not stuck says it is
 * working, or has no live state (a hub without the hooks). A run that has
 * gone quiet is never "working", and one whose live state is idle is idle.
 */
export function agentState(runs) {
	if (runs.length === 0) return 'idle';
	if (runs.some((r) => r.live_state === 'waiting')) return 'waiting';
	if (runs.some((r) => !r.stuck && r.live_state !== 'idle')) return 'working';
	return runs.some((r) => r.stuck) ? 'stuck' : 'idle';
}

/** Table rows that put a ticket in an agent's lists, or []. */
function rowsFor(ticket, rows) {
	return rows.filter(
		(row) =>
			row.state === ticket.state &&
			norm(ticket.meta?.[row.assignedBy]) === row.agent,
	);
}

/**
 * Open PRs the Architect should look at: in tracked repos, whose ticket is not
 * yet QA passed (those are `prs_to_merge`) or finished.
 */
export function prsToReview({ gh, tickets }) {
	const byIssue = new Map();
	for (const t of tickets) {
		if (t.github)
			byIssue.set(`${t.github.owner}/${t.github.repo}#${t.github.number}`, t);
	}
	const out = [];
	for (const [repo, data] of Object.entries(gh.repos)) {
		for (const pr of data.openPrs ?? []) {
			let ticket = null;
			let passed = false;
			for (const n of closingIssueNumbers(pr)) {
				const local = byIssue.get(`${repo}#${n}`);
				const issue = data.issues?.get(n);
				if (local) ticket ??= local;
				if (
					local?.state === 'qa-passed' ||
					local?.state === 'done' ||
					issue?.labels.includes('state:qa-passed')
				) {
					passed = true;
				}
			}
			if (passed) continue;
			out.push({
				repo,
				number: pr.number,
				title: pr.title,
				url: pr.url,
				branch: pr.headRefName,
				draft: Boolean(pr.isDraft),
				ticket: ticket?.ref ?? null,
			});
		}
	}
	return out.sort(
		(a, b) => a.repo.localeCompare(b.repo) || a.number - b.number,
	);
}

function byQueueOrder(a, b) {
	if (a.queue !== null && b.queue !== null && a.queue !== b.queue) {
		return a.queue - b.queue;
	}
	if (a.queue !== null && b.queue === null) return -1;
	if (a.queue === null && b.queue !== null) return 1;
	return a.number - b.number;
}

/**
 * Build `by_agent`.
 *
 * @param {object} opts
 * @param {string[]} opts.agentIds
 * @param {object|null} opts.config
 * @param {object[]} opts.tickets  from scanTickets
 * @param {object[]} opts.active   the `active` list; its objects are reused, not copied
 * @param {object} opts.gh         from readGithub
 * @param {string[]} opts.warnings  appended to
 * @param {Record<string, string>} [opts.profileNames]  from readProfileNames
 * @returns {Record<string, object>}
 */
export function buildByAgent({
	agentIds,
	config,
	tickets,
	active,
	gh,
	warnings,
	profileNames = {},
}) {
	const agents = visibleAgents(agentIds, config);
	const out = {};
	for (const id of agents) {
		const runs = active.filter((r) => r.agent === id);
		// Label: config display name, then the profile's own name, then the id.
		const display = config?.agents?.[id]?.displayName;
		out[id] = {
			agent: id,
			label:
				typeof display === 'string' && display.trim() !== ''
					? display.trim()
					: (profileNames[id] ?? id.charAt(0).toUpperCase() + id.slice(1)),
			state: agentState(runs),
			runs,
			ready: [],
			waiting_for_go: [],
		};
	}
	const allRows = roleRows(agents);
	const acts = new Set(allRows.map((r) => r.state));
	const unassigned = [];
	for (const t of tickets
		.filter((x) => x.open && !x.parked && !x.waitingOn)
		.sort(byQueueOrder)) {
		if (!acts.has(t.state)) continue;
		const rows = rowsFor(t, allRows).filter((row) => out[row.agent]);
		if (rows.length === 0) {
			unassigned.push(t.ref);
			continue;
		}
		for (const row of rows) {
			const list = row.needsGo && !t.go ? 'waiting_for_go' : 'ready';
			out[row.agent][list].push({
				...brief(t),
				role: row.assignedBy === 'verifier' ? 'qa' : 'build',
			});
		}
	}
	if (unassigned.length > 0 && agents.length > 0) {
		const shown = unassigned.slice(0, 5).join(', ');
		warnings.push(
			`${unassigned.length} ticket(s) in a state an agent acts on have no agent or verifier that matches a hub agent, so they are in no agent's list (${shown}${unassigned.length > 5 ? ', ...' : ''})`,
		);
	}
	if (out.architect) {
		out.architect.prs_to_review = prsToReview({ gh, tickets });
		out.architect.to_scope = tickets
			.filter(
				(t) =>
					t.open &&
					norm(t.meta?.agent) === 'architect' &&
					TO_SCOPE_STATUSES.has(norm(t.meta?.status)),
			)
			.sort(byQueueOrder)
			.map(brief);
	}
	return out;
}

/** One text line for an agent: "Builder: idle, 2 ready, 1 waiting for your go". */
export function agentLine(entry) {
	const name =
		entry.label ?? entry.agent.charAt(0).toUpperCase() + entry.agent.slice(1);
	const parts = [entry.state];
	const stuck = entry.runs.filter((r) => r.stuck).length;
	if (entry.state === 'working' && stuck > 0) parts.push(`${stuck} stuck`);
	if (entry.ready.length > 0) parts.push(`${entry.ready.length} ready`);
	if (entry.waiting_for_go.length > 0) {
		parts.push(`${entry.waiting_for_go.length} waiting for your go`);
	}
	if (entry.prs_to_review?.length > 0) {
		parts.push(`${entry.prs_to_review.length} PR(s) to review`);
	}
	if (entry.to_scope?.length > 0)
		parts.push(`${entry.to_scope.length} to scope`);
	return `${name}: ${parts.join(', ')}`;
}
