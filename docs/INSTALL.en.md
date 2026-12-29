# Installing and developing My-bot

[README](../README.en.md) · [한국어](INSTALL.md) · [Technical notes (Korean)](TECHNICAL.md)

Usually the [one-line install in the README](../README.en.md#install) is all you need. This document covers doing its steps by hand, and the development commands.

## Getting started

These steps are for macOS. For Windows, see [Installation](#windows).

**Requires:**

- Git and the Xcode Command Line Tools (`xcode-select --install`)
- Node.js 24.11 or later
- Docker Desktop (running)
- Python 3.10 or later from [python.org](https://www.python.org/downloads/): used by the Hangul, PowerPoint and Excel document features. Install its packages from Settings › System › System status (Readiness) in the app. They cannot be installed into the macOS system Python (3.9) or a Homebrew Python.

```sh
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build      # bot runtime image
npm run computer:build    # bot browser image (only if bots use a browser)
npm run desktop
```

When the app opens, sign in with a Claude or ChatGPT account. The official Claude Code and Codex CLIs used for sign-in ship with the app, so there is nothing else to install.

## Installation

| | macOS | Windows |
|---|---|---|
| Build output | `dist/native/My-bot-darwin-<arch>/My-bot.app` | `dist\native\My-bot-win32-x64\` folder app |
| Runs with | The repository folder and Node.js | The folder alone (Node.js, Python and bot images included) |

The repository holds the code for both systems. `npm ci` and the build produce files only for the system they run on.

### macOS

Same as [Getting started](#getting-started). `npm run desktop` builds the code, creates the app bundle and starts it.

### Windows

Run these in **PowerShell**, not cmd. The build first stops any My-bot running from the app folder (`dist\native\My-bot-win32-x64`), then replaces the folder. Start the new app only after the build ends with `My-bot for Windows (x64): …`.

**1. Build tools and Docker**

```powershell
# Allow scripts (a fresh Windows blocks npm.ps1)
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force

# Only if `winget --version` fails
Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
Repair-WinGetPackageManager -Latest -Force

$w = '--accept-package-agreements', '--accept-source-agreements'
winget install -e --id Git.Git @w
winget install -e --id OpenJS.NodeJS.LTS @w
winget install -e --id Python.Python.3.12 @w
wsl --install --no-distribution
winget install -e --id Docker.DockerDesktop @w
```

Restart Windows, then start Docker Desktop once and accept its terms.

**2. Build and run** (in a new PowerShell)

```powershell
git clone -b main https://github.com/sj00c/my-agent.git $HOME\my-agent
cd $HOME\my-agent

# Pin the build Python by path (Windows' `python` Store alias can shadow a fresh install)
$env:MYBOT_BUILD_PYTHON = py -3.12 -c "import sys; print(sys.executable)"
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $env:MYBOT_BUILD_PYTHON, 'User')

npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

On first start, the app starts Docker Desktop and loads the bot images.

**Deploying to another PC:** copy the `dist\native\My-bot-win32-x64` folder and run `My-bot.exe`.
- That PC needs no Git, Node.js or Python.
- If WSL or Docker Desktop is missing, install them from Settings › System › System status (Readiness) › 한 번에 준비 (Set up everything) in the app. With both missing it goes WSL install → restart → press it again for Docker Desktop → restart (two administrator prompts).
- A copied folder has no checkout, so it cannot update itself in the app. Replace the folder to update it.

### Troubleshooting

| Problem | Fix |
|---|---|
| `ERR_CONNECTION_REFUSED (-102)` on reopen | Choose **Restart app** when it is safe to interrupt running tasks. On older versions, choose **Quit My-bot** in the tray, then reopen the app. |
| Image builds fail on a network that blocks `deb.debian.org` | Set a mirror, e.g. `AGENT_DESK_APT_MIRROR=ftp.kr.debian.org` |
| Docker Desktop asks for a WSL update | Run `wsl --update`, then restart Docker Desktop |
| A copied folder (no `.git`) cannot update | Clone again |

## Updates

Only a `main` checkout follows `origin/main`, the release channel. A `dev` or other branch checkout is for development: it pulls nothing and only offers to rebuild its own source. Pushing to dev shows no update; a release is what is merged to main.

When a new commit is signed with the release key and has passed CI, an update icon appears in the header. Press the **업데이트** (Update) button once to pull, build and restart (it waits while bots are busy). When a new commit exists but this PC cannot take it, the same spot shows **업데이트 보류** (update on hold); hover it for the reason.

Windows packages track releases using the base commit in `source.json` and a separate checkout at `%LOCALAPPDATA%\My-bot\updates\main`, independent of the development branch.
Packages built on `dev` use the latest `main` release whose file tree appears in the build history. Unreleased development changes alone do not prompt an update. Linux (`check`) and Windows (`check-windows`) must both succeed in the same GitHub Actions check suite. Missing, cancelled or skipped jobs do not count.

**Repairing an early Windows installation**: Finish running tasks and rerun the [install command](../README.en.md#updates) in normal PowerShell as the original user. The installer refuses to discard tracked changes or local commits. Check `git status` and preserve your work. Do not delete the data folder or Cabinet.

- Only verified processes in the same Windows account and session are stopped. The installer briefly waits for port 4318 to clear after shutdown. If it remains busy, check the current `OwningProcess` from `Get-NetTCPConnection -LocalPort 4318 -State Listen` in Task Manager. Stop a relative `node dist/server.js` in its own terminal.
- The installer checks source and installed bundle fingerprints and required files. A match skips package installation and rebuilding without closing a running app. A previous download without a completed build still needs installation.
- Only the Windows Electron ZIP is needed. Cached copies are checked against the pinned hash. If a download stalls for 90 seconds or exceeds 30 minutes, check GitHub Releases access and proxy settings before retrying.
- Set `$env:MYBOT_VERBOSE = '1'` for detailed installer output or `$env:MYBOT_REPAIR = '1'` to force a rebuild of the same version before running the install command. Close that PowerShell window to clear the settings.
- A staged package is checked before replacement. Close Explorer and terminal windows using the folder if a lock persists. If both the app and its `.install-backup` remain, inspect the backup and move it aside before retrying.
- When no reboot is needed, the installer verifies the running app version and listener PID after the desktop authenticates the server and checks its data directory. If startup verification times out during data migration, let the move finish.

**In-app updates**
- Most updates replace only the app files (the built bundles, server assets and image build contexts in `resources\app`) and restart. Electron, the packages and Python stay.
- An update that changes Electron, the packages (`package-lock.json`), the bundled Python, the packaging script, or the icon replaces the app folder as a whole. If that swap fails, the previous app starts again and shows the reason (log: `%APPDATA%\My-bot\data\desktop\update.log`).
- A PowerShell helper does the whole-folder swap after the app exits. It runs as a command, not a script file, so a Group Policy execution policy does not block it. If it cannot start, the app and its server stay as they are, and the reason is shown in a dialog and written to `update.log`.
- Windows apps installed before the release that fixed the update helper (December 2026) cannot start the helper, so every update stops with "업데이트 도우미(PowerShell) 실행 실패 … (종료 코드 0)" (the helper did not run, exit code 0). Quit My-bot from the tray and run the install line once more; from then on updates work in the app.
- After an update that changes a bot image (its Dockerfile), run `npm run desktop:package:win:full` once yourself.

## Where data lives

| | macOS | Windows |
|---|---|---|
| Cabinet (received files, results and a record per request) | `~/Documents/My-bot` | `Documents\My-bot` |
| App data (conversations, bot workspaces, settings) | `~/Library/Application Support/My-bot/data` | `%APPDATA%\My-bot\data` |
| Secrets | Keychain | Windows Credential Manager |

- Browser profiles and downloads live in per-bot Docker volumes. Minimizing to the tray keeps the server alive. Quitting saves tabs and stops browser containers. Idle checks run every two minutes and retain only the active tab after ten minutes of inactivity.
- **Settings → System status → Check storage** lists disk use for volumes from this installation with no current bot or container reference. A restored database may leave valuable files or sign-ins behind. Only confirm deletion of selected data you no longer need. A zero reference count alone does not distinguish an idle bot from an unused profile.
- Docker labels `mybot.role` and `mybot.trigger` identify the role and trigger. Match `mybot.lane` to the bot list in the scan results. If a failed Docker lookup interrupts bot deletion, restore Docker Desktop and retry.
- The cabinet gets one `YYYY-MM/MM-DD title/` folder per request. It is kept when a bot is deleted.
- **Output folder** opens `output/` for daily chat results. Find request-specific files by title or bot in **Cabinet**. Opening Finder or Explorer does not fetch new mail.
- In **Inbox**, disabling a source stops future delivery without deleting history. **Done** clears just that message from the active list. It does not send replies or close external tasks.
- **Save attachments automatically** is off by default. When enabled, the inbox bot saves attachments when reading individual incoming Dooray, Gmail or other email messages. It does not mirror mailboxes or messenger channels. The bot can still explicitly save files for a task when off.
- An old in-repo `.agent-desk` folder is moved into app data on first start.
- To move or recover data by hand, see "동작 및 저장" (Behavior and storage) in [TECHNICAL.md](TECHNICAL.md).

## Architecture

```text
desktop/   Electron app: windows, desktop panel, notifications, shortcuts, updates, local server lifecycle
web/       React UI: chat, plugin and settings panels, approval cards
server/    Local server (127.0.0.1:4318): SQLite, run queue, approval and tool broker,
           MCP connections, Dooray, Gmail, routines, cabinet
runner/    Bot runtime image: Claude Agent SDK and Codex SDK stream adapters, per-turn MCP bridge
computer/  Bot browser image (Chromium) and authenticated CDP relay
shared/    Types and contracts shared by server, runner and UI
```

The app starts a local server and the UI connects to it. Each bot turn runs through the SDK in a `runner` container. Tool calls go through the server's broker, which applies approval rules before running them. Design details and verification scope are in [TECHNICAL.md](TECHNICAL.md).

## Development

```sh
npm run dev         # development server (http://127.0.0.1:4318)
npm run build       # typecheck + frontend, server and desktop builds
npm test            # full test suite
npm run typecheck   # typecheck only
```

- After changing the SDK runner or its dependencies, rebuild the image with `npm run runner:build`.
- After changing app code, quit the running app and start it again.
- Pushes to `dev` and `main` run CI (typecheck, tests, build). Releases ship by merging `dev` into `main`.
