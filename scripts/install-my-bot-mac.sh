#!/bin/bash
# My-bot one-step install for macOS: Homebrew, Node.js, GitHub CLI, Docker Desktop, python.org Python 3.12, the private
# repository (GitHub sign-in once), the bot images, then the app. Run: bash -c "$(curl -fsSL <public URL of this file>)"
# (not `curl | bash`: the prompts need the terminal as stdin). Published as a public gist: npm run installers:publish.
# Running it again skips what is installed, updates the checkout and rebuilds.
set -euo pipefail
step() { printf '\n\033[36m== %s\033[0m\n' "$1"; }
trap 'printf "\n\033[31mInstall stopped. Fix the cause above, then run this again; finished steps are skipped.\033[0m\n"' ERR

if ! command -v brew >/dev/null; then
  step 'Homebrew (asks for your Mac password; installs the Xcode command line tools too)'
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"

step 'Node.js and GitHub CLI'
brew list node >/dev/null 2>&1 || brew install node
brew list gh >/dev/null 2>&1 || brew install gh

if [ ! -d /Applications/Docker.app ]; then
  step 'Docker Desktop'
  brew install --cask docker-desktop
fi

# Document features need pip packages; Homebrew's Python refuses them (PEP 668), python.org's does not.
if [ ! -x /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 ]; then
  step 'Python 3.12 (python.org; asks for your Mac password)'
  curl -fsSL -o /tmp/python-3.12.pkg https://www.python.org/ftp/python/3.12.10/python-3.12.10-macos11.pkg
  sudo installer -pkg /tmp/python-3.12.pkg -target /
  rm -f /tmp/python-3.12.pkg
fi

step 'GitHub sign-in (the invited account)'
gh auth status >/dev/null 2>&1 || gh auth login --hostname github.com --git-protocol https --web
gh auth setup-git

repo="$HOME/my-agent"
if [ -d "$repo/.git" ]; then
  step "Updating $repo"
  git -C "$repo" pull --ff-only
else
  step 'Downloading My-bot'
  git clone -b main https://github.com/sj00c/my-agent.git "$repo"
fi
cd "$repo"

step 'Starting Docker Desktop (accept its terms if it asks)'
open -a Docker
until docker info >/dev/null 2>&1; do sleep 3; done

step 'Packages'
npm ci

step 'Bot images (10 to 30 minutes the first time)'
npm run runner:build
npm run computer:build

step 'Building and starting My-bot'
npm run desktop
