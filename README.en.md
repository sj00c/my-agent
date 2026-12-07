# My-bot

A work agent that runs on your own PC, as a desktop app for macOS and Windows.

[한국어](README.md) · [Detailed install and development](docs/INSTALL.en.md) · [Technical notes (Korean)](docs/TECHNICAL.md)

Bots take the requests that arrive as Dooray mail and tasks and turn them into ready-to-use results: reply drafts, Hangul reports, and filled-in copies of the forms you received.

- It runs on your Claude and ChatGPT subscriptions and needs no API keys.
- Conversations and files stay on the PC, and bots run in Docker containers isolated from it.
- Anything that leaves the PC, such as sending mail or transferring files, is asked about before it runs.

## Install (Windows)

1. In a browser signed in to GitHub, download [install-my-bot.cmd](https://github.com/sj00c/my-agent/raw/main/scripts/install-my-bot.cmd) and double-click it. If a security warning appears, choose **Run** (or **More info → Run anyway**).
2. Enter your GitHub username when asked, and sign in in the GitHub window that opens. It then installs Git, Node.js and Python, builds the app and starts it (a few minutes).
3. When the app opens, press **한 번에 준비** (Set up everything) on the setup card. It installs WSL, Docker Desktop and the bot images (one administrator prompt, one restart, 10 to 30 minutes for the images). After the restart, open My-bot and it continues the remaining setup.
4. Sign in with a Claude or ChatGPT account and you are done. New versions then arrive through the update button in the app header.

If it stops, fix the cause and double-click the same file again; finished steps are skipped.

## Install (macOS)

1. In a browser signed in to GitHub, download [install-my-bot-mac.sh](https://github.com/sj00c/my-agent/raw/main/scripts/install-my-bot-mac.sh).
2. Run it in Terminal:

   ```sh
   bash ~/Downloads/install-my-bot-mac.sh
   ```

3. Enter your Mac password when asked, and sign in to GitHub in the browser. It installs Homebrew, Node.js, Docker Desktop, Python and the bot images, then builds and starts the app (20 to 40 minutes the first time). Accept Docker Desktop's terms if it asks.
4. Sign in with a Claude or ChatGPT account and you are done.
