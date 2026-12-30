#!/usr/bin/env node
/**
 * Check relay daemon health.
 *
 * Usage:
 *   node pipelines/deploy/relay/telegram-relay/status.js --hub <hub-root>
 */
import { loadRelayConfig, resolveHubRoot } from './config.js';
import { bearerHeader, readRelayApiToken } from '../core/secrets.js';
import { installCrashReporter } from '../../lib/error-sources.js';
import { npmCommand } from '../../lib/npm-command.js';

installCrashReporter({ source: 'npm-run' });

const hubRoot = resolveHubRoot(process.argv.slice(2));

let config;
try {
	config = loadRelayConfig({ hubRoot, requireBotToken: false });
} catch (err) {
	process.stderr.write(`relay status: ${err.message}\n`);
	process.exit(1);
}

const url = `http://127.0.0.1:${config.daemonPort}/health`;

try {
	const token = readRelayApiToken({ hubRoot });
	const response = await fetch(url, {
		headers: token ? { Authorization: bearerHeader(token) } : {},
	});
	const data = await response.json();
	if (data.ok) {
		process.stdout.write(
			`relay OK — channel=${data.channel} polling=${data.polling} inbox_pending=${data.inbox_pending}\n`,
		);
		process.exit(0);
	}
	process.stderr.write(`relay NOT OK: ${JSON.stringify(data)}\n`);
	process.exit(1);
} catch {
	process.stderr.write(
		`relay daemon not reachable at ${url} — start with: ${npmCommand()} run relay -- --hub ${hubRoot}\n`,
	);
	process.exit(1);
}
