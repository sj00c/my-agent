# My-bot

A work agent that runs on your own PC, as a desktop app for macOS and Windows.

[한국어](README.md) · [Detailed install and development](docs/INSTALL.en.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

Bots take the requests that arrive as Dooray mail and tasks and turn them into ready-to-use results: reply drafts, Hangul reports, and filled-in copies of the forms you received.

- It runs on your Claude and ChatGPT subscriptions and needs no API keys.
- Conversations and files stay on the PC, and bots run in Docker containers isolated from it.
- Anything that leaves the PC, such as sending mail or transferring files, is asked about before it runs.

## Install (Windows)

Run everything in **PowerShell** (not cmd, not as administrator).

**1. Install the required programs**

```powershell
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

**2. Restart Windows**, then start Docker Desktop once and accept its terms.

**3. Get and build** (in a new PowerShell; `<username>` is your GitHub username)

```powershell
git clone -b main https://<username>@github.com/sj00c/my-agent.git $HOME\my-agent
cd $HOME\my-agent

$env:MYBOT_BUILD_PYTHON = py -3.12 -c "import sys; print(sys.executable)"
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $env:MYBOT_BUILD_PYTHON, 'User')

npm ci
npm run desktop:package:win:full
```

`git clone` opens a GitHub sign-in window once. The build also makes the bot images and takes tens of minutes.

**4. Run:** when the build ends with `My-bot for Windows (x64): …`, start the app and sign in with a Claude or ChatGPT account.

```powershell
.\dist\native\My-bot-win32-x64\My-bot.exe
```

New versions then arrive through the update button in the app header.

## Install (macOS)

Install the Xcode Command Line Tools (`xcode-select --install`), [Homebrew](https://brew.sh), [Node.js](https://nodejs.org) 22.18 or later, [Docker Desktop](https://www.docker.com/products/docker-desktop/) and Python 3.10 or later from [python.org](https://www.python.org/downloads/), then:

```sh
brew install gh && gh auth login   # GitHub.com → HTTPS → sign in with a browser
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```
