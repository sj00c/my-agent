# My-bot

**A work agent that runs on your own PC.** It takes Dooray mail and tasks and turns them into reply drafts, Hangul reports and filled-in forms, and asks before anything leaves the machine.

[한국어](README.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

A desktop app for macOS and Windows that runs on your Claude (Claude Agent SDK) and ChatGPT (Codex SDK) subscriptions. It needs no API keys. Conversations and files stay on the PC, and bots run in Docker containers isolated from it.

- [Features](#features)
- [Getting started](#getting-started)
- [Installation](#installation)
- [Updates](#updates)
- [Where data lives](#where-data-lives)
- [Architecture](#architecture)
- [Development](#development)
- [Not yet supported](#not-yet-supported)

## Features

### Mail and Dooray work

- One personal Dooray API token connects tasks, messenger, calendar, wiki and drive.
- New tasks assigned to you, comments, mentions and messenger messages go straight to the bot you choose.
- Request mail is handled as soon as it arrives.
  - The bot sorts each request into one of: reply, form, document, research or reference.
  - Before it starts, it looks up related work: earlier requests, past conversations, and Dooray mail and tasks. The received mail alone decides what to do.
  - The result is saved as a reply draft, with attachments, in the Dooray **drafts** folder. During mail handling the sending tools are removed entirely, so a person sends it.
  - Every request is recorded in its own cabinet folder (`받은 파일` for received files, `결과물` for results, and `요청.md` for the request record).
- Received files can be uploaded to Drive or attached to task comments. Task edits, moves and template management also run after approval. The previous version is backed up on the PC first.

> New-mail alerts, mail reading, drafts, sending and capture, messenger history and file downloads, and unified search use the routes the Dooray web app uses. They are not an official API.

### Hangul documents and forms

- Reports come out in the KIST bullet style as both HWPX and HWP (`/report`, `/hwp`).
- Received hwp, hwpx, pptx and xlsx forms are not rebuilt. Only the changed text is replaced in the original, so fonts, cells, merges and borders stay the same.
- The original stays untouched. The filled copy is saved separately as `결과물/<name>-작성.<ext>` (`작성` means "filled in").

### Research and source checks

- **Deep search** (`deep_search`) handles policy, strategy and latest-news questions.
  - Domestic sources: Google News and 정책브리핑 (Korea's government press-release portal).
  - Foreign sources: Google News, the Federal Register and the White House.
  - It keeps only items from the request day or the day before, newest first. Blogs and communities are dropped.
  - It follows articles and press releases to the official documents and PDFs they cite.
- **Source checks** (`/research`, `/verify`) label each result as government, journal, press or blog. Links, quotes and references are confirmed to exist before they go into a report.
- **Goal lock** (`goal_set`, `goal_check`) fixes the request, deliverables and acceptance criteria up front, then checks the result against them at the end.

### Approvals and audit log

- Sending mail, changing schedules, external transfers and host commands show a confirmation card before they run.
- If you edit the recipients, subject or body on the card, your edited version runs and is logged.
- `Always allow` and `deny` rules apply only when the input matches exactly. You can also turn on an auto review that decides by guidance you write.
- Every action goes to the audit log.

### Isolation and secrets

- Bots run in Docker containers.
  - The workspace is read-only.
  - The shell runs in a throwaway container with no network.
- Only received originals and bot-made results can be sent out.
- Web logins, payment cards and 1Password items live only in the OS secure store (Keychain, Windows Credential Manager). The bot sees only display hints, such as a name or the last four digits.
- Each conversation gets its own Chromium, and its logins persist.
  - You can watch it live, take control, and hand control back.
  - You can record a demonstration to teach it a skill.

### Connections

| Service | What it does | Needs |
|---|---|---|
| Dooray | Tasks, messenger, calendar, wiki, drive, mail alerts, unified search | Personal API token |
| Google | Gmail, Calendar, Drive, several accounts | Your own Google Cloud OAuth client |
| Inboxes | Per-bot IMAP/SMTP mail | App password |
| GitHub | Repositories, issues, PRs; routines on events | GitHub sign-in (device code) |
| Notion | Search, read and write pages | Notion sign-in |
| Obsidian | Search, read and write notes in a vault; tags and properties | The vault folder |
| kordoc | Read HWP, HWPX, PDF and Office; fill forms; compare | Nothing |
| MCP on this PC | `npx` commands or local MCP servers | Nothing |
| ego lite | Use your ego lite browser, already signed in | ego lite app |
| Naver Booking | Shops, products, open slots; slot watches | Nothing |
| Daangn | Keyword listing watches and alerts | Nothing |
| 1Password | Use items for logins and commands after approval | 1Password CLI and app |

Connect from the Plugins window, or just ask in chat. `mcpServers` JSON import and export and `my-bot-plugin.json` plugin packages are supported.

### Automation and skills

Routines run on cron, interval, one-off, webhook or GitHub events, and keep a run history. Save repeated work as a skill and call it with `/name`, or let the bot pick the matching skill itself.

| Skill | What it does |
|---|---|
| `/report` | Request → goal lock → research and checks → Hangul report |
| `/research` | Same steps, answer in chat only |
| `/verify` | Confirm links, quotes and references exist |
| `/hwp` | Turn content into a Hangul file |
| `/dooray` | Dooray unified search |
| `/mail` | Handle a Dooray request mail |

### Bots and past conversations

- Each bot has its own name, model, memory, reference material and feature groups.
- Create bots from templates. Put 2–6 bots in one conversation and hand work over with `@bot`.
- Past conversations are indexed so bots can find and reuse earlier work.
  - Indexed: Claude Code, Codex, GJC, OMP and Claude Desktop (Cowork).
  - claude.ai history comes in from its official data export.
- Bots can read instructions, skills and memories in `~/.claude`, `~/.codex`, `~/.gjc` and `~/.omp`, read-only. Credentials and caches are excluded.
- The `…` menu of a message shows its date and time. On an error message the same menu reports it as an issue in this app's GitHub repository.
  - The text to send (error text, time, names of the tools that ran before it, app version) is shown first and posted only after you confirm. The conversation and files are not included.
  - If an open issue for the same error exists, the report is added to it as a comment instead of opening a new one.
  - Needs the GitHub CLI (`gh auth login`) or git's GitHub login.

### Desktop

- Pin a conversation to the desktop as a small window. A shortcut opens a quick input bar in the middle of the screen.
- Pending approvals and new replies show as OS notifications and a Dock badge.
- Drop files on it, or attach a screen capture.
- Voice works through local whisper dictation and spoken replies.
- Shortcuts: ⌘/Ctrl+1…9 switches bots, and ⌘/Ctrl +/−/0 zooms.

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

Run these in **PowerShell**, not cmd. Before building, quit My-bot completely, including the tray icon; a running app locks the files in `dist`.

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

A source checkout follows its own branch.

| Checkout | Follows | Used for |
|---|---|---|
| `main` | `origin/main` | Release channel |
| `dev` | `origin/dev` | Development |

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
- To move or recover data by hand, see "동작 및 저장" (Behavior and storage) in [docs/TECHNICAL.md](docs/TECHNICAL.md).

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

The app starts a local server and the UI connects to it. Each bot turn runs through the SDK in a `runner` container. Tool calls go through the server's broker, which applies approval rules before running them. Design details and verification scope are in [docs/TECHNICAL.md](docs/TECHNICAL.md).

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

## Not yet supported

- Bank and financial account links
- Meeting attendance
- An installer (MSI) and code signing
- In-app updates for a Windows app copied to another PC
