/**
 * vault-plugin-config.js — the vault's `.obsidian/community-plugins.json` and
 * `core-plugins.json` as setup-owned files, the same pattern as hub-mcp.js.
 *
 * Obsidian rewrites both files as the user toggles plugins, so release tier
 * branches do not track them (hub.gitignore ignores everything under
 * `vault/.obsidian/`; setup downloads the plugins' code, see vault-plugin-install.js). packageHub() keeps a
 * copy of each, taken from the deploy output, under
 * `pipelines/deploy/templates/vault-plugin-config/`. Setup creates a missing file
 * from its template. When the file exists, community-plugins.json gets back only
 * REQUIRED_COMMUNITY_PLUGINS, so a plugin the user removed is not re-enabled.
 * core-plugins.json gets the template keys the user lacks. Every other entry the
 * user added or set is kept.
 *
 * app.json holds Obsidian's "Excluded files" list (userIgnoreFilters). Setup adds
 * the agent run-record folder to it, so run records stay out of the graph, search
 * and quick switcher. Only that one filter is ever added; every other key and
 * filter stays, in order, and none is removed.
 */

import fs from 'node:fs';
import path from 'node:path';

export const VAULT_PLUGIN_CONFIG_FILES = [
	'community-plugins.json',
	'core-plugins.json',
	'app.json',
];

/** The vault viewer's settings folder, relative to the vault. */
export const VAULT_CONFIG_DIR = '.obsidian';

const COMMUNITY_PLUGINS_FILE = 'community-plugins.json';
const APP_FILE = 'app.json';

/** Folder (relative to the vault) where agent run records are written. */
export const RUN_RECORDS_FILTER = 'Workspace/Runs/';

/** The shipped app.json: also the fallback when no template file is present. */
export const APP_JSON_TEMPLATE = { userIgnoreFilters: [RUN_RECORDS_FILTER] };

/** Printed when app.json cannot be used and was left as is. */
export const APP_JSON_UNUSABLE_WARNING =
	'WARNING: .obsidian/app.json could not be read as an Excluded files list; it was left as is, so agent run records may show in the Obsidian graph.';

/** What the user is told after setup changed app.json. */
export const APP_JSON_RESTART_NOTICE =
	'Restart Obsidian to apply the change to Excluded files. Obsidian keeps its settings in memory and can write over app.json.';

/**
 * Community plugins that setup re-adds to an existing community-plugins.json.
 * The vault tools need the REST API plugin. The other shipped plugins are
 * enabled only when setup creates the file, so a user's removal of them stands.
 */
export const REQUIRED_COMMUNITY_PLUGINS = ['obsidian-local-rest-api'];

export function vaultPluginConfigTemplateDir(hubRoot) {
	return path.join(
		hubRoot,
		'pipelines',
		'deploy',
		'templates',
		'vault-plugin-config',
	);
}

function isObject(v) {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Copy the deploy-composed files into the template folder (packaging only).
 * @returns {{ written: string[] }}
 */
export function writeVaultPluginConfigTemplates(stagingDir, fsMod = fs) {
	const written = [];
	const outDir = vaultPluginConfigTemplateDir(stagingDir);
	for (const name of VAULT_PLUGIN_CONFIG_FILES) {
		if (name === APP_FILE) {
			// Deploy does not write app.json; the template comes from this module.
			if (!fsMod.existsSync(path.join(stagingDir, 'vault'))) continue;
			fsMod.mkdirSync(outDir, { recursive: true });
			fsMod.writeFileSync(
				path.join(outDir, name),
				JSON.stringify(APP_JSON_TEMPLATE, null, 2) + '\n',
			);
			written.push(name);
			continue;
		}
		const src = path.join(stagingDir, 'vault', '.obsidian', name);
		if (!fsMod.existsSync(src)) continue;
		fsMod.mkdirSync(outDir, { recursive: true });
		fsMod.writeFileSync(path.join(outDir, name), fsMod.readFileSync(src));
		written.push(name);
	}
	return { written };
}

/**
 * Add each required community plugin the user's list lacks. Every other entry
 * is kept as it is. Returns null when the user's value is not an array (file
 * left as is).
 */
function mergeCommunityPlugins(existing) {
	if (!Array.isArray(existing)) return null;
	const next = [...existing];
	for (const id of REQUIRED_COMMUNITY_PLUGINS) {
		if (!next.includes(id)) next.push(id);
	}
	return next;
}

/**
 * Add the template keys the user's object lacks; a value the user set is kept.
 * Returns null when either side is not an object (file left as is).
 */
function mergeObjectConfig(existing, template) {
	if (isObject(template) && isObject(existing)) {
		return { ...template, ...existing };
	}
	return null;
}

/**
 * Whether a filter entry already excludes the run-record folder. An entry
 * covers it when it names the folder (with or without a trailing or leading
 * slash) or a folder above it. Regular-expression entries (wrapped in slashes)
 * are not interpreted: only a literal entry counts.
 */
export function coversRunRecords(entry) {
	if (typeof entry !== 'string') return false;
	const norm = entry
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\.?\/+/, '')
		.replace(/\/+$/, '')
		.toLowerCase();
	if (norm === '') return false;
	const target = RUN_RECORDS_FILTER.replace(/\/$/, '').toLowerCase();
	return norm === target || target.startsWith(norm + '/');
}

/** True when the app.json value already excludes the run-record folder. */
export function appJsonHasRunRecordsFilter(value) {
	return (
		isObject(value) &&
		Array.isArray(value.userIgnoreFilters) &&
		value.userIgnoreFilters.some(coversRunRecords)
	);
}

/**
 * Add the run-record filter to app.json's userIgnoreFilters unless an entry
 * already covers it. Never removes or reorders anything. Returns null when the
 * value is not an object, or userIgnoreFilters is present but not an array.
 */
function mergeAppJson(existing) {
	if (!isObject(existing)) return null;
	if (
		existing.userIgnoreFilters !== undefined &&
		!Array.isArray(existing.userIgnoreFilters)
	) {
		return null;
	}
	if (appJsonHasRunRecordsFilter(existing)) return existing;
	return {
		...existing,
		userIgnoreFilters: [
			...(existing.userIgnoreFilters ?? []),
			RUN_RECORDS_FILTER,
		],
	};
}

/**
 * Create or complete the vault's plugin config files and app.json (setup).
 *
 * @param {object} opts
 * @param {string} opts.hubRoot
 * @param {object} [opts.fsMod]
 * @param {boolean} [opts.createOnly]  Create a missing file and leave an existing one
 *   untouched (doctor's repair); setup leaves this off and also completes existing files.
 * @returns {Array<{ file: string, status: 'created'|'updated'|'unchanged'|'unusable'|'no-template'|'no-vault' }>}
 */
export function ensureVaultPluginConfig({
	hubRoot,
	fsMod = fs,
	createOnly = false,
}) {
	const vaultRoot = path.join(hubRoot, 'vault');
	if (!fsMod.existsSync(vaultRoot)) {
		return VAULT_PLUGIN_CONFIG_FILES.map((file) => ({
			file,
			status: 'no-vault',
		}));
	}
	const obsidianDir = path.join(vaultRoot, '.obsidian');
	const results = [];
	for (const file of VAULT_PLUGIN_CONFIG_FILES) {
		const templatePath = path.join(vaultPluginConfigTemplateDir(hubRoot), file);
		const target = path.join(obsidianDir, file);
		let templateRaw;
		if (fsMod.existsSync(templatePath)) {
			templateRaw = fsMod.readFileSync(templatePath, 'utf-8');
		} else if (file === APP_FILE) {
			// A source checkout has no packaged template; the content is fixed.
			templateRaw = JSON.stringify(APP_JSON_TEMPLATE, null, 2) + '\n';
		} else {
			results.push({ file, status: 'no-template' });
			continue;
		}
		if (createOnly && file === APP_FILE) {
			// Doctor reports a missing app.json instead of writing it.
			results.push({ file, status: 'unchanged' });
			continue;
		}
		if (!fsMod.existsSync(target)) {
			fsMod.mkdirSync(obsidianDir, { recursive: true });
			fsMod.writeFileSync(target, templateRaw, 'utf-8');
			results.push({ file, status: 'created' });
			continue;
		}
		if (createOnly) {
			results.push({ file, status: 'unchanged' });
			continue;
		}
		let merged;
		try {
			const existing = JSON.parse(fsMod.readFileSync(target, 'utf-8'));
			if (file === COMMUNITY_PLUGINS_FILE) {
				merged = mergeCommunityPlugins(existing);
			} else if (file === APP_FILE) {
				merged = mergeAppJson(existing);
			} else {
				merged = mergeObjectConfig(existing, JSON.parse(templateRaw));
			}
		} catch {
			merged = null;
		}
		if (merged === null) {
			results.push({ file, status: 'unusable' });
			continue;
		}
		const content = JSON.stringify(merged, null, 2) + '\n';
		const current = fsMod.readFileSync(target, 'utf-8');
		if (
			content === current ||
			JSON.stringify(merged) === JSON.stringify(JSON.parse(current))
		) {
			results.push({ file, status: 'unchanged' });
			continue;
		}
		fsMod.writeFileSync(target, content, 'utf-8');
		results.push({ file, status: 'updated' });
	}
	return results;
}
