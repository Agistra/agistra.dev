/**
 * The npm command to name in a message, for the machine the hub runs on:
 * `npm.cmd` on Windows, where PowerShell's npm.ps1 shim swallows the `--`
 * separator and fails when script running is disabled, and `npm` elsewhere
 * (`npm.cmd` does not exist there).
 *
 * Decided at runtime: a hub can be packaged on one OS and used on another.
 * This is for text a person reads and pastes. Code that starts npm has its own
 * resolution.
 */
export function npmCommand(platform = process.platform) {
	return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * `text` with each `npm run` rewritten to the command for `platform`. The task
 * CLI stays `npm run task`: agents run it, and the permission rules match only
 * that text (lib/task-permission.js).
 */
export function withNpmCommand(text, platform = process.platform) {
	return text.replace(/\bnpm(?= run (?!task\b))/g, npmCommand(platform));
}
