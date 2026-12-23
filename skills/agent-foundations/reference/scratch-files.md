## Scratch and temp files

- The hub's scratch folder is the one `npm run work -- scratch [<name>]` prints and creates: the `tmp` folder under the workspaces root. Use the full path it prints. Do not rebuild, shorten or join it onto another path by hand; a hub that sits inside that folder gets the same folder, not a second one inside it.
- Everything temporary goes there: scratch folders, scratch hubs, deploy and setup logs, report bodies, JSON payloads and downloaded files. Redirect command output into it (`> <folder>/deploy.log`), never into the system temp folder, a drive root or the team lead's checkout.
- The shell resets TEMP and TMP on every command, so set both to that folder inline on every command that runs node, npm or tests (Bash: `TEMP=<folder> TMP=<folder> <command>`; PowerShell: `$env:TEMP='<folder>'; $env:TMP='<folder>'; <command>`).
- Remove your own scratch folders when the work ends, unless the ticket says to keep them for the team lead.
