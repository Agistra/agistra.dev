# Azure DevOps Tracker Plugin (Boards and Repos)

This file is the Azure DevOps Boards implementation of the tracker plugin contract in
`ticket-lifecycle-mode/reference/tracker.md` (Tracker Plugin Contract section). It is available on
the paid tiers only. A project uses it when its own `projects.<name>.tracker.plugin`
is `azure-devops`, or, with no setting of its own, when the hub's `tracker.plugin` is.
`npm run setup` sets the hub's when the team says it uses Azure DevOps, the hub has none yet
and no registered project relies on the hub's default (with one, it records `github`); it never
changes one that is there. A scan that adds a project saves its tracker from
the checkout's `origin` remote, and setup confirms one for each project with no
`tracker` key (`null` means the hub's). Work items live in Boards and pull requests in Azure Repos.

## Plugin Identity

- **Plugin name:** `azure-devops`
- **Frontmatter field:** `azure-devops:` (value: the work item link, for example
  `https://dev.azure.com/<org>/<project>/_workitems/edit/<id>`)
- **Task file name:** `task_ado-<id>_<slug>.md`. Azure DevOps assigns the id, so two
  developers' hubs never hand out the same number.
- **Tooling required:** the Azure CLI (`az`) with its `azure-devops` extension
- **Settings:** `azureDevOps.organization`, `azureDevOps.project`, and optionally
  `azureDevOps.workItemType` (the type of a child; default `Task`), under the project's
  own `tracker` or else the hub's

## Sign-in

Every developer runs `az login` with their own account. Agents run `az` the way they run
`gh` and never see, read, store or print a token. Work items are created under the
signed-in developer's identity and permissions. Never ask for, paste or echo a token or
password.

**Several organisations.** One `az login` is the default. A project that needs another account
has `azureDevOps.signIn` (a name of 1 to 32 letters, digits, `-` and `_`) in its own `tracker`,
or the hub's `tracker` has it for the projects without their own. The Azure CLI keeps that
sign-in in `<home>/.agistra/azure/<signIn>`, per user. Hub commands use it by themselves; a
bare `az` command typed by hand does not. Every developer signs in with
`npm run tracker -- login <project>` (`--tenant <id>` for multi-factor sign-in); without a name
it signs in for the hub's own setting. A message that says a project is not signed in gives that
command: pass it to the developer, never run a sign-in for them.

To use two organisations, give each project its own `projects.<name>.tracker` with its
organisation and project, then sign in once per project that has a `signIn`.

`git push` and `git fetch` to Azure Repos use Git's own sign-in, not this one.

A personal access token (`AZURE_DEVOPS_EXT_PAT`, or `az devops login`) stays the developer's own
business: the hub neither sets nor removes it. It can apply to all organisations in the terminal
it is set in and may win over a named sign-in; what the extension does then is not verified.

## Parents and children

The business creates the parent work item (an Epic, Feature, User Story or whatever the
process uses). Architect creates child work items under it, in the same Azure DevOps
project, tagged `agistra`.

**Architect may create the parent itself only with the team lead's explicit yes for that
exact item.** Propose the type, title, description and, when the team lead names them,
the area and iteration; create it only after the yes; then create the children under it.
There is no standing permission and no setting that allows it without asking: each
parent is a separate yes. The project's own permissions still decide whether the
signed-in developer may create it.

## 1 - detect-configured

The tracker is configured for a project when the setting it uses (its own, else the
hub's) has `plugin: azure-devops` and an `azureDevOps` organisation and project.
`npm run task -- list <project>` reports it as `tracker` in a hub where any project has
its own. `npm run doctor` checks the
tools, the sign-in and that a work item can be read.

## 2 - create-record

Never put free text (titles, descriptions) on a command line: the shell can change it.
Use the task CLI, which sends text in a temporary file.

```
npm run task -- create <project> ado <slug> --parent <parent id> --title "<title>" \
  --verifier <V> [--type <work item type>] [--description-file <path>]
```

It creates the child work item under the parent (tagged `agistra`; refused if the parent
is in another Azure DevOps project), then writes `task_ado-<id>_<slug>.md` with
`azure-devops: <link>` in the frontmatter.

Parent-level item, only after the team lead's yes for that item:

```
npm run task -- create-parent --title "<title>" [--type <type>] [--description-file <path>] --approved
```

## 3 - update-record

**State.** `npm run task -- transition <id> <state>` changes the work item by state
category, not by state name, so every process works (Agile, Scrum, Basic, CMMI or a
custom one). The item type's states and categories are read at run time:

| Lifecycle state | Category |
| --- | --- |
| `todo`, `ready-for-implementation` | Proposed |
| `in-progress`, `ready-for-review`, `ready-for-qa`, `changes-requested`, `qa-passed` | In Progress |
| `closed` (PR merged), released | Completed |
| `dropped` | Removed |

An item already in the right category keeps its Azure DevOps state. There are no
`state:*` tags: Azure DevOps shows the category, and **every transition posts a comment
that names the exact lifecycle state** (for example `ready-for-qa`). The local task file
holds the exact state too. The only tag is `agistra`. The fail counter lives in the
task file (`fail-count:`) and the QA report comment.

**Comments.** `npm run task -- qa-report <id> <verdict> ...` posts the QA report to the
child and reads it back. Builder posts the PR link on the child the same way:

```
npm run task -- comment <id> --file <path>
npm run task -- comment <id> "PR: <link>"
```

Post the PR link when the PR is opened, and again if it moves. Tester posts the QA
report on the child through `qa-report`.

**Link field.** `npm run task -- update-field <id> azure-devops <link>` sets the link; a
value that is not a work item link is refused.

**Import.** `npm run task -- import-issues <project> --parent <id> [--all | --issue <ids>]`
turns the `agistra`-tagged children of a parent that have no local task into
`task_ado-<id>` tasks.

## 4 - pull requests (Azure Repos)

Every path that reads or posts to a GitHub pull request does the same against Azure
Repos on this tracker: `memory verify`, `work list` and `work clean --merged`,
`task qa-report` (posts on the child and on the open PR of the current branch),
`task post-merge-check`, the session snapshot's open-PR list and the Stop hook's
read-only check. They find the repository from the working copy's `origin` remote
(`dev.azure.com`, `<org>.visualstudio.com`, https or ssh) and refuse one in another
organisation.

- **Numbers.** A pull request is named by its number alone: Azure DevOps ids are looked
  up by organisation and id. Write `pr:<n>` in memory. A `pr:<project>/<repo>#<n>` ref
  must name the repository the PR is in.
- **States.** Active is open, Completed is merged, Abandoned is closed without merging.
- **Open a PR.** Never put the title or description on an `az` command line. Use the task
  CLI, which sends them in a temporary file and links the PR to the task's work item:

  ```
  npm run task -- create-pr <id> --title "<title>" [--description-file <path>] \
    [--head <branch>] [--base <branch>] [--repo <project/repository>]
  ```

  The head defaults to the current branch, the base to the repository's default branch,
  the repository to the one `origin` names. It refuses a repository or work item in
  another team project than the hub's. Post the returned link on the child with
  `task comment`.
- **Comments.** A QA report on a PR is posted as a closed comment thread, so it never
  holds up a branch policy that wants every comment resolved.

## workspace.config.json declaration

```json
{
  "tracker": {
    "plugin": "azure-devops",
    "azureDevOps": {
      "organization": "https://dev.azure.com/<org>",
      "project": "<project>",
      "workItemType": "Task"
    }
  }
}
```
