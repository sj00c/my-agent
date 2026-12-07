# My-bot

A work agent that runs on your own PC, as a desktop app for macOS and Windows.

[한국어](README.md) · [Detailed install and development](docs/INSTALL.en.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

Bots take the requests that arrive as Dooray mail and tasks and turn them into ready-to-use results: reply drafts, Hangul reports, and filled-in copies of the forms you received.

- It runs on your Claude and ChatGPT subscriptions and needs no API keys.
- Conversations and files stay on the PC, and bots run in Docker containers isolated from it.
- Anything that leaves the PC, such as sending mail or transferring files, is asked about before it runs.

## Install

Paste one line and it installs everything it needs, then starts the app. You need a GitHub account invited to this repository.

**Windows** — PowerShell (not as administrator)

```powershell
irm https://gist.githubusercontent.com/sj00c/835f6ad6891b44e76bac91e0c668a41d/raw/install-my-bot.ps1 | iex
```

**macOS** — Terminal

```sh
bash -c "$(curl -fsSL https://gist.githubusercontent.com/sj00c/835f6ad6891b44e76bac91e0c668a41d/raw/install-my-bot-mac.sh)"
```

### What you do during install

| | Windows | macOS |
|---|---|---|
| 1 | Enter your GitHub username and sign in in the GitHub window | Enter your Mac password and sign in to GitHub in the browser |
| 2 | When the app opens, press **한 번에 준비** (Set up everything) on the setup card → approve the administrator prompt → restart Windows → open My-bot again | Accept Docker Desktop's terms if it asks |
| 3 | Sign in with a Claude or ChatGPT account | Sign in with a Claude or ChatGPT account |
| Time | A few minutes for the app, 10 to 30 minutes for the bot images | 20 to 40 minutes the first time |

### After install

- When a new version is out, an update button appears in the app header. Press it to get the update and restart.
- If the install stops, fix what the screen says and run the same line again; finished steps are skipped.
- Conversations and settings stay when you install again.
