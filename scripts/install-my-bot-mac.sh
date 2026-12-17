#!/bin/bash
# My-bot 맥 원스텝 설치: Homebrew, Node.js, Docker Desktop, python.org Python 3.12, 저장소, 봇 이미지, 앱 순서입니다. 실행:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
# (`curl | bash`는 안 됩니다. 비밀번호 입력을 받으려면 터미널이 stdin이어야 합니다.)
# 다시 실행하면 설치된 것은 건너뛰고, 저장소를 갱신한 뒤 다시 빌드합니다.
set -euo pipefail
step() { printf '\n\033[36m== %s\033[0m\n' "$1"; }
trap 'printf "\n\033[31m설치가 멈췄습니다. 위 원인을 해결한 뒤 다시 실행하세요. 끝난 단계는 건너뜁니다.\033[0m\n"' ERR

if ! command -v brew >/dev/null; then
  step 'Homebrew 설치 (맥 비밀번호를 물어봅니다. Xcode 명령줄 도구도 함께 설치됩니다)'
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"

step 'Node.js 확인 (24.11 이상 필요)'
node_ok() { command -v node >/dev/null && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 11) ? 0 : 1)'; }
if ! brew list node >/dev/null 2>&1; then brew install node; elif ! node_ok; then brew upgrade node; fi
node_ok || { echo "Node.js 24.11 이상이 필요합니다. 현재: $(node -v 2>/dev/null || echo 없음). 'brew upgrade node' 후 새 터미널에서 다시 실행하세요."; exit 1; }

if [ ! -d /Applications/Docker.app ]; then
  step 'Docker Desktop 설치'
  brew install --cask docker-desktop
fi

# Document features need pip packages; Homebrew's Python refuses them (PEP 668), python.org's does not.
if [ ! -x /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 ]; then
  step 'Python 3.12 설치 (python.org, 맥 비밀번호를 물어봅니다)'
  # A private directory (not a fixed /tmp name another account could plant) and python.org's signature, checked before
  # the package runs as root.
  pkgdir=$(mktemp -d)
  curl -fsSL -o "$pkgdir/python.pkg" https://www.python.org/ftp/python/3.12.10/python-3.12.10-macos11.pkg
  pkgutil --check-signature "$pkgdir/python.pkg" | grep 'Developer ID Installer: Python Software Foundation (BMM5U3QVKW)' >/dev/null \
    || { echo '내려받은 Python 패키지가 Python Software Foundation 서명이 아닙니다.'; exit 1; }
  sudo installer -pkg "$pkgdir/python.pkg" -target /
  rm -rf "$pkgdir"
fi

# 실행 중인 My-bot이 있으면 저장소를 갱신하고 의존성을 바꾸기 전에 종료합니다. 앱 번들도 다시 만들어야 합니다.
step '실행 중인 My-bot 종료'
osascript -e 'tell application "My-bot" to quit' >/dev/null 2>&1 || true
for _ in $(seq 20); do pgrep -x My-bot >/dev/null || break; sleep 1; done
! pgrep -x My-bot >/dev/null || { echo 'My-bot이 종료되지 않았습니다. 앱을 직접 종료한 뒤 다시 실행하세요.'; exit 1; }

# 앱 안의 업데이트는 main을 따라가는 설치본에만 뜹니다. 다른 브랜치에 있던 설치본도 다시 실행하면 main으로 옮깁니다.
# 배포 전 브랜치 시험: MYBOT_BRANCH=dev 를 앞에 붙여 실행합니다.
repo="$HOME/my-agent"
branch="${MYBOT_BRANCH:-main}"
if [ -d "$repo/.git" ]; then
  step "$repo 갱신 ($branch)"
  git -C "$repo" fetch origin "$branch"
  git -C "$repo" switch "$branch" || { echo "${branch} 브랜치로 바꾸지 못했습니다(${repo}에 커밋하지 않은 변경이 있는지 확인하세요)."; exit 1; }
  git -C "$repo" pull --ff-only origin "$branch"
else
  step 'My-bot 내려받기'
  git clone -b "$branch" https://github.com/sj00c/my-agent.git "$repo"
fi
cd "$repo"

step 'Docker Desktop 시작 (약관 동의 창이 뜨면 동의하세요. 최대 5분 기다립니다)'
open -a Docker
waited=0
until docker info >/dev/null 2>&1; do
  [ "$waited" -lt 300 ] || { echo 'Docker가 5분 안에 준비되지 않았습니다. Docker Desktop 창에서 약관 동의와 초기 설정을 끝낸 뒤 다시 실행하세요.'; exit 1; }
  sleep 3
  waited=$((waited + 3))
  [ $((waited % 15)) -ne 0 ] || echo "Docker 준비 중... (${waited}초 / 300초)"
done

step '패키지 설치'
npm ci

step '봇 이미지 빌드 (처음에는 10~30분 걸립니다)'
npm run runner:build
npm run computer:build

step 'My-bot 빌드'
npm run desktop:package

step 'My-bot 시작'
# 설치 스크립트가 끝나도 앱이 남도록 터미널과 분리해 엽니다.
open "dist/native/My-bot-darwin-$(node -p process.arch)/My-bot.app"
printf '\n\033[32m설치가 끝났습니다. My-bot 앱이 열립니다.\033[0m\n'
