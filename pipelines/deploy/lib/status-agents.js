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
import { routeWaitingOn } from './status-fields.js';
import { plural } from './status-summary.js';
import { AGENT_PROFILE_LOCATIONS } from './agent-discovery.js';
import { leadingTaskId } from './tasks.js';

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
		file: t.file,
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

/** The groups of the pull request card, in the order shown, and what each waits for. */
export const PR_GROUPS = [
	'server-qa',
	'team-lead',
	'qa-running',
	'ready-to-merge',
	'other',
];

const TEAM_LEAD_WORDS = /\b(token|approv\w*)\b/i;

/**
 * Every open PR once. A repository that was renamed is reached under two names
 * (tickets still point at the old one, the checkout at the new one), and GitHub
 * answers both with the same PRs, so the PR is keyed by its lower-cased
 * `owner/repo` and number, taken from its url. Each entry keeps every
 * repository key it was read under, to find its ticket under either.
 *
 * @returns {{ repo: string, pr: object, sources: { repo: string, data: object }[] }[]}
 */
function distinctOpenPrs(gh) {
	const seen = new Map();
	for (const [repo, data] of Object.entries(gh.repos)) {
		for (const pr of data.openPrs ?? []) {
			const fromUrl = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/i.exec(
				pr.url ?? '',
			);
			const name = (fromUrl ? fromUrl[1] : repo).toLowerCase();
			const id = `${name}#${pr.number}`;
			let entry = seen.get(id);
			if (!entry) {
				entry = { repo, pr, sources: [] };
				seen.set(id, entry);
			}
			// show the name the PR's own url gives
			if (repo.toLowerCase() === name) entry.repo = repo;
			entry.sources.push({ repo, data });
		}
	}
	return [...seen.values()];
}

/**
 * The ticket of a PR that has no closing reference, from its names: the head
 * branch `feat/task_<id>` (or `fix/task_<id>`, with a suffix), then a single
 * `task_<id>` in the title or body. Only in the project whose tickets link to the PR's
 * repository (under either name); two projects, or two tickets named, give null.
 * An Azure Repos repository has no ticket links: its projects are those whose
 * checkouts point at it (`data.projects`) and that have tickets.
 */
function ticketFromNames(pr, sources, tickets) {
	// the name in the PR's own url first: a project that still links the old
	// name of a renamed repository is not "the project of this repo"
	const own = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\//i.exec(pr.url ?? '');
	const projectsOf = (names) =>
		new Set(
			tickets
				.filter(
					(t) =>
						t.github &&
						names.has(`${t.github.owner}/${t.github.repo}`.toLowerCase()),
				)
				.map((t) => t.project),
		);
	const azure = sources.find((x) => x.data.projects)?.data.projects;
	let projects = azure
		? new Set(tickets.filter((t) => azure.has(t.project)).map((t) => t.project))
		: own
			? projectsOf(new Set([own[1].toLowerCase()]))
			: new Set();
	if (projects.size === 0) {
		projects = projectsOf(new Set(sources.map((x) => x.repo.toLowerCase())));
	}
	if (projects.size !== 1) return null;
	const [project] = projects;
	const find = (n) => tickets.find((t) => t.ref === `${project}#task_${n}`);
	// the id `text` starts with, when `end` matches what follows it
	const idAt = (text, end) => {
		const id = leadingTaskId(text);
		return id && end.test(text.slice(`task_${id}`.length)) ? id : null;
	};
	const branch = /^(?:feat|fix)\/(.*)$/.exec(pr.headRefName ?? '');
	const fromBranch = idAt(branch?.[1], /^(?:$|[-_/.])/);
	if (fromBranch) {
		const t = find(fromBranch);
		if (t) return t;
	}
	const named = new Set(
		`${pr.title ?? ''}\n${pr.body ?? ''}`
			.split(/\b(?=task_)/)
			.map((part) => idAt(part, /^(?!\w)/))
			.filter(Boolean),
	);
	return named.size === 1 ? (find([...named][0]) ?? null) : null;
}

/**
 * Every open PR of the tracked repos, grouped by what it waits for. Read from
 * what the status already has (the ticket's state, its `waiting_on` and its
 * `ask`, the issue's labels, the open runs): no extra GitHub call.
 *
 *   ready-to-merge  the ticket passed QA (state or label) and the PR is not merged;
 *   team-lead       the ticket waits on the team lead, or its ask or notes name a token or an approval;
 *   qa-running      a Tester run is open on the ticket;
 *   server-qa       the ticket is ready for QA or review and no Tester run is open;
 *   other           still being built, or no ticket.
 *
 * `lane` says who the PR waits for, in the words of the status line: `architect`
 * (no ticket, ready for review, or ready for QA with verifier Architect), `qa`
 * (Tester), `server` (a "## Server QA" section in the ticket), `you` (the team
 * lead: a token, an approval, or a merge) or `building` (Builder).
 *
 * @returns {{ repo: string, number: number, title: string, url: string, branch: string,
 *   draft: boolean, ticket: string|null, waits_for: string, reason: string|null, lane: string }[]}
 */
export function pullRequestGroups({ gh, tickets, active = [] }) {
	const byIssue = new Map();
	for (const t of tickets) {
		if (t.github) {
			byIssue.set(
				`${t.github.owner}/${t.github.repo}#${t.github.number}`.toLowerCase(),
				t,
			);
		}
	}
	const testing = new Set(
		active.filter((r) => r.agent === 'tester' && r.ticket).map((r) => r.ticket),
	);
	const out = [];
	for (const { repo, pr, sources } of distinctOpenPrs(gh)) {
		let ticket = null;
		const labels = new Set();
		for (const source of sources) {
			for (const n of closingIssueNumbers(pr)) {
				const local = byIssue.get(`${source.repo}#${n}`.toLowerCase());
				if (local) ticket ??= local;
				for (const l of source.data.issues?.get(n)?.labels ?? []) labels.add(l);
			}
		}
		ticket ??= ticketFromNames(pr, sources, tickets);
		const state = ticket?.state ?? null;
		const notes = `${ticket?.ask ?? ''} ${ticket?.meta?.notes ?? ''}`;
		const readyForQa =
			state === 'ready-for-qa' || labels.has('state:ready-for-qa');
		const readyForReview =
			state === 'ready-for-review' || labels.has('state:ready-for-review');
		let waits = 'other';
		let reason = null;
		let lane = 'building';
		if (state === 'qa-passed' || labels.has('state:qa-passed')) {
			waits = 'ready-to-merge';
			lane = 'you';
		} else if (
			ticket &&
			(routeWaitingOn(ticket.waitingOn) === 'needs_you' ||
				TEAM_LEAD_WORDS.test(notes))
		) {
			waits = 'team-lead';
			reason = ticket.ask ?? null;
			lane = 'you';
		} else if (ticket && testing.has(ticket.ref)) {
			waits = 'qa-running';
			lane = 'qa';
		} else if (readyForQa || readyForReview) {
			waits = 'server-qa';
		}
		if (lane === 'building') {
			if (!ticket) lane = 'architect';
			else if (ticket.serverQa) lane = 'server';
			else if (readyForReview) lane = 'architect';
			else if (readyForQa) {
				lane = norm(ticket.meta?.verifier) === 'architect' ? 'architect' : 'qa';
			}
		}
		out.push({
			repo,
			number: pr.number,
			title: pr.title,
			url: pr.url,
			branch: pr.headRefName,
			draft: Boolean(pr.isDraft),
			ticket: ticket?.ref ?? null,
			waits_for: waits,
			reason,
			lane,
		});
	}
	return out.sort(
		(a, b) =>
			PR_GROUPS.indexOf(a.waits_for) - PR_GROUPS.indexOf(b.waits_for) ||
			a.repo.localeCompare(b.repo) ||
			a.number - b.number,
	);
}

/**
 * Open PRs that wait for the Architect (see `lane`), each once, and the count
 * of every other open PR by what it waits for. The two add up to the distinct
 * open PRs.
 */
export function prsToReview({ gh, tickets, active = [] }) {
	const all = pullRequestGroups({ gh, tickets, active });
	const review = all
		.filter((p) => p.lane === 'architect')
		.map((p) => ({
			repo: p.repo,
			number: p.number,
			title: p.title,
			url: p.url,
			branch: p.branch,
			draft: p.draft,
			ticket: p.ticket,
		}))
		.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
	const others = { total: 0, qa: 0, server: 0, you: 0, building: 0 };
	for (const p of all) {
		if (p.lane === 'architect') continue;
		others.total++;
		others[p.lane]++;
	}
	return { review, others };
}

function byQueueOrder(a, b) {
	if (a.queue !== null && b.queue !== null && a.queue !== b.queue) {
		return a.queue - b.queue;
	}
	if (a.queue !== null && b.queue === null) return -1;
	if (a.queue === null && b.queue !== null) return 1;
	return a.number - b.number || a.ref.localeCompare(b.ref);
}

/** The config display name, then the profile's own name, then the id. */
export function agentLabel(id, config, profileNames = {}) {
	const display = config?.agents?.[id]?.displayName;
	return typeof display === 'string' && display.trim() !== ''
		? display.trim()
		: (profileNames[id] ?? id.charAt(0).toUpperCase() + id.slice(1));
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
	requests = [],
}) {
	const agents = visibleAgents(agentIds, config);
	const out = {};
	for (const id of agents) {
		const runs = active.filter((r) => r.agent === id);
		out[id] = {
			agent: id,
			label: agentLabel(id, config, profileNames),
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
		const { review, others } = prsToReview({ gh, tickets, active });
		out.architect.prs_to_review = review;
		out.architect.other_prs = others;
		out.architect.to_scope = tickets
			.filter(
				(t) =>
					t.open &&
					norm(t.meta?.agent) === 'architect' &&
					TO_SCOPE_STATUSES.has(norm(t.meta?.status)),
			)
			.sort(byQueueOrder)
			.map(brief);
		const waitingRequests = requests.filter((r) => r.state === 'waiting');
		if (waitingRequests.length > 0) out.architect.requests = waitingRequests;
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
		parts.push(
			`${plural(entry.waiting_for_go.length, 'ticket')} waiting for your go`,
		);
	}
	if (entry.prs_to_review?.length > 0) {
		parts.push(
			`${plural(entry.prs_to_review.length, 'pull request')} to review`,
		);
	}
	const others = entry.other_prs;
	if (others?.total > 0) {
		const why = [
			[others.qa, 'waiting for QA'],
			[others.server, 'for the server'],
			[others.you, 'for you'],
			[others.building, 'being built'],
		]
			.filter(([n]) => n > 0)
			.map(([n, w]) => `${n} ${w}`);
		parts.push(
			`${others.total} other open ${others.total === 1 ? 'pull request' : 'pull requests'}: ${why.join(', ')}`,
		);
	}
	if (entry.to_scope?.length > 0)
		parts.push(`${plural(entry.to_scope.length, 'ticket')} to plan`);
	if (entry.requests?.length > 0) {
		parts.push(`${plural(entry.requests.length, 'start request')} to review`);
	}
	return `${name}: ${parts.join(', ')}`;
}
