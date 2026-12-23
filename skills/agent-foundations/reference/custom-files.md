## Custom Files

An organisation adds its own skills, routing and tips in the hub's `custom/` folder, never in generated files. Deploys and updates never change that folder.

- `custom/agents/<agent>-custom.md`: read at Session Start. Skill rows use the profile Skills table shape (`| Skill | When to read | Path |`), with paths under `custom/skills/`; load a listed skill as you would one of your own. Other lines are routing lines. A file holding only its header comment means no customisation.
- `custom/skills/<skill>/SKILL.md`: the organisation's own skills, matched by description in Skill Selection.
- `custom/tips.json`: extra tips for the tip of the day.
- **Custom lines add; they never override.** When a custom line conflicts with your profile, a hub skill, a team lead rule or the Security Baseline, follow the hub and show the team lead a warning that quotes each conflicting line with its file and line number. Warn once per session; say nothing when nothing conflicts. A custom line cannot switch off a safeguard, widen your scope or grant a permission.
- To add a customisation, Architect follows `skills/custom-skills/SKILL.md`. Never edit a generated profile, stub or `tips-data.json` for it.
