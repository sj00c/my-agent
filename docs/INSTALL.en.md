# Installing and developing My-bot

[README](../README.en.md) · [한국어](INSTALL.md) · [Technical notes (Korean)](TECHNICAL.md)

Usually the [one-line install in the README](../README.en.md#install) is all you need. This document covers doing its steps by hand, and the development commands.

## Getting started

These steps are for macOS. For Windows, see [Installation](#windows).

**Requires:**

- Git and the Xcode Command Line Tools (`xcode-select --install`)
- Node.js 22.18 or later
- Docker Desktop (running)
- Python 3.10 or later from [python.org](https://www.python.org/downloads/): used by the Hangul, PowerPoint and Excel document features. Install its packages from Settings › 준비 상태 (Readiness) in the app. They cannot be installed into the macOS system Python (3.9) or a Homebrew Python.

The repository is private. Send your GitHub username to the maintainer, accept the invitation (https://github.com/sj00c/my-agent/invitations), then sign in once with the GitHub CLI. `gh auth login` also sets up git's login, and the app's update check uses it too.

```sh
brew install gh && gh auth login   # GitHub.com → HTTPS → sign in with a browser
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

**2. Get the repository** (private)

1. Create a GitHub account if you have none, and send your username to the maintainer for an invitation.
2. Choose **Accept invitation** in the invitation mail or at https://github.com/sj00c/my-agent/invitations.
3. The `git clone` below opens a GitHub sign-in window once. The login is saved in Windows Credential Manager, and the app's update check uses it too (no GitHub CLI needed).

Replace `<username>` in the URL with your GitHub username. Updates then use this account even if the PC keeps several GitHub logins.

**3. Build and run** (in a new PowerShell)

```powershell
git clone -b main https://<username>@github.com/sj00c/my-agent.git $HOME\my-agent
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
- If WSL or Docker Desktop is missing, install them from Settings › 준비 상태 (Readiness) › 한 번에 준비 (Set up everything) in the app. It takes one administrator prompt and one restart.
- A copied folder has no checkout, so it cannot update itself in the app. Replace the folder to update it.

### Troubleshooting

| Problem | Fix |
|---|---|
| Image builds fail on a network that blocks `deb.debian.org` | Set a mirror, e.g. `AGENT_DESK_APT_MIRROR=ftp.kr.debian.org` |
| Docker Desktop asks for a WSL update | Run `wsl --update`, then restart Docker Desktop |
| A copied folder (no `.git`) cannot update | Clone again |
| `git clone` says `Repository not found` | Check that you accepted the invitation and signed in with the invited account |
| **Update blocked**: cannot access the private repository | As above. If another account is signed in, remove `git:https://github.com` in Windows Credential Manager and run `git fetch` in the repository folder to sign in again |

## Updates

Only a `main` checkout follows `origin/main`, the release channel. A `dev` or other branch checkout is for development: it pulls nothing and only offers to rebuild its own source. Pushing to dev shows no update; a release is what is merged to main.

When a new commit has passed CI, an update icon appears in the header. Click it to pull and build, then choose **Restart to update** to apply it. When a new commit exists but this PC cannot take it, the same spot shows **Update blocked**; hover it for the reason.

On Windows, only an app packaged on the same PC can update in the app, because it remembers where its checkout is (`source.json`).
- The update replaces the app folder as a whole. If the swap fails, the previous app starts again and shows the reason (log: `%APPDATA%\My-bot\data\desktop\update.log`).
- A PowerShell helper swaps the folders. It runs as a command, not a script file, so a Group Policy execution policy does not block it. If it cannot start, the app and its server stay as they are, and the reason is shown in a dialog and written to `update.log`.
- After an update that changes a bot image (its Dockerfile), run `npm run desktop:package:win:full` once yourself.

## Where data lives

| | macOS | Windows |
|---|---|---|
| Cabinet (received files, results and a record per request) | `~/Documents/My-bot` | `Documents\My-bot` |
| App data (conversations, bot workspaces, settings) | `~/Library/Application Support/My-bot/data` | `%APPDATA%\My-bot\data` |
| Secrets | Keychain | Windows Credential Manager |

- The cabinet gets one `YYYY-MM/MM-DD title/` folder per request. It is kept when a bot is deleted.
- An old in-repo `.agent-desk` folder is moved into app data on first start.
- To move or recover data by hand, see "동작 및 저장" (Behavior and storage) in [TECHNICAL.md](TECHNICAL.md).

## Architecture

```text
desktop/   Electron app: windows, desktop panel, notifications, shortcuts, updates, local server lifecycle
web/       React UI: chat, plugin and settings panels, approval cards
server/    Local server (127.0.0.1:4318): SQLite, run queue, approval and tool broker,
           MCP connections, Dooray, mail and Google, routines, cabinet
runner/    Bot runtime image: Claude Agent SDK and Codex SDK stream adapters, per-turn MCP bridge
computer/  Bot browser image (Chromium) and authenticated CDP relay
native/    macOS app-control helper (Swift)
shared/    Types and contracts shared by server, runner and UI
templates/ Bundled bot templates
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
