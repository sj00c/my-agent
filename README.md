# My-bot

**내 PC에서 돌아가는 업무 에이전트.** 두레이 메일과 업무를 받아 회신 초안, 한글 보고서, 양식 작성본을 만들고, 밖으로 나가는 일은 모두 먼저 묻습니다.

[English](README.en.md) · [기술 문서](docs/TECHNICAL.md)

Claude(Claude Agent SDK)와 ChatGPT(Codex SDK) 구독 계정으로 동작하는 macOS·Windows 데스크톱 앱입니다. API 키가 필요 없고, 대화와 파일은 내 PC에만 남으며, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.

- [주요 기능](#주요-기능)
- [시작하기](#시작하기)
- [설치](#설치)
- [업데이트](#업데이트)
- [데이터 위치](#데이터-위치)
- [구조](#구조)
- [개발](#개발)
- [아직 없는 기능](#아직-없는-기능)

## 주요 기능

### 메일과 두레이 업무 처리

- 두레이 개인 API 토큰 하나로 업무·메신저·캘린더·위키·드라이브를 연결합니다.
- 나에게 배정된 업무, 댓글, 멘션, 메신저 메시지는 고른 봇에게 바로 전달됩니다.
- 요청 메일은 받는 즉시 처리합니다.
  - 회신·양식 작성·문서 작성·조사·참고 중 하나로 분류합니다.
  - 작업 전에 이전 요청, 지난 대화, 두레이 메일·업무에서 관련 작업을 찾습니다. 무엇을 할지는 받은 메일이 정합니다.
  - 결과는 첨부까지 붙인 회신 초안으로 두레이 **임시 보관함**에 저장합니다. 메일 처리 중에는 발송 도구가 아예 빠지고, 보내는 일은 사람이 합니다.
  - 요청마다 서류함 폴더(`받은 파일`, `결과물`, `요청.md`)에 기록을 남깁니다.
- 받은 파일을 드라이브에 올리거나 업무 댓글에 첨부합니다. 업무 수정·이동·템플릿 관리도 승인 후 합니다. 고치기 전 내용은 이 PC에 백업합니다.

> 새 메일 알림, 메일 읽기·임시 저장·발송·캡처, 메신저 기록·파일 받기, 통합 검색은 두레이 웹이 쓰는 비공식 경로입니다. 공식 API가 아닙니다.

### 한글 문서와 양식

- 보고서는 KIST 개조식 서식의 HWPX·HWP 두 파일로 만듭니다(`/report`, `/hwp`).
- 받은 hwp·hwpx·pptx·xlsx 양식은 새로 만들지 않습니다. 원본에서 바꿀 글자만 고치므로 글꼴, 칸, 병합, 테두리가 그대로입니다.
- 원본은 그대로 두고, 작성본을 `결과물/<이름>-작성.<확장자>`로 따로 저장합니다.

### 조사와 출처 확인

- **딥 서치**(`deep_search`): 정책·전략·최신 뉴스 질문을 맡습니다.
  - 국내(Google 뉴스, 정책브리핑)와 국외(Google 뉴스, Federal Register, 백악관) 출처를 봅니다.
  - 요청일과 전날에 나온 것만 최신순으로 고릅니다. 블로그와 커뮤니티는 뺍니다.
  - 기사와 보도자료가 인용한 공식 문서·첨부 PDF까지 따라갑니다.
- **출처 확인**(`/research`, `/verify`): 결과마다 정부·학술지·언론·블로그 같은 출처 유형을 붙입니다. 보고서에 넣기 전에 링크·인용·참고문헌이 실제로 있는지 확인합니다.
- **목표 고정**(`goal_set`, `goal_check`): 처음에 요청·결과물·수락 기준을 고정하고, 끝날 때 결과가 그 요청에 맞는지 점검합니다.

### 승인과 감사 기록

- 메일 발송, 일정 변경, 외부 전송, 호스트 명령은 실행 전에 확인 카드를 띄웁니다.
- 카드에서 받는 사람·제목·본문을 고치면, 고친 내용 그대로 실행하고 기록합니다.
- 입력이 정확히 같을 때 적용되는 `항상 허용`·`거부` 규칙을 만들 수 있습니다. 내가 적은 지침대로 대신 판단하는 자동 검토도 고를 수 있습니다.
- 모든 실행은 감사 기록에 남습니다.

### 격리와 비밀값

- 봇은 Docker 컨테이너에서 실행됩니다.
  - 작업 폴더는 읽기 전용입니다.
  - 셸은 네트워크가 없는 일회용 컨테이너에서 돕니다.
- 밖으로 보낼 수 있는 파일은 받은 원본과 봇이 만든 결과물뿐입니다.
- 웹 로그인, 결제 카드, 1Password 항목은 OS 보안 저장소(Keychain, Windows 자격 증명)에만 저장합니다. 봇은 이름이나 끝 네 자리 같은 표시용 정보만 봅니다.
- 봇마다 대화별 Chromium을 하나씩 가지며 로그인이 유지됩니다.
  - 화면을 실시간으로 보다가 직접 조작하고, 제어권을 다시 돌려줄 수 있습니다.
  - 시연을 녹화해 스킬로 가르칠 수 있습니다.

### 연결

| 서비스 | 하는 일 | 필요한 것 |
|---|---|---|
| 두레이 | 업무·메신저·캘린더·위키·드라이브, 메일 알림, 통합 검색 | 개인 API 토큰 |
| Google | Gmail·캘린더·드라이브, 여러 계정 | 내 Google Cloud OAuth 클라이언트 |
| 메일함 | 봇별 IMAP/SMTP 메일 | 앱 비밀번호 |
| GitHub | 저장소·이슈·PR, 이벤트로 루틴 실행 | GitHub 로그인(기기 코드) |
| Notion | 페이지 검색·읽기·작성 | Notion 로그인 |
| Obsidian | 볼트의 노트 검색·읽기·작성, 태그·속성 | 볼트 폴더 |
| kordoc | HWP·HWPX·PDF·Office 읽기·양식 채우기·비교 | 없음 |
| 이 PC의 MCP | `npx` 명령이나 로컬 MCP 서버 | 없음 |
| ego lite | 이미 로그인된 내 ego lite 브라우저 사용 | ego lite 앱 |
| 네이버 예약 | 매장·상품·빈 시간 조회, 빈자리 감시 | 없음 |
| 당근 | 키워드 매물 감시와 알림 | 없음 |
| 1Password | 항목을 승인 후 로그인·명령에 사용 | 1Password CLI·앱 |

연결은 플러그인 창에서 하거나 채팅으로 부탁하면 됩니다. `mcpServers` JSON 가져오기·내보내기와 `my-bot-plugin.json` 플러그인 패키지도 지원합니다.

### 자동화와 스킬

루틴은 cron, 간격, 1회, 웹훅, GitHub 이벤트로 실행되고 실행 이력을 남깁니다. 자주 하는 일은 스킬로 저장해 `/이름`으로 부르거나, 봇이 요청에 맞는 스킬을 스스로 고르게 할 수 있습니다.

| 스킬 | 하는 일 |
|---|---|
| `/report` | 요청 → 목표 고정 → 조사·검증 → 한글 보고서 |
| `/research` | 같은 절차로 채팅에 답변만 |
| `/verify` | 링크·인용·참고문헌이 실제로 있는지 확인 |
| `/hwp` | 내용을 한글 파일로 |
| `/dooray` | 두레이 통합 검색 |
| `/mail` | 두레이 요청 메일 처리 |

### 봇과 지난 대화

- 봇마다 이름, 모델, 기억, 참고 자료, 쓰는 기능 묶음을 따로 둡니다.
- 템플릿으로 봇을 바로 만들 수 있습니다. 봇 2~6개를 한 대화에 모으고 `@봇`으로 일을 넘깁니다.
- 지난 대화를 색인해 봇이 예전 작업을 찾아 씁니다.
  - 색인 대상: Claude Code, Codex, GJC, OMP, Claude 데스크톱(Cowork)
  - claude.ai는 공식 데이터 내보내기 파일을 올려서 가져옵니다.
- `~/.claude`·`~/.codex`·`~/.gjc`·`~/.omp`의 지침·스킬·메모리는 읽기 전용으로 봅니다. 인증 정보와 캐시는 제외합니다.
- 메시지의 `…` 메뉴를 열면 보낸 날짜와 시각이 나옵니다. 오류 메시지는 같은 메뉴에서 이 앱의 GitHub 저장소에 이슈로 등록합니다.
  - 보낼 내용(오류 문구, 발생 시각, 직전 도구 이름, 앱 버전)을 먼저 보여 주고, 확인한 뒤에만 올립니다. 대화 내용과 파일은 넣지 않습니다.
  - 같은 오류의 열린 이슈가 있으면 새로 만들지 않고 그 이슈에 댓글로 붙입니다.
  - GitHub CLI(`gh auth login`)나 git의 GitHub 로그인이 있어야 합니다.

### 데스크톱

- 대화를 바탕화면에 고정해 작은 창으로 쓸 수 있습니다. 단축키로 화면 가운데에 빠른 입력창을 부릅니다.
- 승인 대기와 새 답장은 OS 알림과 Dock 배지로 알려 줍니다.
- 파일 끌어다 놓기와 화면 캡처 첨부를 지원합니다.
- 로컬 whisper 받아쓰기와 답변 낭독을 지원합니다.
- 단축키: ⌘/Ctrl+1…9로 봇을 전환하고, ⌘/Ctrl +/−/0으로 확대·축소합니다.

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

**PowerShell**에서 실행합니다(cmd 아님). 빌드 전에 My-bot을 트레이까지 완전히 종료하세요. 켜져 있으면 `dist`의 파일이 잠깁니다.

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

소스 체크아웃은 자기 브랜치를 따라갑니다.

| 체크아웃 | 따라가는 브랜치 | 용도 |
|---|---|---|
| `main` | `origin/main` | 배포 채널 |
| `dev` | `origin/dev` | 개발 |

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
- 직접 옮기거나 복구하는 방법은 [기술 문서](docs/TECHNICAL.md)의 "동작 및 저장"을 보세요.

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

앱은 로컬 서버를 띄우고 UI가 그 서버에 붙습니다. 봇의 한 턴은 `runner` 컨테이너에서 SDK로 실행됩니다. 도구 호출은 서버의 브로커를 거쳐 승인 규칙을 적용한 뒤 실행됩니다. 자세한 설계와 검증 범위는 [docs/TECHNICAL.md](docs/TECHNICAL.md)에 있습니다.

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

## 아직 없는 기능

- 은행·금융 계좌 연결
- 회의 참석
- 설치 프로그램(MSI)과 코드 서명
- 다른 PC로 복사한 Windows 앱의 자동 업데이트
