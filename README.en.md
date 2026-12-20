# My-bot

A work agent that runs on your own PC, as a desktop app for macOS and Windows.

[한국어](README.md) · [Detailed install and development](docs/INSTALL.en.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

Bots take the requests that arrive by mail (Dooray, Gmail, IMAP) and as Dooray tasks, and turn them into ready-to-use results:

- Reply drafts
- Hangul reports
- Filled-in copies of the forms you received. Pictures such as receipts and photos also go into HWPX form cells.

How it works:

- It runs on your Claude and ChatGPT subscriptions and needs no API keys.
- Conversations and files stay on the PC, and bots run in Docker containers isolated from it.
- Asked before it runs:
  - Sending, posting or deleting
  - Saving memory, skills or routines, changing connectors, handing work to another bot
  - Commands that delete files on this PC
  - File copies that overwrite an existing file on this PC or bring in credential and key files
- Runs without asking: creating and saving inside the bot's workspace, mail drafts, other commands and file copies on this PC.
- Web logins and API keys are kept in the macOS Keychain (Windows: Credential Manager), and bots cannot see the values. Manage them in **Settings → 계정·비밀값** (Accounts & secrets).

## Install on Windows

Do these in order. Windows needs two restarts; the first install takes about 1 to 1.5 hours.

**0. Check** — Task Manager → Performance → CPU must show **Virtualization: Enabled**. If it is disabled, turn on Intel VT-x (or AMD SVM) in the BIOS/UEFI. Keep at least 30 GB free on drive C.

**1. Turn on the WSL features → restart (1)** — right-click PowerShell in the Start menu, **Run as administrator**, then:

```powershell
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
```

Then **restart** Windows.

**2. Install WSL** — again in an administrator PowerShell:

```powershell
wsl --update --web-download
wsl --set-default-version 2
```

**3. Install My-bot (20 to 40 minutes)** — this time in a **normal** PowerShell:

```powershell
irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
```

It installs Git, Node.js and Python, builds the app, then installs Docker Desktop (about 600 MB). Choose **Yes** at the administrator prompt. **My-bot** appears on the Desktop and in the Start menu.

**4. Restart (2)** — the Docker permission (docker-users) applies after signing in again.

**5. First start of Docker Desktop** — open it from the Start menu, **Accept** the terms, **Skip** sign-in and the survey, and wait for **Engine running** at the bottom left.

**6. My-bot** — open **My-bot** from the Desktop → press **한 번에 준비** (Set up everything) on the setup card (bot images, 10 to 30 minutes) → sign in with a Claude or ChatGPT account.

### If it gets stuck

| On screen | Do |
|---|---|
| Virtual Machine Platform is not enabled | Check you restarted after step 1. If you did, see step 0 (BIOS virtualization) |
| WSL needs updating / WSL 2 installation is incomplete | `wsl --update --web-download` in an administrator PowerShell |
| not in the docker-users group | `net localgroup docker-users "$env:USERDOMAIN\$env:USERNAME" /add` in an administrator PowerShell, then sign out and in |
| The Docker engine does not start | `wsl --shutdown`, then open Docker Desktop again |
| The install script stops | Fix it, then run the step 3 line again; finished steps are skipped |

## Install on macOS

Paste this in Terminal. Enter your Mac password when asked and accept Docker Desktop's terms. 20 to 40 minutes the first time.

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
```

When the app opens, press **한 번에 준비** (Set up everything) on the setup card → sign in with a Claude or ChatGPT account. If it stops, fix what the screen says and run the same line again (finished steps are skipped).

## Results and your folders

- **Results**: files the bots make collect in `Documents/My-bot/output/<date>/`. **Results folder** at the bottom left opens it.
- **Connected folders**: add your folders at the top of a bot's **Settings** and the bot can read and edit the files in them. A copy of each result also lands in that folder's `output/<date>/`. Credentials, `.env` and key files are never readable.

## Updates

- When a new version is out, an **업데이트** (Update) button appears at the top of the app. Press it to get the update and restart; conversations and settings stay.
- If the button has never appeared (an install made the older way), run the install line above **once** more. On Windows, first quit My-bot from its taskbar icon (**Quit My-bot**). From then on the button appears.
- If pressing the button on Windows shows "업데이트 도우미(PowerShell) 실행 실패 … (종료 코드 0)" (the update helper did not run, exit code 0), that app has a broken updater. Quit My-bot and run the install line **once** more; later updates then work from the button.
- If an update on macOS stays at "빌드 중" (Building) for more than 10 minutes, that is a bug in older versions. Quit My-bot, run `rm -rf ~/my-agent/.local-update/local-update-*` in Terminal, and open it again; the update continues. It does not come back after one update.

Details: [Updates in the install and development guide](docs/INSTALL.en.md#updates).
