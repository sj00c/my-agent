# My-bot 설치와 개발

[README](../README.md) · [English](INSTALL.en.md) · [기술 문서](TECHNICAL.md)

보통은 [README의 한 줄 설치](../README.md#설치)를 쓰면 됩니다. 이 문서는 그 설치가 하는 일을 손으로 하는 방법과 개발용 명령을 적습니다.

## 시작하기

macOS 기준입니다. Windows는 [설치](#windows)를 보세요.

**필요한 것:**

- Git과 Xcode 명령줄 도구(`xcode-select --install`)
- Node.js 24.11 이상
- 실행 중인 Docker Desktop
- [python.org](https://www.python.org/downloads/)의 Python 3.10 이상: 한글·PowerPoint·Excel 문서 기능에 씁니다. 패키지는 앱의 설정 › 시스템 › 시스템 상태에서 설치합니다. macOS 기본 Python(3.9)과 Homebrew Python에는 설치되지 않습니다.

```sh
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

**2. 빌드와 실행** (새 PowerShell에서)

```powershell
git clone -b main https://github.com/sj00c/my-agent.git $HOME\my-agent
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
- WSL이나 Docker Desktop이 없으면 앱의 설정 › 시스템 › 시스템 상태 › **한 번에 준비**로 설치합니다. 둘 다 없으면 WSL 설치 → 재시작 → 한 번 더 눌러 Docker Desktop 설치 → 재시작 순서입니다(관리자 확인 두 번).
- 복사한 폴더는 체크아웃이 없어 앱 안에서 업데이트하지 못합니다. 새 폴더로 바꿔야 합니다.

### 문제 해결

| 증상 | 해결 |
|---|---|
| 다시 열 때 `ERR_CONNECTION_REFUSED (-102)` | 진행 중인 작업이 중단돼도 괜찮을 때 **앱 다시 시작**을 누릅니다. 버튼이 없는 버전은 트레이에서 **My-bot 종료** 후 다시 엽니다. |
| `deb.debian.org`가 막힌 네트워크에서 이미지 빌드 실패 | `AGENT_DESK_APT_MIRROR=ftp.kr.debian.org`처럼 미러를 지정 |
| Docker Desktop이 WSL 업데이트를 요구 | `wsl --update` 후 Docker Desktop 재시작 |
| `.git`이 없는 폴더(복사본)라 업데이트 불가 | 새로 클론 |

## 업데이트

`main` 체크아웃만 `origin/main`(배포 채널)을 따라갑니다. `dev`나 다른 브랜치 체크아웃은 개발용이라 원격을 받지 않고, 자기 소스로 다시 빌드하는 것만 제안합니다. dev에 푸시해도 업데이트 알림은 뜨지 않고, main에 올려야 배포됩니다.

배포 키로 서명되고 CI를 통과한 새 커밋이 있으면 머리글에 업데이트 아이콘이 뜹니다. **업데이트** 버튼을 누르면 받기·빌드·재시작까지 진행합니다(봇이 작업 중이면 끝날 때까지 기다렸다가 이어서). 새 커밋이 있는데 이 PC에서 받을 수 없으면 같은 자리에 **업데이트 보류**가 뜨고, 마우스를 올리면 이유가 나옵니다.

Windows 설치 앱은 `source.json`의 기준 커밋과 `%LOCALAPPDATA%\My-bot\updates\main`의 별도 저장소로 배포를 추적합니다. 개발 폴더의 현재 브랜치와 무관합니다.
`dev`에서 패키징할 때는 개발 이력과 파일 구성이 일치하는 가장 최근 `main` 릴리즈를 기준으로 삼습니다. 해당 릴리즈 이후의 개발 변경만으로는 앱에 업데이트가 뜨지 않습니다. 새 버전은 같은 GitHub Actions 검사 묶음에서 Linux(`check`)와 Windows(`check-windows`)가 모두 성공해야 설치할 수 있습니다. 누락·취소·건너뛴 검사는 성공으로 인정하지 않습니다.

**초기 설치본 복구**: 작업 중인 봇이 끝난 뒤 원래 설치한 Windows 계정의 일반 PowerShell에서 [설치 명령](../README.md#업데이트)을 다시 실행하세요. 기존에 수정한 파일이나 독자적인 커밋이 있으면 덮어쓰지 않습니다. `git status`로 확인하고 작업을 별도 보존하세요. 대화·설정 데이터 폴더와 서류함은 삭제하지 마세요.

- 설치기는 같은 계정·세션의 표준 설치 경로에 있는 앱과 확인된 서버만 종료합니다. 종료 직후 4318 해제를 잠시 기다리고, 계속 점유 중이면 중단합니다. `Get-NetTCPConnection -LocalPort 4318 -State Listen`의 현재 `OwningProcess`를 작업 관리자에서 확인하세요. 상대 경로로 실행한 `node dist/server.js`는 해당 터미널에서 직접 종료하세요.
- 소스와 설치된 번들의 지문, 필수 파일을 확인합니다. 일치하면 빌드와 패키지 설치를 생략하고 실행 중인 앱을 닫지 않습니다. 이전에 다운로드만 끝난 경우에는 빌드를 계속합니다.
- Electron은 Windows용 ZIP 하나만 사용합니다. 캐시도 고정된 체크섬으로 검증합니다. 다운로드가 90초간 진행되지 않거나 총 30분을 넘으면 GitHub Releases 접근과 프록시를 확인한 뒤 다시 실행하세요.
- 설치 스크립트의 상세 출력을 보려면 `$env:MYBOT_VERBOSE = '1'`, 같은 버전을 강제로 다시 빌드하려면 `$env:MYBOT_REPAIR = '1'`을 설정한 뒤 설치 명령을 실행하세요. 설정은 해당 PowerShell 창을 닫으면 해제됩니다.
- 새 패키지를 먼저 검증하고 기존 앱과 교체합니다. 파일 잠금 오류가 나면 설치 폴더를 열어 둔 탐색기·터미널을 닫고 재시도하세요. 앱과 `.install-backup` 폴더가 모두 남아 있다면 백업을 확인해 별도 위치로 옮긴 뒤 다시 실행하세요.
- 재부팅이 필요 없는 경우 새 앱이 서버 인증과 데이터 경로 확인을 마친 뒤 설치기가 앱 버전과 실제 포트 소유 PID를 확인합니다. 데이터 이동 중 검증 시간이 초과되면 이동이 끝날 때까지 기다리세요.

**앱 안에서 업데이트할 때**
- 대부분의 업데이트는 앱 파일(`resources\app`의 빌드 결과·서버 자료·이미지 빌드 재료)만 바꾸고 재시작합니다. Electron·패키지·Python은 그대로 둡니다.
- Electron, 패키지(`package-lock.json`), 번들 Python, 패키징 스크립트, 아이콘 중 하나가 바뀐 업데이트는 새 폴더로 통째로 바꿉니다. 바꾸다 실패하면 이전 앱을 다시 켜고 이유를 창으로 알려 줍니다(기록: `%APPDATA%\My-bot\data\desktop\update.log`).
- 통째로 바꾸는 일은 PowerShell 도우미가 앱이 종료된 뒤에 합니다. 스크립트 파일이 아니라 명령으로 실행되어 그룹 정책의 실행 정책에 막히지 않습니다. 도우미가 뜨지 못하면 앱과 서버를 그대로 둔 채 이유를 창으로 알려 주고 `update.log`에 남깁니다.
- 업데이트 도우미를 고친 릴리즈(2026년 12월) 전에 설치한 Windows 앱은 도우미를 띄우지 못해 업데이트마다 "업데이트 도우미(PowerShell) 실행 실패 … (종료 코드 0)"로 멈춥니다. 트레이에서 My-bot을 종료하고 설치 한 줄을 한 번 다시 실행하면 그다음부터는 앱 안에서 업데이트됩니다.
- 봇 이미지(Dockerfile)가 바뀐 업데이트 뒤에는 `npm run desktop:package:win:full`을 직접 한 번 실행해야 합니다.

## 데이터 위치

| | macOS | Windows |
|---|---|---|
| 서류함 (요청별 받은 파일·결과물·기록) | `~/Documents/My-bot` | `문서\My-bot` |
| 앱 데이터 (대화·봇 작업 폴더·설정) | `~/Library/Application Support/My-bot/data` | `%APPDATA%\My-bot\data` |
| 비밀값 | Keychain | Windows 자격 증명 |

- 브라우저 로그인과 내려받은 파일은 봇별 Docker 볼륨에 남습니다. 트레이로 최소화하면 서버는 계속 실행됩니다. 완전히 종료하면 브라우저 탭을 저장하고 컨테이너를 종료합니다. 유휴 상태에서는 10분 이후 2분마다 확인하며 활성 탭만 저장합니다.
- **설정 → 시스템 상태 → 저장 공간 검사**에서 현재 봇에 연결되지 않고 컨테이너가 참조하지 않는 이 설치의 볼륨과 디스크 사용량을 확인합니다. DB를 복원했다면 이전 로그인·파일이 필요할 수 있습니다. 선택 후 영구 삭제를 확인한 것만 정리하세요. 참조 수 0만 보고 일괄 삭제하면 휴면 봇의 데이터도 사라집니다.
- Docker에서 `mybot.role`은 역할, `mybot.trigger`는 실행 계기입니다. 봇별 `mybot.lane`은 검사 결과의 라벨 대조 목록에서 찾습니다. Docker 조회가 실패해 봇 삭제가 중단되면 Docker Desktop을 복구한 뒤 다시 시도하세요.
- 서류함은 요청마다 `YYYY-MM/MM-DD 제목/` 폴더를 만듭니다. 봇을 지워도 서류함은 남습니다.
- **결과물 폴더**는 일반 대화의 `output/날짜/`를 모아 둔 위치입니다. 요청별 파일은 **서류함**에서 봇이나 제목으로 찾으세요. Finder·탐색기 열기는 파일을 새로 받는 동작이 아닙니다.
- **받은 요청 → 수신 설정**에서 채널을 끄면 이후 전달을 중단합니다. 기존 기록은 남습니다. 목록의 **완료**는 해당 메시지만 정리하며 외부 서비스에 회신하거나 업무를 닫지 않습니다.
- **받은 요청 → 첨부파일 자동 저장**은 기본적으로 꺼져 있습니다. 켜면 받은 요청 봇이 두레이 메일·Gmail·기타 메일을 한 건씩 읽을 때 첨부파일을 저장합니다. 전체 사서함이나 메신저를 일괄 다운로드하지 않습니다. 꺼도 봇이 작업에 필요한 파일을 별도로 저장할 수 있습니다.
- 예전 저장소 안의 `.agent-desk` 폴더는 처음 시작할 때 앱 데이터로 옮겨집니다.
- 직접 옮기거나 복구하는 방법은 [기술 문서](TECHNICAL.md)의 "동작 및 저장"을 보세요.

## 구조

```text
desktop/   Electron 앱: 창, 바탕화면 패널, 알림, 단축키, 업데이트, 로컬 서버 수명주기
web/       React UI: 채팅, 플러그인·설정 패널, 승인 카드
server/    로컬 서버(127.0.0.1:4318): SQLite, 실행 대기열, 승인·도구 브로커,
           MCP 연결, 두레이·Gmail, 자동화, 서류함
runner/    봇 실행 이미지: Claude Agent SDK·Codex SDK 스트림 어댑터, 턴 전용 MCP 브리지
computer/  봇 브라우저 이미지(Chromium)와 인증 CDP 중계
shared/    서버·실행기·UI가 함께 쓰는 타입과 계약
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
