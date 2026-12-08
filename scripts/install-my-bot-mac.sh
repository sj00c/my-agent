#!/bin/bash
# My-bot one-step install for macOS: Homebrew, Node.js, Docker Desktop, python.org Python 3.12, the repository, the
# bot images, then the app. Run:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
# (not `curl | bash`: the prompts need the terminal as stdin).
# Running it again skips what is installed, updates the checkout and rebuilds.
set -euo pipefail
step() { printf '\n\033[36m== %s\033[0m\n' "$1"; }
trap 'printf "\n\033[31mInstall stopped. Fix the cause above, then run this again; finished steps are skipped.\033[0m\n"' ERR

if ! command -v brew >/dev/null; then
  step 'Homebrew (asks for your Mac password; installs the Xcode command line tools too)'
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"

step 'Node.js'
brew list node >/dev/null 2>&1 || brew install node

if [ ! -d /Applications/Docker.app ]; then
  step 'Docker Desktop'
  brew install --cask docker-desktop
fi

# Document features need pip packages; Homebrew's Python refuses them (PEP 668), python.org's does not.
if [ ! -x /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 ]; then
  step 'Python 3.12 (python.org; asks for your Mac password)'
  # A private directory (not a fixed /tmp name another account could plant) and python.org's signature, checked before
  # the package runs as root.
  pkgdir=$(mktemp -d)
  curl -fsSL -o "$pkgdir/python.pkg" https://www.python.org/ftp/python/3.12.10/python-3.12.10-macos11.pkg
  pkgutil --check-signature "$pkgdir/python.pkg" | grep 'Developer ID Installer: Python Software Foundation (BMM5U3QVKW)' >/dev/null \
    || { echo 'The downloaded Python package is not signed by the Python Software Foundation.'; exit 1; }
  sudo installer -pkg "$pkgdir/python.pkg" -target /
  rm -rf "$pkgdir"
fi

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
