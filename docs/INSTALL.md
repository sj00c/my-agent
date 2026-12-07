# My-bot 설치와 개발

[README](../README.md) · [English](INSTALL.en.md) · [기술 문서](TECHNICAL.md)

보통은 [README의 한 줄 설치](../README.md#설치)를 쓰면 됩니다. 이 문서는 그 설치가 하는 일을 손으로 하는 방법과 개발용 명령을 적습니다.

## 시작하기

macOS 기준입니다. Windows는 [설치](#windows)를 보세요.

**필요한 것:**

- Git과 Xcode 명령줄 도구(`xcode-select --install`)
- Node.js 22.18 이상
- 실행 중인 Docker Desktop
- [python.org](https://www.python.org/downloads/)의 Python 3.10 이상: 한글·PowerPoint·Excel 문서 기능에 씁니다. 패키지는 앱의 설정 › 준비 상태에서 설치합니다. macOS 기본 Python(3.9)과 Homebrew Python에는 설치되지 않습니다.

저장소는 비공개입니다. 관리자에게 GitHub 아이디를 알려 초대를 받고 수락한 뒤(https://github.com/sj00c/my-agent/invitations), GitHub CLI로 한 번 로그인합니다. `gh auth login`은 git 로그인까지 설정하고, 앱의 업데이트 확인도 이 로그인을 씁니다.

```sh
brew install gh && gh auth login   # GitHub.com → HTTPS → 브라우저 로그인
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build      # 봇 실행 이미지
npm run computer:build    # 봇 브라우저 이미지 (브라우저를 쓸 때만)
npm run desktop
```

앱이 뜨면 Claude 또는 ChatGPT 계정으로 로그인합니다. 로그인에 쓰는 공식 Claude Code·Codex CLI는 앱에 들어 있어 따로 설치하지 않아도 됩니다.

## 설치

| | macOS | Windows |
|---|---|---|
| 빌드 결과 | `dist/native/My-bot-darwin-<arch>/My-bot.app` | `dist\native\My-bot-win32-x64\` 폴더 앱 |
| 실행 조건 | 저장소 폴더와 Node.js | 폴더만 있으면 됨(Node.js·Python·봇 이미지 포함) |

저장소에는 두 OS의 코드가 모두 있고, `npm ci`와 빌드는 실행한 OS용 파일만 만듭니다.

### macOS

[시작하기](#시작하기)와 같습니다. `npm run desktop`이 빌드한 뒤 앱 번들을 만들어 실행합니다.

### Windows

**PowerShell**에서 실행합니다(cmd 아님). 빌드는 앱 폴더(`dist\native\My-bot-win32-x64`)에서 실행 중인 My-bot을 먼저 종료한 뒤 폴더를 바꿉니다. 새 앱은 빌드가 `My-bot for Windows (x64): …`로 끝난 뒤에 실행하세요.

**1. 빌드 도구와 Docker**

```powershell
# 스크립트 실행 허용 (새 Windows는 npm.ps1을 막음)
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force

# winget이 없을 때만 (`winget --version`이 실패하면)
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

Windows를 다시 시작하고, Docker Desktop을 한 번 켜서 약관에 동의합니다.

**2. 저장소 받기** (비공개 저장소)

1. GitHub 계정이 없으면 만들고, 관리자에게 아이디를 알려 초대를 받습니다.
2. 초대 메일이나 https://github.com/sj00c/my-agent/invitations 에서 **Accept invitation**을 누릅니다.
3. 아래 `git clone`을 실행하면 GitHub 로그인 창이 한 번 뜹니다. 로그인하면 Windows 자격 증명에 저장되고, 앱의 업데이트 확인도 이 로그인을 씁니다(GitHub CLI 불필요).

주소의 `<아이디>`는 본인 GitHub 아이디로 바꿉니다. 이 PC에 GitHub 계정이 여러 개 저장돼 있어도 업데이트가 이 계정을 쓰게 됩니다.

**3. 빌드와 실행** (새 PowerShell에서)

```powershell
git clone -b main https://<아이디>@github.com/sj00c/my-agent.git $HOME\my-agent
cd $HOME\my-agent

# 빌드용 Python을 경로로 고정 (Windows의 `python` 스토어 별칭이 새로 깐 Python을 가릴 수 있음)
$env:MYBOT_BUILD_PYTHON = py -3.12 -c "import sys; print(sys.executable)"
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $env:MYBOT_BUILD_PYTHON, 'User')

npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

첫 실행 때 앱이 Docker Desktop을 켜고 봇 이미지를 불러옵니다.

**다른 PC에 배포하기:** `dist\native\My-bot-win32-x64` 폴더를 복사해 `My-bot.exe`를 실행합니다.
- 받는 PC에는 Git·Node.js·Python이 없어도 됩니다.
- WSL이나 Docker Desktop이 없으면 앱의 설정 › 준비 상태 › **한 번에 준비**로 설치합니다. 관리자 확인 한 번과 재시작 한 번이 필요합니다.
- 복사한 폴더는 체크아웃이 없어 앱 안에서 업데이트하지 못합니다. 새 폴더로 바꿔야 합니다.

### 문제 해결

| 증상 | 해결 |
|---|---|
| `deb.debian.org`가 막힌 네트워크에서 이미지 빌드 실패 | `AGENT_DESK_APT_MIRROR=ftp.kr.debian.org`처럼 미러를 지정 |
| Docker Desktop이 WSL 업데이트를 요구 | `wsl --update` 후 Docker Desktop 재시작 |
| `.git`이 없는 폴더(복사본)라 업데이트 불가 | 새로 클론 |
| `git clone`이 `Repository not found` | 초대를 수락했는지, 초대받은 계정으로 로그인했는지 확인 |
| **Update blocked**: 비공개 저장소에 접근하지 못함 | 위와 같음. 다른 계정으로 로그인돼 있으면 Windows 자격 증명 관리자에서 `git:https://github.com`을 지우고 저장소 폴더에서 `git fetch`로 다시 로그인 |

## 업데이트

`main` 체크아웃만 `origin/main`(배포 채널)을 따라갑니다. `dev`나 다른 브랜치 체크아웃은 개발용이라 원격을 받지 않고, 자기 소스로 다시 빌드하는 것만 제안합니다. dev에 푸시해도 업데이트 알림은 뜨지 않고, main에 올려야 배포됩니다.

CI를 통과한 새 커밋이 있으면 머리글에 업데이트 아이콘이 뜹니다. 누르면 받아서 빌드하고, **다시 시작해 업데이트**로 적용합니다. 새 커밋이 있는데 이 PC에서 받을 수 없으면 같은 자리에 **Update blocked**가 뜨고, 마우스를 올리면 이유가 나옵니다.

Windows는 이 PC에서 패키징한 앱만 앱 안에서 업데이트할 수 있습니다. 앱이 자기 체크아웃 위치(`source.json`)를 기억하기 때문입니다.
- 업데이트는 새 폴더로 통째로 바꿉니다. 바꾸다 실패하면 이전 앱을 다시 켜고 이유를 창으로 알려 줍니다(기록: `%APPDATA%\My-bot\data\desktop\update.log`).
- 폴더를 바꾸는 일은 PowerShell 도우미가 합니다. 스크립트 파일이 아니라 명령으로 실행되어 그룹 정책의 실행 정책에 막히지 않습니다. 도우미가 뜨지 못하면 앱과 서버를 그대로 둔 채 이유를 창으로 알려 주고 `update.log`에 남깁니다.
- 봇 이미지(Dockerfile)가 바뀐 업데이트 뒤에는 `npm run desktop:package:win:full`을 직접 한 번 실행해야 합니다.

## 데이터 위치

| | macOS | Windows |
|---|---|---|
| 서류함 (요청별 받은 파일·결과물·기록) | `~/Documents/My-bot` | `문서\My-bot` |
| 앱 데이터 (대화·봇 작업 폴더·설정) | `~/Library/Application Support/My-bot/data` | `%APPDATA%\My-bot\data` |
| 비밀값 | Keychain | Windows 자격 증명 |

- 서류함은 요청마다 `YYYY-MM/MM-DD 제목/` 폴더를 만듭니다. 봇을 지워도 서류함은 남습니다.
- 예전 저장소 안의 `.agent-desk` 폴더는 처음 시작할 때 앱 데이터로 옮겨집니다.
- 직접 옮기거나 복구하는 방법은 [기술 문서](TECHNICAL.md)의 "동작 및 저장"을 보세요.

## 구조

```text
desktop/   Electron 앱: 창, 바탕화면 패널, 알림, 단축키, 업데이트, 로컬 서버 수명주기
web/       React UI: 채팅, 플러그인·설정 패널, 승인 카드
server/    로컬 서버(127.0.0.1:4318): SQLite, 실행 대기열, 승인·도구 브로커,
           MCP 연결, 두레이·메일·Google, 루틴, 서류함
runner/    봇 실행 이미지: Claude Agent SDK·Codex SDK 스트림 어댑터, 턴 전용 MCP 브리지
computer/  봇 브라우저 이미지(Chromium)와 인증 CDP 중계
native/    macOS 앱 제어 helper(Swift)
shared/    서버·실행기·UI가 함께 쓰는 타입과 계약
templates/ 기본 봇 템플릿
```

앱은 로컬 서버를 띄우고 UI가 그 서버에 붙습니다. 봇의 한 턴은 `runner` 컨테이너에서 SDK로 실행됩니다. 도구 호출은 서버의 브로커를 거쳐 승인 규칙을 적용한 뒤 실행됩니다. 자세한 설계와 검증 범위는 [TECHNICAL.md](TECHNICAL.md)에 있습니다.

## 개발

```sh
npm run dev         # 개발 서버 (http://127.0.0.1:4318)
npm run build       # 타입 검사 + 프런트엔드·서버·데스크톱 빌드
npm test            # 전체 테스트
npm run typecheck   # 타입 검사만
```

- SDK 실행기나 그 의존성을 바꾸면 `npm run runner:build`로 이미지를 다시 만듭니다.
- 앱 코드를 바꾸면 실행 중인 앱을 종료하고 다시 실행합니다.
- `dev`와 `main`에 push하면 CI(타입 검사, 빌드, 테스트)가 돕니다. 배포는 `dev`를 `main`에 합쳐서 합니다.
