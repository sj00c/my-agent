# My-bot

A work agent that runs on your own PC, as a desktop app for macOS and Windows.

[한국어](README.md) · [Detailed install and development](docs/INSTALL.en.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

Bots take the requests that arrive as Dooray mail and tasks and turn them into ready-to-use results: reply drafts, Hangul reports, and filled-in copies of the forms you received.

- It runs on your Claude and ChatGPT subscriptions and needs no API keys.
- Conversations and files stay on the PC, and bots run in Docker containers isolated from it.
- Anything that leaves the PC, such as sending mail or transferring files, is asked about before it runs.

## Install

Paste one line and it installs everything it needs, then starts the app.

**Windows** — PowerShell (not as administrator)

```powershell
irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
```

**macOS** — Terminal

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
```

### What you do during install

| | Windows | macOS |
|---|---|---|
| 1 | Choose **Yes** when an administrator prompt appears | Enter your Mac password |
| 2 | When WSL and Docker Desktop are installed, restart Windows → open **My-bot** from the Desktop → press **한 번에 준비** (Set up everything) on the setup card for the bot images | Accept Docker Desktop's terms if it asks |
| 3 | Sign in with a Claude or ChatGPT account | Sign in with a Claude or ChatGPT account |
| Time | 10 to 20 minutes for the script (including the 600 MB Docker download), 10 to 30 minutes for the bot images | 20 to 40 minutes the first time |

### After install

- When a new version is out, an update button appears in the app header. Press it to get the update and restart.
- If the install stops, fix what the screen says and run the same line again; finished steps are skipped.
- Conversations and settings stay when you install again.
