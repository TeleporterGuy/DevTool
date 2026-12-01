# DevTool handbook: page map

Work file. It is not a page and it is not in `site.json`. Status values: planned, drafted, claim-checked, second review, owner-approved.

Source of the content: the earlier hand-styled pages, rebuilt on the skill's components. Every claim was rechecked against the code at `0857055` (branch `docs/usage-handbook`). Readers: users of DevTool who know Claude Code in a terminal. Layers: overview, concepts, using (with sub-pages), recipes, troubleshooting, glossary, reference. There are no architecture or part pages: this build covers usage only.

## Pages

| Page | Audience | Sections | Cards and figures | Status |
|---|---|---|---|---|
| `index.html` | everyone | What it does, translation table, where to start, pages | Workflow figure (5 linked boxes) | claim-checked |
| `background.html` | everyone | The four levels, streams (three kinds), task worktrees, surprises | Figure of the four levels, figure of the branch model, card: double dash | claim-checked |
| `using.html` | users | First ten minutes, desk, compose box, Inbox, scope menu, command bar, project page, run dock and status bar, inside a task, sub-page table | Figure of the desk layout | claim-checked |
| `using-tasks.html` | users | Ways to start, full form, permission modes, same-folder warning, unsent drafts, empty tasks | none | claim-checked |
| `using-landing.html` | users | What landing does, ways to finish, banner, closing a stream | Stepper of the landing pipeline, cards: commit message, skip hooks | claim-checked |
| `using-autopilot.html` | users | Turning it on, plain Autopilot, Codex review, loop, hand-backs | Steppers: plain run, one loop. Card: Autopilot in main | claim-checked |
| `using-automation.html` | users | Queue choice, prompt queue, schedules, run commands | Card: queue and schedules in main | claim-checked |
| `using-agents.html` | users | Faces, status, context, devtool MCP server, secrets, agent links, missing program | Card: secret to a file | claim-checked |
| `using-tabs.html` | users | Bench, tab basics, split panes, terminal, files and diff, browser, notebooks, notes | none | claim-checked |
| `using-remote.html` | users | Adding a project, kinds of project, Project Settings, phone pairing | none | claim-checked |
| `using-settings.html` | users | Settings tour (AI Tools, Inbox, Terminal, Editor, remote pages), shortcuts | none | claim-checked |
| `using-files.html` | users | Config folder, backups, archive, secret files, worktree folders, hook file | Real listing of a config folder, cards: separate config folders, archive file | claim-checked |
| `recipes.html` | users | Four recipes as numbered steps | none | claim-checked |
| `troubleshooting.html` | users | Tasks and tabs, landing, other questions | none | claim-checked |
| `glossary.html` | everyone | 56 terms, A to Z | none | claim-checked |
| `reference.html` | everyone | Decision index (8 cards), follow-ups, build history | none | claim-checked |

## Open questions for the owner

- Second independent review (verification.md, section 3) has not run. Nobody has read the pages against the code except the author of the pages.
- Screenshots: none. The skill ships no capture script, and the brief says not to invent screenshots.
- Where users reach the handbook from the product (help menu, README): not decided.

## Follow-ups not yet decided

All follow-ups are on the Reference page. The product defects found while checking claims:

- README names "Settings › Servers" and "+ › Add server…"; the screens have Settings › Hosts and the button Add server.
- The hints of the compose box and of Settings print the Mac symbol for Cmd+Enter on every system.
- The README says start_task runs on Autopilot "when that mode is auto"; the tool description says auto or bypass.
- Two snooze lists differ (row and header menu against the task menu).

## Notes for the next session

- The pages were generated once from fragments by a scratch script outside the repository. Edit the pages in place from now on.
- After a change to `site.json` or `glossary.html`: `build_glossary.py handbook`, then `build_nav.py handbook`.
- Settings labels and menu names come from `src/renderer/components/Settings.tsx` and `src/renderer/components/desk/`.
