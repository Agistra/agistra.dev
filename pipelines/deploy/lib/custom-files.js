/**
 * custom-files.js - an organisation's own additions in the hub's `custom/`
 * folder: one agent file per deployed agent, its own skills and its own tips.
 *
 *   custom/agents/<agent>-custom.md   skill rows and routing lines for one agent
 *   custom/skills/<skill>/SKILL.md    the organisation's own skills
 *   custom/tips.json                  extra tips, same entry shape as tips-data.json
 *
 * Deploy creates the agent files and tips.json only when they are missing,
 * holding nothing but a header. Nothing here ever overwrites, moves or deletes
 * a file under `custom/`. Agents read their agent file at Session Start; the
 * tip of the day reads tips.json; doctor checks both through
 * checkCustomFiles().
 *
 * Ships to every tier: doctor.js and tips.js import it.
 */
import fs from 'node:fs';
import path from 'node:path';

export const CUSTOM_DIR = 'custom';
export const CUSTOM_TIPS_FILENAME = 'tips.json';

/** Hub-relative path (forward slashes) of an agent's custom file. */
export function customAgentRel(agentId) {
	return `${CUSTOM_DIR}/agents/${agentId}-custom.md`;
}

/** Hub-relative path (forward slashes) of the custom tips file. */
export const CUSTOM_TIPS_REL = `${CUSTOM_DIR}/${CUSTOM_TIPS_FILENAME}`;

/**
 * The header of a new custom agent file. It is one HTML comment, so a file
 * holding only this header carries no customisation.
 *
 * @param {string} agentId
 * @returns {string}
 */
export function customAgentHeader(agentId) {
	return [
		'<!--',
		`Your organisation's additions for the ${agentId} agent. Deploys and updates never change this file.`,
		'',
		'Add skill rows in the profile Skills table shape, with paths under custom/skills/:',
		'',
		'| Skill | When to read | Path |',
		'|-------|-------------|------|',
		'| my-skill | What the user gives you when this applies | `custom/skills/my-skill/SKILL.md` |',
		'',
		'Routing lines are optional, one per line under the table, for example:',
		'- Load `my-skill` before any change to the billing service.',
		'',
		'These lines add to the hub profile and never override it. When one conflicts with a',
		'hub rule or the security baseline, the agent follows the hub and warns the team lead,',
		'naming the line. `npm run doctor` warns when a path named here does not exist.',
		'A file with nothing but this comment means no customisation. Write below the comment.',
		'-->',
		'',
	].join('\n');
}

/** The content of a new custom tips file: an empty list. */
export const CUSTOM_TIPS_TEMPLATE =
	JSON.stringify(
		{
			_comment:
				'Your own tips for the tip of the day. Same entry shape as the hub tips: {"id": "...", "text": "..."}, with optional "tiers". Deploys and updates never change this file.',
			tips: [],
		},
		null,
		2,
	) + '\n';

/**
 * Create each missing custom agent file and the custom tips file. A file that
 * exists, whatever it holds, is left as it is.
 *
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {string[]} options.agentIds
 * @param {object} [options.fsMod]
 * @returns {{created: string[]}}  Absolute paths of the files created.
 */
export function ensureCustomFiles({ hubRoot, agentIds, fsMod = fs }) {
	const created = [];
	const wanted = [
		...agentIds.map((id) => [customAgentRel(id), customAgentHeader(id)]),
		[CUSTOM_TIPS_REL, CUSTOM_TIPS_TEMPLATE],
	];
	for (const [rel, content] of wanted) {
		const abs = path.join(hubRoot, ...rel.split('/'));
		if (fsMod.existsSync(abs)) continue;
		fsMod.mkdirSync(path.dirname(abs), { recursive: true });
		// 'wx' fails rather than replace a file that appeared meanwhile.
		fsMod.writeFileSync(abs, content, { encoding: 'utf-8', flag: 'wx' });
		created.push(abs);
	}
	return { created };
}

/** True for a tip entry the tip of the day can show. */
function isUsableTip(tip) {
	return (
		tip !== null &&
		typeof tip === 'object' &&
		typeof tip.id === 'string' &&
		tip.id.trim() !== '' &&
		typeof tip.text === 'string' &&
		tip.text.trim() !== '' &&
		(tip.tiers === undefined || Array.isArray(tip.tiers))
	);
}

/**
 * Read and validate custom/tips.json.
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {{present: boolean, tips: Array, error: string|null}}
 *   `error` is set when the file exists but does not parse or has the wrong
 *   shape; `tips` then is empty.
 */
export function readCustomTips(hubRoot, fsMod = fs) {
	const abs = path.join(hubRoot, CUSTOM_DIR, CUSTOM_TIPS_FILENAME);
	let raw;
	try {
		if (!fsMod.existsSync(abs))
			return { present: false, tips: [], error: null };
		raw = fsMod.readFileSync(abs, 'utf-8');
	} catch (err) {
		return {
			present: true,
			tips: [],
			error: `cannot be read (${err.code ?? err.message})`,
		};
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return {
			present: true,
			tips: [],
			error: `is not valid JSON (${err.message})`,
		};
	}
	if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tips)) {
		return {
			present: true,
			tips: [],
			error: 'has no "tips" list at the top level',
		};
	}
	return { present: true, tips: parsed.tips.filter(isUsableTip), error: null };
}

/**
 * The custom tips the tip of the day may show. Never throws: a missing,
 * unreadable or malformed file yields none.
 *
 * @param {string} hubRoot
 * @param {object} [fsMod]
 * @returns {Array}
 */
export function loadCustomTips(hubRoot, fsMod = fs) {
	try {
		return readCustomTips(hubRoot, fsMod).tips;
	} catch {
		return [];
	}
}

/** Remove HTML comments, keeping line breaks so line numbers stay right. */
function stripComments(text) {
	return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
}

/**
 * Paths named in a custom agent file, outside its comments: the Path column
 * of each Skills-table row, and every backticked token that starts with
 * `custom/` or `skills/` (hub paths in routing lines). Table header and
 * divider rows are skipped. Other backticked text, such as a command or a
 * path in a project repository, is not a hub path and is not checked.
 *
 * @param {string} text
 * @returns {Array<{line: number, path: string}>}
 */
export function pathsInCustomAgentFile(text) {
	const found = [];
	const seen = new Set();
	const add = (line, raw) => {
		const p = raw.trim().replace(/^`|`$/g, '').trim();
		if (!p || !p.includes('/') || /^[a-z]+:\/\//i.test(p)) return;
		const key = `${line}:${p}`;
		if (seen.has(key)) return;
		seen.add(key);
		found.push({ line, path: p });
	};
	stripComments(text)
		.split(/\r?\n/)
		.forEach((lineText, i) => {
			const line = i + 1;
			const trimmed = lineText.trim();
			if (trimmed.startsWith('|')) {
				const cells = trimmed
					.replace(/^\||\|$/g, '')
					.split('|')
					.map((c) => c.trim());
				const isDivider = cells.every((c) => /^:?-*:?$/.test(c));
				const isHeader = cells[0]?.toLowerCase() === 'skill';
				if (!isDivider && !isHeader && cells.length >= 3) add(line, cells[2]);
			}
			for (const m of lineText.matchAll(/`((?:custom|skills)\/[^`\s]+)`/g))
				add(line, m[1]);
		});
	return found;
}

/**
 * Doctor findings for the custom folder: paths in custom agent files that do
 * not exist (or point outside the hub), a custom tips file that does not
 * parse, and the parts of the folder that are missing (a hub updated from a
 * release older than the folder has none until setup runs). Reads only;
 * never throws.
 *
 * @param {object} options
 * @param {string} options.hubRoot
 * @param {object} [options.fsMod]
 * @returns {{agentFiles: number, problems: string[], missing: string[]}}
 */
export function checkCustomFiles({ hubRoot, fsMod = fs }) {
	const problems = [];
	let agentFiles = 0;
	const agentsDir = path.join(hubRoot, CUSTOM_DIR, 'agents');
	let names = [];
	try {
		if (fsMod.existsSync(agentsDir)) {
			names = fsMod
				.readdirSync(agentsDir)
				.filter((n) => n.endsWith('-custom.md'))
				.sort();
		}
	} catch {
		names = [];
	}
	const root = path.resolve(hubRoot);
	for (const name of names) {
		const rel = `${CUSTOM_DIR}/agents/${name}`;
		let text;
		try {
			text = fsMod.readFileSync(path.join(agentsDir, name), 'utf-8');
		} catch (err) {
			problems.push(`${rel} cannot be read (${err.code ?? err.message})`);
			continue;
		}
		agentFiles += 1;
		for (const { line, path: named } of pathsInCustomAgentFile(text)) {
			const abs = path.resolve(root, named);
			const inside = abs === root || abs.startsWith(root + path.sep);
			if (!inside) {
				problems.push(`${rel}:${line} names ${named}, outside the hub`);
			} else if (!fsMod.existsSync(abs)) {
				problems.push(`${rel}:${line} names ${named}, which does not exist`);
			}
		}
	}
	const tips = readCustomTips(hubRoot, fsMod);
	if (tips.error) problems.push(`${CUSTOM_TIPS_REL} ${tips.error}`);
	const missing = [];
	if (!safeExists(fsMod, agentsDir)) missing.push(`${CUSTOM_DIR}/agents/`);
	if (!tips.present) missing.push(CUSTOM_TIPS_REL);
	return { agentFiles, problems, missing };
}

function safeExists(fsMod, p) {
	try {
		return fsMod.existsSync(p);
	} catch {
		return false;
	}
}
