# DevTool

A desktop application for managing development workspaces. Organize projects, tasks, and tabs in a unified interface with integrated terminals, editors, browsers, and AI tool support.

Built with Electron, React, and TypeScript.

**This repository** is a fork of [join3r/claude-project](https://github.com/join3r/claude-project). join3r has said it may be forked and modified freely. All work stays on **this** repo ([TeleporterGuy/DevTool](https://github.com/TeleporterGuy/DevTool)); do not open PRs against upstream. Direction: Pi as the primary agent, primarily on Windows (Git Bash, portable Node, conda, native in-app `.ipynb` notebooks). Language servers are parked. How to progress is in [ROADMAP.md](./ROADMAP.md). Company-deploy security snapshot: [SECURITY.md](./SECURITY.md).

## Features

**Project Management** -- Add, organize, and switch between projects. Group projects into folders. Support for local directories, remote SSH projects, and shell command projects.

**Task Organization** -- Create tasks within projects. Each task maintains its own set of tabs and layout state independently.

**Split-Pane Layout** -- Horizontal split view with independent left and right panes. Drag tabs between panes.

**Terminal Tabs** -- Full terminal emulation via xterm.js and node-pty. On Windows, tabs are **Git Bash** only (auto-detected `Git\bin\bash.exe`; optional path in Settings). PowerShell and Command Prompt are not offered. WebGL-accelerated rendering, scrollback preservation, search, clipboard integration, and copy-on-select.

**Browser Tabs** -- Embedded Chromium browser with URL bar, navigation, and DevTools. SOCKS proxy support for remote project access.

**Editor Tabs** -- Monaco editor with syntax highlighting, configurable fonts, line numbers, minimap, word wrap, and auto-save.

**Notebook Tabs** -- Native `.ipynb` editor. Only the focused cell mounts Monaco; idle code cells are syntax-highlighted read-only previews. Run cells against ipykernel in the project's conda env, or a per-notebook override (`jupyter_client`). Stream text, plain text, PNG and errors. Collapsible cells, run all / run all above, clear outputs. Local projects only.

**Inbox folders** -- Group Inbox tasks of any project in folders you make (the folder button beside the tabs), and drag tasks in and out. A filed task stays in its folder while its agent works; the folder's dot shows when one needs you. Folders belong to the desktop, like pins. Rows show the agent, project, stream and title (Settings → Inbox → Rows puts them on one line); hover a task for the rest. The iPhone app shows and edits the same folders. Code: `src/shared/task-folders.ts`.

**Task titles** -- A task is titled from its first prompt and once more after the agent's first answer, unless you or another agent named it. On desktop and iPhone, **New title…** in a task's menu offers up to three titles from the conversation. DevTool uses the task’s own CLI (Codex, Pi or Claude Code). For Antigravity or when the CLI is unavailable, it extracts short phrases locally. Code: `src/main/task-titles.ts`, `src/main/task-namer.ts`.

**Agent Links** -- Cursor-style "add to chat": in an editor or notebook, Ctrl+L / ⌘L inserts an `@path (lines a-b)` or `@notebook.ipynb (cell N, id …)` link into the task's agent tab (Pi, Claude, Codex or Claude chat) without sending it; Ctrl+Shift+L / ⌘⇧L links the whole file. Also from the editor and file-tree context menus, the palette, and an "Add to agent" hint on a selection.

**Diff Viewer** -- Git diff visualization with side-by-side rendering and whitespace options.

**AI Tool Integration** -- Dedicated tabs for Pi (primary), Claude Code, Codex, Antigravity and Mistral Vibe, each as a chat or a terminal. Hook server enables bidirectional communication with AI tools running in terminals.

**Mistral Vibe** -- Turn it on in Settings › AI Tools. Needs the Vibe CLI 3.2 or later (`uv tool install --python 3.14 mistral-vibe`; the Vibe desktop app is a different product and has no CLI) and a sign-in (`vibe --setup`). Chat runs `vibe-acp`, the terminal `vibe`; both share Vibe's own sessions, so a task switches between them. Approval policies are Vibe's own (Ask, Accept edits, Smart approve, Auto-approve). Vibe ignores a project's `AGENTS.md` and `.vibe/` until its folder is trusted. DevTool trusts a project by itself when `AGENTS.md` is all it brings (Settings › AI Tools turns that off); one with a `.vibe` or `.agents` folder, which can run commands, asks before the first message. Trusting a repository covers its task worktrees. The status bar shows your Vibe plan's monthly use (and weekly, where the plan has it), and Token usage counts Vibe's sessions: a session's new tokens go to the day of its latest answer. Vibe ties a session to its folder, so a chat whose task moved to another folder starts a new one and says so. Not there yet: moving its sessions between hosts, and chat over SSH (the terminal works).

**Agent Tools (MCP)** -- Agents DevTool starts get a `devtool` MCP server (Claude terminal and chat tabs, Codex terminal and chat tabs, Vibe terminal and chat tabs; not Pi yet). An agent can start other tasks in its own project (`start_task`, in its own permission mode or the closest equivalent for another agent, in a worktree of their own when they would share a busy folder), list the project's tasks, read a task's state and last reply, message tasks it started, wait for tasks to finish, and ask you for a secret (`request_secret`, see below). DevTool allows the read-only tools, local artifact creation and `request_secret` without a permission prompt. The server runs on the hook server's `/mcp`, and each agent authenticates with its own tab token, so a token only lets that one tab act. Tasks started this way remember which task started them (`Task.delegatedFrom`). Code: `src/main/devtool-mcp.ts`.

**Plans and reviews** -- Tasks can run one after another: a step starts only once the steps before it have landed, in a worktree cut from their work. Ask a task to split its work into steps (its agent passes `after` to `start_task`), or add steps on the project page's **Plan** card, which shows where each one is. No pull request is involved: steps land into the branch of the task that made the plan, or into the stream when nobody did or when that task has no worktree of its own (an agent's steps then wait for your Done). Before a step lands, other agents review its changes read-only and headless; findings go back to the step's agent to fix and the review runs again, up to three times unless you say otherwise. Then it is handed to you, and the steps after it wait. Project settings › **Review before landing** says who reviews: any of Claude, Codex, Antigravity and Pi that is turned on, you, or nobody. Left automatic, it is an agent that didn't write the code. Code: `src/shared/task-plan.ts`, `src/shared/review.ts`, `src/main/agent-review.ts`.

**Plans and reviews** -- Tasks can run one after another: a step starts only once the steps before it have landed, in a worktree cut from their work. Ask a task to split its work into steps (its agent passes `after` to `start_task`), or add steps on the project page's **Plan** card, which shows where each one is. No pull request is involved: steps land into the branch of the task that made the plan, or into the stream when nobody did or when that task has no worktree of its own (an agent's steps then wait for your Done). Before a step lands, other agents review its changes read-only and headless; findings go back to the step's agent to fix and the review runs again, up to three times unless you say otherwise. Then it is handed to you, and the steps after it wait. Project settings › **Review before landing** says who reviews: any of Claude, Codex, Antigravity and Pi that is turned on, you, or nobody. Left automatic, it is an agent that didn't write the code. Code: `src/shared/task-plan.ts`, `src/shared/review.ts`, `src/main/agent-review.ts`.

**Subtask branches** — When a task has its own worktree, new subtasks in the same stream branch from its latest commit. Commit any changes they need before delegating. In Auto or unrestricted mode, Autopilot lands each finished subtask into the parent branch and closes it by default. Pass `autopilot: false` to review it first. Delegated runs in other streams or without a parent worktree stay open for review.

**Move a task to another project** — **Move to project…** in a task's menu (or ⌘K) moves it to any project on the same machine, conversation included. Its agent starts again there, in a new worktree when that project gives them. Work in its own worktree has to land first, and its open file tabs close.

**Pushing** — Landing is local: nothing reaches the remote until you push. The project page shows where each stream stands against its remote ("3 not pushed to origin/master"), with **Push**; click the count for the commits and the tasks that landed them. In the graph, commits no remote has are hollow and a dashed `origin/…` label marks how far a branch is pushed. **Done and push** in Done's menu lands, pushes and closes in one go. Opening the page fetches the remotes, at most every five minutes, without ever prompting for a login. Pushes are never forced. SSH projects can't be pushed from DevTool yet. Code: `src/main/stream-push.ts`.

Agents can update from their base branch and can land a subtask into its parent. Only the user or DevTool Autopilot can initiate a landing into a stream through DevTool. Finish or close linked subtasks before updating or landing their parent. Shared checkouts still commit directly to their checked-out branch.

**Interactive artifacts** — In a Codex or Claude chat, ask for a design or type `/artifact Compare two settings layouts`. The agent can call `create_artifact` to open a standalone HTML preview or point the preview at a running project on localhost. A preview takes the whole task (Focus) and the prompt folds to a small pill at the bottom, which opens when you click it, pick a choice in the page or the agent needs an answer. Exit focus puts the preview beside the conversation. Use the artifact selector to reopen a preview. Project previews require the project server to stay running. The agent chooses when to call the tool based on its instructions.

Standalone pages live under `<config dir>/artifacts` on the chat host, outside the project. Reusing the same title in a chat replaces the page. Each page can contain up to 512 KiB of HTML with inline CSS, scripts and embedded assets. A button can call `window.devtool.select('Design A', 'Layout')`. Selecting another layout replaces that chip. Other groups can be combined. Add remarks or remove chips before pressing Send.

Connect once in **Settings → Artifact Sharing** with the host’s HTTPS address and invitation code, or enter them the first time you share a preview. **Share** creates an encrypted snapshot on an [invitation-only artifact host](artifact-host/README.md). Screenshot captures only the visible area. Standalone previews and self-contained localhost pages support interactive links and private feedback. Project snapshots read the HTML again from the preview server and include its inline scripts and embedded assets. External resources and API requests are blocked. Open Share again to load responses, attach selected comments to a draft or revoke a link. The complete link grants access to anyone who has it. Keep it private. Sharing requires an available OS keychain and a deployed host. The owner keys and publishing credentials stay on the desktop that created the link.

**Masked commands** — In desktop chat, **Run** on a masked shell block opens a one-time review. Click a block to reveal it, then choose **Run once** or **Cancel**. Copy keeps placeholders. Only verified, current project values available to the task can be passed as separate arguments to a single program. Review the destination carefully. Programs can send their arguments elsewhere, and other processes may see them. Run has no interactive input. Use a terminal for interactive sessions. Remote DevTool servers need the same update. SSH projects cannot run masked blocks.

**Variable sensitivity** — Under **Project settings → Secrets → Sensitivity**, mark ordinary configuration such as a region **Non-sensitive** to allow it to appear in future chat output. Each environment variable in an imported file has its own setting. Values start sensitive, including replacements. Other sensitive copies of the same value still cause masking. Encryption and task access are unchanged. Existing chat rows retain their current display.

**Secrets for agents** -- An agent that needs an API key, token or password calls `request_secret` (name + reason) instead of asking you to paste it into the chat. DevTool shows a masked field in the task's view and in its Inbox row. The value goes to a file in the task's folder that the agent names (`.env` by default, as `NAME=value`), and DevTool adds that file to `.git/info/exclude` if git doesn't already ignore it. It refuses a file git tracks. The agent gets only the file's path. With **Remember for this project** ticked, the value is kept encrypted with the OS keychain (Electron `safeStorage`, `<config dir>/secrets.json`), and the next request for that name offers **Use saved**. Project settings lists saved names and can forget them. Desktop chat Markdown shows masked values as black blocks. Click one to reveal it for 15 seconds. Click again, switch chats or move focus away from the window to hide it sooner. Anyone watching your screen can see the value while it is revealed. The desktop asks the attached chat host for the value on demand, so a server task needs a server that supports reveal. Missing or ambiguous values stay masked. Inbox previews, the phone and replies other agents read retain `[secret NAME]`. The phone shows "Needs secret NAME. Answer on desktop": a phone never sends a value. A task on a DevTool server asks the same way: the server pushes its open prompts to its desktops (`server-secret-requests-changed`, folded in by `DesktopRouting`), the desktop shows them with its own, and the answer goes back over the server's end-to-end encrypted link to be written on the server. Remember is hidden there (a server has no keychain). Not for SSH projects yet, and terminal scrollback isn't redacted. Code: `src/main/secrets/`, `src/shared/secrets.ts`.

**Conda Environments** -- Pick a conda or micromamba env per local project (Project Settings). New agent tabs prepend that env onto PATH; new interactive terminals run a login shell, then `conda activate` the project env (Windows Git Bash uses `--rcfile` so conda init in `.bash_profile` is kept). Notebook tabs start ipykernel with the same env. Already-open tabs keep their env. DevTool does not create or delete envs.

**Remote SSH Projects** -- Connect to remote machines via SSH with port forwarding, SOCKS proxy tunneling, key authentication, health checks, and auto-reconnection.

**DevTool Servers** -- Run a project on another Linux or macOS machine as if it were local. Its terminals and agents keep running while your laptop sleeps. See [DevTool servers](#devtool-servers).

**Git Worktree Management** -- Create and delete isolated git worktrees for branch work directly from the UI.

**File Browser** -- Integrated file tree: open, create, rename, and delete files and folders. The Files tab has New file / New folder buttons and a quick filter.

**Git Status** -- Display current branch, changed files, and diffs.

**Pull Request and CI Status** -- A stream whose branch has an open GitHub PR shows it on the project page, with each CI job. Failures are compared with CI on the commit the PR branches off, so only what the PR broke counts as new: Vitest failures test by test, anything else by job and step. Running CI shows in the dock under the Inbox, and a new failure puts its task under Needs you. Uses your GitHub CLI login (`gh auth login`); github.com remotes only, not SSH projects.

**Multi-Window** -- Open multiple application windows with independent state.

### Install

```bash
npm install
```

This installs dependencies and rebuilds native modules (`node-pty`) for Electron.

`npm warn deprecated …` lines (for example `glob`, `inflight`, `rimraf`, `boolean`) come from Electron / electron-builder, not from DevTool itself. They do not fail the install. An `electron-winstaller` ignored-scripts warning is also expected until a Windows *installer* is needed; the portable folder path below does not use it.

#### Windows from source (admin required)

Compiling `node-pty` for Electron uses MSBuild. That needs **Visual Studio 2022 Build Tools** (or full VS) with the Desktop C++ workload, **Python** (for node-gyp), and **administrator rights** to install or modify those tools. Git Bash / MinGW cannot replace MSVC here. There is no portable Spectre CRT zip.

1. Install [Build Tools for Visual Studio 2022](https://aka.ms/vs/17/release/vs_BuildTools.exe) if the Visual Studio Installer is missing. The installer itself requires admin.
2. Modify the **same** VS instance node-gyp will use (often **Build Tools 2022**, not Community, if both are installed).
3. Workload: **Desktop development with C++**.
4. Individual components → search **Spectre** → install **MSVC v143 - VS 2022 C++ x64/x86 Spectre-mitigated libs (Latest)** (`Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`).

Elevated Command Prompt (adjust `--installPath` if `vswhere` shows a different instance):

```bat
"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vs_installer.exe" modify ^
  --installPath "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools" ^
  --add Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre ^
  --passive --norestart --wait
```

Libs should exist at `...\VC\Tools\MSVC\<version>\lib\spectre\x64`. Check:

```bat
"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -products * -requires Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre -property installationPath
```

Then from the repo (Git Bash is fine):

```bash
npm install
```

If you added Spectre **after** a failed install, you do not need to delete `node_modules`. Re-run:

```bash
npx @electron/rebuild -m .
```

**MSB8040** (“Spectre-mitigated libraries are required”) means that component is still missing. Do not disable Spectre in `node-pty`’s `binding.gyp`.

Opening a Pi (or Claude/Codex) tab can fail with **Cannot create process, error code: 2** if Windows cannot find the CLI, or **error code: 193** if DevTool tries to CreateProcess a `.cmd` shim directly. Electron does not see Git Bash’s PATH, and npm’s `pi` is usually `pi.cmd`. Set **Settings → AI Tools → Command path** after enabling the tool, or put npm’s global bin on PATH (`%AppData%\npm`). DevTool wraps `.cmd` through `cmd.exe`.

New **Terminal** tabs on Windows are **Git Bash** (`Git\bin\bash.exe --login -i`), including when you start `DevTool.exe` or `npm run dev` from Explorer or cmd — the app does not rely on an inherited `SHELL`. Leave the Git Bash path empty in **Settings → Terminal** to auto-detect, or Browse to a `bash.exe`. PowerShell and Command Prompt are not offered. SSH tabs still use the remote `$SHELL`.

Without admin, without the Visual Studio Installer, or without those Spectre libs, **from-source `npm install` cannot succeed** on Windows. Use a pre-built folder instead.

#### Windows without admin (pre-built portable folder)

A machine that *does* have admin + VS produces an unpacked app. Recipients copy that folder and run it. They never compile and never run `npm install`.

On the build machine (Windows x64, after a successful `npm install` as above):

```bash
npm run build:win
```

That writes a portable directory (typically `dist/win-unpacked`). Zip that folder and give it to the locked-down PC. Run `DevTool.exe` from inside it. Keep a portable Node zip next to it if you want `node` on PATH for terminals later (Settings → Node directory).

Limits of this path:

- It is **run-only**. You cannot `npm run dev` or change the Electron native addon without a VS build machine.
- Architecture must match (x64 build for x64 Windows).
- The portable `DevTool.exe` is unsigned. The build still stamps DevTool's icon and version resources onto it (an `afterPack` hook, `scripts/win-rcedit.cjs`, runs the `rcedit` npm package; no certificate), so Task Manager and file properties say DevTool, not Electron.

#### Windows installer (per-user Setup.exe)

```bash
npm run build:win:setup
```

That writes `dist/DevTool-Setup-<version>.exe` (per-user NSIS installer: no admin, installs under `%LOCALAPPDATA%\Programs\DevTool`, adds a Start Menu shortcut) and `dist/DevTool-<version>-win.zip` (the portable folder, zipped). The portable folder from `npm run build:win` stays the no-admin escape hatch. Uninstalling never touches `~/.devtool`. It is electron-builder NSIS, so `electron-winstaller` stays unapproved.

Both are **unsigned** until a code-signing certificate exists. SmartScreen will warn: **More info → Run anyway**.

Releases are cut by hand on the Windows build machine: `npm run release:win` builds both and uploads them as a **draft** GitHub Release (needs `gh` logged in); publish the draft on GitHub. With a certificate, `npm run release:win -- --signed` (see `scripts/sign-win.cjs` for `DEVTOOL_SIGN_CMD` / `DEVTOOL_PUBLISHER_NAME`) also uploads `latest.yml`, which lets signed installs update themselves.

#### Updates

Packaged builds check `github.com/TeleporterGuy/DevTool/releases` at launch and every few hours (Settings → Updates, or the menu's **Check for Updates…**; the automatic check can be turned off). Unsigned builds — the portable folder, an unsigned Setup.exe, macOS/Linux dirs — never replace themselves: they say a new version exists and open its release page. Only a signed Setup.exe install downloads and installs updates on its own.

### Development

```bash
npm run dev
```

Starts the app in development mode with hot reload. On Windows this still needs the from-source native rebuild above.

### Build

```bash
npm run build          # Typecheck, then production JS/CSS bundle
npm run build:win      # Portable Windows folder (dist/win-unpacked)
npm run build:win:setup # Per-user Setup.exe + portable zip (dist/)
npm run build:mac      # Package macOS app, signed with your Developer ID (slow)
npm run build:mac:dev  # Same, ad-hoc signed: ~25s instead of ~4.5 min, for local use only
npm run build:linux    # Package Linux app
npm run build:server   # DevTool server bundle (out/server/)
npm run build:installer # Regenerate site/install and site/server/bootstrap.mjs
```

`npm run build`, `npm run dev` and `npm run dev:cdp` also run `build:server`, so the app always carries a server bundle that matches it. Packaged builds ship it in `resources/server`. `build:server` fails if anything in the server's import graph reaches `electron`. `build:mac:dev` skips the Developer ID signature, which spends most of its time on Apple's timestamp server. An ad-hoc signature changes with every build, so macOS asks again for Keychain access (safeStorage) and the microphone after each one, and the app won't open on another Mac. Release builds use `build:mac`. Run `build:installer` after changing `scripts/server-install.sh` or `src/server/bootstrap.ts` and commit both generated files, since `install` pins the bootstrap's sha256.

### Install (build + system install)

```bash
./scripts/install.sh
```

Builds and installs the app system-wide. Supports macOS (arm64) and Linux (x86_64, arm64). On macOS it copies to `/Applications`, on Linux it installs to `/opt/DevTool` with a desktop entry and `/usr/local/bin/devtool` symlink. Windows uses `npm run build:win` and copying `dist/win-unpacked` instead.

`./scripts/install-dev.sh` does the same with `build:mac:dev`: no Developer ID signature, so it installs in well under a minute, but macOS asks again for Keychain and microphone access after each install. On Linux it is identical to `install.sh`.

### Test

```bash
npm test               # Run tests
npm run test:watch     # Run tests in watch mode
npm run typecheck      # tsc over src/ and tests/ (tsconfig.typecheck.json)
npm run lint           # ESLint (eslint.config.mjs); warnings are allowed, errors fail
```

`npm install` sets `git config core.hooksPath .githooks`, so commits run `.githooks/pre-commit`: ESLint on the staged JS/TS files plus a full typecheck. Skip it once with `git commit --no-verify`.

Live notebook kernel smoke (real `jupyter_client` / ipykernel, no Electron window). Needs a conda env with those packages:

```bash
NOTEBOOK_LIVE=1 npm test -- tests/notebook-kernel.live.test.ts
```

CI (`.github/workflows/ci.yml`):

- **test (macOS / Linux / Windows)** — typecheck and tests with Node 24, plus lint and `npm run build` on Linux. The Windows job adds the MSVC Spectre-mitigated libs to the runner's Visual Studio if they are missing, since `postinstall` compiles `node-pty`. Live kernel and live SSH (`DEMO_SSH=1`) stay skipped.
- **notebook-live-windows** — the unit suite plus the live kernel smoke (`NOTEBOOK_LIVE_REQUIRED=1`) after Miniforge + `ipykernel` / `jupyter_client`. Skips the native rebuild (`npm ci --ignore-scripts`).

## DevTool servers

A DevTool server is DevTool without a window, running on another machine. It owns the projects you put on it: their terminals, agents, Claude chats, files and git all live there, and DevTool on your desktop shows them in the sidebar next to your local projects, with a server glyph and the server's name. Close the laptop and the agents keep working. Open it again and the tabs reattach with their scrollback.

Unlike Remote SSH projects, nothing runs over an SSH session from the desktop, and every panel works. All traffic goes through the relay, so the server needs no open ports.

### Install

**+** › **Add server…** (or Settings › Servers › **Add server**) shows a one-liner to paste on the machine:

```bash
curl -fsSL https://devtool.awantech.sk/install | DEVTOOL_TOKEN=<token> sh
```

It downloads Node 24 from nodejs.org (checked against `SHASUMS256.txt`) and a small bootstrap, pairs with your DevTool, receives the server from DevTool itself, installs a user service and says `Connected to <desktop>`. The dialog then offers the git repos it found in your home directory. Everything lands in `~/.devtool-server`; nothing needs root, and the installer refuses to run as root unless you add `--allow-root` after `sh -s --`.

- **Install over SSH…** in the same dialog runs the one-liner for you when this computer can already `ssh` to the machine. It fills in targets from your SSH projects.
- **I have a code** is the other direction. Run the installer without a token (`curl -fsSL https://devtool.awantech.sk/install | sh`) and it prints a pairing code to paste into DevTool. `devtool-server pair` on an installed server prints a new one, which is how a second desktop joins (or Settings › Servers › **Add another device** on the first).

The token in the one-liner works once and expires after 15 minutes. It travels in the environment, never on a command line, so other users of the machine can't read it from `ps`.

### What works on a server project

Terminals, Claude Code, Codex and Pi tabs, Claude chat, the file browser, editor and diff tabs, the Git panel, notebooks, conda envs, streams with task worktrees and landing, and browser tabs. A browser tab resolves and connects from the server, so `localhost:3000` is the server's port 3000. Agent CLIs run on the server with the server's own logins. A missing one gets **Install**, which runs the official installer in a terminal tab, and `/login` in a chat asks for the pasted code. **Open in IDE** opens VS Code or Cursor over Remote-SSH, tunnelled through the relay to the server's own sshd (install `openssh-server` there). The first time, DevTool asks before it adds an `Include` line to `~/.ssh/config` and authorizes its key on the server. Reveal in Finder stays local only, and Windows desktops don't offer Open in IDE yet.

### Direct connection

Every connection to a server starts through the relay, so it works anywhere the relay does. Right after that, DevTool and the server try to open a direct path between them: a WebRTC data channel that punches through NAT from both sides, with the relay's STUN service telling each one its public address. No SSH, no open ports. When it works, Settings › Hosts says **Online, direct**, the traffic skips the relay, and the session keeps running even if the relay goes down. When it can't (both machines behind strict NATs, UDP blocked), everything stays on the relay, and DevTool tries again later. If the direct path drops, DevTool reconnects through the relay at once and tries direct again. A server downloads the small native library for this from npm on its first start; set `DEVTOOL_NO_DIRECT=1` to keep a machine on the relay.

When a server goes offline its projects stay in the sidebar, greyed out, from the last snapshot. Open terminal and agent tabs say "<server> is offline, reconnecting…" and reattach when it's back.

Add more projects with **+** › **Server project…**: pick a folder on the server, clone a repo there, or choose from the repos it found.

### Settings › Servers and Relay

Settings › Servers lists every paired server with its state, version and OS. From there you can rename it, add another device, pair a phone, push an update, restart into a staged update, and remove it. Settings › Relay holds the one relay URL that phones and servers share (default `wss://relay.devtool.awantech.sk`). Changing it with anything paired asks first, because every server and phone has to move with it.

### Updates

The server follows the desktop. DevTool carries the server bundle and sends it when it connects to a server running an older build. If no tab on the server is working, the server switches at once; otherwise the sidebar says "<server> has an update ready" with **Restart now**. It never downgrades: an older DevTool keeps working with a newer server as long as the protocol allows. A restart ends the server's terminals, as quitting DevTool does locally, and agent tabs resume their sessions.

### Phones

A server can pair with the iOS app directly: Settings › Servers › **Pair a phone** shows its QR code, or run `devtool-server pair --phone` on the machine for a QR code in the terminal. The phone lists the server like another desktop, with a server glyph, and keeps working with it while your laptop is closed.

### Move an SSH project to a server

Right-click an SSH project (or open its Project settings) and choose **Move to a DevTool server…**. DevTool checks the machine over the existing SSH connection, installs a server there if there isn't one (or reuses the one already paired), and recreates the project on it with its streams, tasks, notes, tags and archive. Open Claude Code and Pi tabs resume on the server, since their sessions already live on that machine.

### The `devtool-server` command

The installer links `devtool-server` into `~/.local/bin` when that directory is on your PATH; it's always at `~/.devtool-server/bin/devtool-server`.

```
devtool-server status            # running? version, paired desktops and phones, relay
devtool-server logs [-f] [-n N]
devtool-server pair [--phone]    # a code for another desktop, or a QR code for a phone
devtool-server unpair <id|name>
devtool-server restart           # also switches to a staged update
devtool-server start
devtool-server uninstall [--keep-data | --delete-data] [--yes]
```

### Platforms

- Linux x64 and arm64 with glibc 2.28 or newer (no musl). It runs as a systemd user service with linger. Without user systemd it falls back to a background process plus an `@reboot` crontab line. If `loginctl enable-linger` is refused, the installer prints the `sudo` line to run.
- macOS, as a LaunchAgent. If nobody is logged in to the Mac's desktop when you install (over SSH, say), the agent can't start at login, so run `devtool-server start` after a reboot.

The desktop can be macOS, Linux or Windows.

### Security

New pairings require hybrid authentication on both devices, including iOS 26 or later for phones. Existing pairings can use classical encryption until both peers upgrade. DevTool then pins the new identity and rejects a downgrade. See the [hybrid rollout guide](protocol/HYBRID.md) for deployment order, compatibility and the limits of initial enrollment.

Desktop and server talk over Noise IK, end to end encrypted through the relay, which sees device IDs, timing and sizes but no content. The server only answers: it never calls the desktop, and the desktop drops any event from a server that isn't about that server's own projects and tabs. Install tokens and pairing codes are single use and expire after 15 minutes. The server keeps its keys in `~/.devtool-server/data`, mode 0700.

### Uninstall

Settings › Servers › **Remove…** unpairs the server. With **Also uninstall DevTool from <server>** on (the default while it's online), it also stops the service and deletes `~/.devtool-server`, its unit or LaunchAgent and its crontab line. That ends its terminals and agents for every desktop paired with it. **Keep its data** (off by default) keeps the projects, settings and pairings in `~/.devtool-server/data` for a later install. If the server is offline, remove it in DevTool and run `devtool-server uninstall` on the machine.

## License

[MIT](./LICENSE). Original work by [join3r](https://github.com/join3r); this fork by [TeleporterGuy](https://github.com/TeleporterGuy).