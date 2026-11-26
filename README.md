<p align="center">
  <img src="web/public/my-bot.png" alt="" width="96">
</p>

<h1 align="center">My-bot</h1>

<p align="center"><a href="#한국어">한국어</a> · <a href="#english">English</a></p>

<p align="center">
  <img src="docs/images/hero.png" alt="My-bot" width="440">
</p>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/approval.jpg" alt="Approval" width="100%"></td>
    <td width="50%" align="center"><img src="docs/images/quickbar.png" alt="Quick input" width="100%"><br><br><img src="docs/images/bear.png" alt="Desktop launcher" width="45%"></td>
  </tr>
</table>

<br>

## 한국어

내 PC에서 돌아가는 업무 비서입니다. 두레이 메일과 업무를 받아 회신 초안, 한글 보고서, 양식 작성본을 만들고, 밖으로 나가는 일은 모두 먼저 묻습니다.

| 영역 | 내용 |
|---|---|
| **두레이 · 메일** | 업무·메신저·메일 알림을 받아 분류하고 초안 작성 |
| **문서** | KIST 개조식 한글 보고서, 한글·PowerPoint·Excel 양식 채우기 |
| **조사** | 정책·최신 뉴스 딥 서치, 웹 검색, 출처 실존 확인, 요청 목표 고정 |
| **승인** | 메일 발송·일정 변경·외부 전송 전 확인 카드 |
| **브라우저** | 봇 전용 Chromium, ego lite 브라우저, 이 Mac 앱 제어 |
| **연결** | Google, 메일함, MCP 카탈로그, 네이버 예약, 당근 |
| **데스크톱** | 바탕화면 곰 런처, 빠른 입력창, 알림 |

### 두레이를 대신 읽습니다

두레이 개인 API 토큰 하나로 업무·메신저·캘린더·위키를 연결합니다. 나에게 배정된 새 업무, 댓글, 멘션, 메신저 메시지가 오면 고른 봇에게 바로 전달되고, 새 메일은 한 통마다 회신·양식 작성·문서 작성·조사·참고 중 하나로 분류되어 초안까지 만들어집니다. 메일·메신저로 받은 파일은 내려받아 두레이 드라이브 폴더에 올리거나 업무 댓글에 첨부하고, 업무 제목·본문, 내가 쓴 댓글과 첨부를 고치거나 지우고, 상위 업무 지정·다른 프로젝트로 이동·업무 템플릿 관리도 합니다(공식 API, 승인 후). 바꾸기 전 내용은 첨부 파일까지 이 컴퓨터에 백업하고, 업무 자체는 지우지 않습니다. 메일은 받은 파일이나 드라이브 파일까지 붙여 항상 두레이 임시 보관함에 먼저 저장하고, 보내라고 하면 그 임시 메일을 승인 카드에서 확인한 뒤 그대로 보냅니다(두레이는 IMAP/SMTP가 없어 웹 로그인으로 보냄, 승인 메일·암호화가 필요한 메일은 임시 보관함에 남겨 직접 마무리). 메일 한 통을 이미지로 캡처해 업무 댓글에 첨부할 수도 있습니다. 메일·업무·위키·드라이브는 통합 검색(`/dooray`)으로 한 번에 찾고, 알림은 업무·메신저·메일별로 켜고 끕니다. 확인되지 않은 내용은 `[확인 필요]`로 남깁니다.

> 새 메일 알림, 메일 읽기·임시 저장·보내기·캡처, 메신저 대화·파일 받기, 통합 검색은 두레이 웹이 쓰는 비공식 경로입니다.

### 한글 보고서와 양식을 원본 서식 그대로

보고서는 KIST 개조식 서식으로 HWPX와 HWP 두 파일을 만듭니다(`/report`, `/hwp`). 메일로 받은 hwp·hwpx·pptx·xlsx 양식은 새로 만들지 않고 원본에서 바꿀 글자만 고쳐 채우므로 글꼴, 칸, 병합, 테두리가 그대로입니다. 원본은 건드리지 않고 작성본은 `결과물/<이름>-작성.<확장자>`로 따로 저장합니다.

### 확인한 출처만 씁니다

정책·전략·최신 뉴스는 딥 서치(`deep_search`)가 맡습니다. 국내(Google 뉴스, 정책브리핑 보도자료)와 국외(Google 뉴스, Federal Register, 백악관) 날짜순 출처에서 요청일과 전날에 나온 것만 골라 최신순으로 발행처와 함께 보여 주고, 블로그·커뮤니티는 뺍니다. 상위 기사와 보도자료를 열어 그 안의 원문(공식 문서, 첨부 PDF)까지 따라갑니다. 그 밖의 웹 검색은 봇이 쓰는 Claude·ChatGPT 계정의 검색을 먼저 씁니다. 결과마다 정부·학술지·언론·블로그 같은 출처 유형을 붙이고, 보고서에 넣기 전에 링크·인용·참고문헌이 실제로 있는지 확인합니다(`/research`, `/verify`). 목표 고정(`goal_set`·`goal_check`)은 요청·결과물·수락 기준을 처음에 고정하고 끝날 때 결과가 그 요청에 맞는지 점검합니다.

### 보내기 전에 묻습니다

메일 발송, 일정 변경, 외부 전송, 호스트 명령은 실행 전에 확인 카드가 뜹니다. 카드에서 받는 사람·제목·본문을 고친 뒤 허용하면 고친 내용만 실행되고 기록됩니다. 같은 입력을 매번 허용하려면 `항상 허용`, 막으려면 `거부` 규칙을 만들고, 선택형 자동 검토가 내가 적은 지침대로 대신 판단하게 할 수도 있습니다. 모든 실행은 감사 기록에 남습니다.

### 봇마다 자기 브라우저

봇은 대화마다 Docker 안의 Chromium을 하나씩 가지며 로그인이 유지됩니다. 화면을 실시간으로 보고, 직접 조작하다가 제어권을 돌려주고, 시연을 녹화해 스킬로 가르칠 수 있습니다. 내 ego lite 브라우저(이미 로그인된 쿠팡·네이버 등)를 쓰게 하거나, 허용한 macOS 앱 하나의 창만 조작하게 할 수도 있습니다.

### 비밀값은 봇에게 보이지 않습니다

회사 SSO 같은 웹 로그인, 결제 카드, 1Password 항목은 운영체제 보안 저장소(Keychain·Windows 자격 증명)에만 저장됩니다. 봇은 이름과 끝 네 자리 같은 표시용 정보만 보고, 실제 값은 승인 후 브라우저 입력란에 직접 들어갑니다.

### Claude와 ChatGPT 계정 그대로

API 키 없이 공식 CLI의 OAuth 로그인을 씁니다.

| 제공자 | 모델 |
|---|---|
| Claude (Claude Agent SDK) | `sonnet`, `opus`, `haiku` 또는 직접 입력 |
| ChatGPT (Codex SDK) | 로컬 Codex 모델 목록 또는 자동 |

대화 중에도 다음 메시지부터 쓸 모델을 바꿀 수 있고, 봇 설정의 `모델 기억 새로 시작`으로 대화 화면은 둔 채 새 세션을 엽니다.

### 서비스 연결

| 서비스 | 하는 일 | 필요한 것 |
|---|---|---|
| **두레이** | 업무·메신저·캘린더·위키·드라이브, 파일 올리기, 메일 알림, 통합 검색 | 개인 API 토큰 |
| **Google** | Gmail·캘린더·드라이브, 여러 계정 | 내 Google Cloud OAuth 클라이언트 |
| **메일함** | 봇별 IMAP/SMTP 메일 읽기·발송 | 앱 비밀번호 |
| **MCP 카탈로그** | GitHub, Notion, Atlassian, Sentry 등 | 서비스별 로그인 |
| **이 Mac의 MCP** | `npx` 명령이나 로컬 서버를 MCP로 연결(kordoc 등) | 없음 |
| **ego lite** | 내 ego lite 브라우저 사용 | ego lite 앱 |
| **네이버 예약** | 매장·상품·빈 시간 조회, iCal 일정과 맞추기, 빈자리 감시 | 없음 |
| **당근** | 키워드 매물 감시와 알림, 검색 미리보기 | 없음 |
| **1Password** | 항목을 승인 후 로그인·명령에 사용 | 1Password CLI·앱 |
| **GitHub 이벤트** | 이슈·PR 이벤트로 루틴 실행 | 계정 연결 |

연결은 플러그인 창의 버튼으로 하거나 채팅으로 부탁해도 됩니다("야 ego-lite MCP 추가해줘"). `mcpServers` JSON 가져오기·내보내기와 `my-bot-plugin.json` 플러그인 패키지도 지원합니다.

### 정해진 시간에 알아서

루틴은 cron, 간격, 1회, 웹훅, GitHub 이벤트로 실행되고 실행 이력이 남습니다. 자주 하는 일은 스킬로 저장해 `/이름`으로 부르거나, 봇이 요청에 맞는 스킬을 스스로 고릅니다.

```text
/report    요청 → 목표 고정 → 조사·검증 → 한글 보고서
/research  같은 절차로 채팅 답변만
/verify    링크·인용·참고문헌 실존 확인
/hwp       내용을 한글 파일로
/dooray    두레이 통합 검색
/mail      두레이 요청 메일 처리
```

### 역할별 봇과 그룹 대화

봇마다 이름, 아바타, 모델, 기억, 참고 자료, 쓰는 기능 묶음을 따로 둡니다. 템플릿 갤러리(기본 6개)로 봇을 바로 만들고, 2~6개 봇을 한 대화에 모아 `@봇`으로 일을 넘깁니다. 지난 Claude Code·Codex·GJC·OMP 대화도 색인해, 봇이 예전 작업 단계와 진행 요약은 물론 `~/.claude`·`~/.codex`·`~/.gjc`·`~/.omp`의 지침·규칙·스킬·메모리·설정까지 읽기 전용으로 봅니다(인증 정보·캐시 제외).

### 바탕화면에서 바로

대화를 바탕화면에 고정하면 곰 런처가 뜹니다. 곰을 누르면 작은 대화 창이 열리고, 단축키로 화면 가운데에 빠른 입력창을 부릅니다. 승인 대기와 새 답장은 곰 귀의 표시, OS 알림, Dock 배지로 알려 줍니다. 파일은 끌어다 놓고, 화면 캡처는 바로 첨부합니다. 음성은 로컬 whisper 받아쓰기와 답변 낭독을 지원합니다.

### 모든 것은 내 PC에

대화와 파일은 PC에만 저장됩니다. 요청마다 서류함에 `받은 파일`·`결과물`·`요청.md` 폴더가 생기고, 봇을 지워도 남습니다. 봇은 PC와 분리된 Docker 컨테이너에서 실행되며 작업 폴더는 읽기 전용이고, 셸은 네트워크 없는 일회용 컨테이너에서 돕니다. 밖으로 보낼 수 있는 파일은 받은 원본과 봇이 만든 결과물뿐입니다.

### 아직 없는 기능

은행·금융 계좌 연결, 배포판 자동 업데이트(소스 체크아웃은 자기 브랜치를 따라갑니다: `main` 체크아웃은 `origin/main`(배포 채널, dev를 main에 합쳐야 받음), 개발용 `dev` 체크아웃은 `origin/dev`. CI를 통과한 커밋을 머리글 아이콘으로 알려 주고 받아서 빌드·재시작합니다), 회의 참석.

### 설치

저장소에는 Windows·macOS 코드가 모두 들어 있습니다(약 6MB). `npm ci`와 빌드는 실행한 OS용 파일만 설치하고 만듭니다.

| | Windows | macOS |
|---|---|---|
| 빌드 결과 | `dist\native\My-bot-win32-x64` 폴더 앱 (Python·봇 이미지 포함) | `dist/native/My-bot-darwin-<arch>/My-bot.app` |
| 실행 조건 | 폴더만 있으면 실행 (Node.js·Python 불필요) | 저장소 폴더와 Node.js 필요 |

#### Windows (빈 PC부터)

**PowerShell**에서 실행합니다(cmd 아님). 먼저 My-bot을 트레이까지 완전히 종료하세요. 켜져 있으면 `dist` 파일이 잠깁니다. `.git`이 없는 폴더(복사하거나 내려받은 빌드)는 그 자리에서 업데이트할 수 없으니 새로 클론합니다.

```powershell
# 1) npm.ps1·서명된 모듈 실행 허용 (새 Windows는 스크립트를 전부 막음)
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force

# 2) winget — `winget --version`이 실패할 때만 (Microsoft 공식 복구 방법)
Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
Repair-WinGetPackageManager -Latest -Force

# 3) 빌드 도구와 Docker (Docker Desktop·WSL은 관리자 확인 창에서 "예")
$w = '--accept-package-agreements', '--accept-source-agreements'
winget install -e --id Git.Git @w
winget install -e --id OpenJS.NodeJS.LTS @w
winget install -e --id Python.Python.3.12 @w
wsl --install --no-distribution
winget install -e --id Docker.DockerDesktop @w
```

Windows를 다시 시작하고 Docker Desktop을 한 번 켜서 약관에 동의한 뒤, 새 PowerShell에서:

```powershell
# 비공개 저장소라 git clone 때 GitHub 로그인 창이 뜸
git clone -b main https://github.com/sj00c/my-agent.git $HOME\my-agent
cd $HOME\my-agent
# 빌드용 Python을 경로로 지정: Windows의 `python` 스토어 별칭이 새로 깐 Python을 가릴 수 있음.
# 사용자 환경 변수로도 저장해 앱 안 업데이트가 같은 Python을 씀
$env:MYBOT_BUILD_PYTHON = py -3.12 -c "import sys; print(sys.executable)"
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $env:MYBOT_BUILD_PYTHON, 'User')
# deb.debian.org가 막힌 네트워크: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

이후 업데이트는 앱 안에서 합니다. 이 PC에서 만든 앱은 만든 폴더(`source.json`)를 기억해서, 머리글 업데이트 아이콘이 CI를 통과한 커밋을 받아(`gh` 없이 git의 GitHub 로그인 사용) 빌드하고 앱 폴더를 다시 만듭니다. **재시작하여 업데이트**를 누르면 앱이 종료된 뒤 새 폴더로 바뀌고 다시 켜집니다. `package-lock.json`이 바뀌면 `npm ci`도 함께 하고, 고정된 Python 패키지가 그대로면 번들 Python과 불러온 봇 이미지는 다시 만들지 않고 옮겨 씁니다. 실패하면 이전 앱으로 되돌려 켜고 `%APPDATA%\My-bot\data\desktop\update.log`에 이유를 남깁니다. 봇 이미지(Dockerfile)가 바뀐 업데이트는 `npm run desktop:package:win:full`을 직접 실행합니다.

- 처음 실행하면 Docker Desktop 시작과 봇 이미지 불러오기를 앱이 자동으로 진행합니다. Claude·ChatGPT 로그인(구독 OAuth)은 앱에 들어 있는 공식 Claude Code·Codex CLI로 하므로 따로 설치할 것이 없습니다(설치돼 있으면 그것을 씁니다).
- 이후 Claude 또는 ChatGPT 계정으로 로그인합니다.

다른 PC에 배포할 때는 `dist\native\My-bot-win32-x64` 폴더를 복사해 `My-bot.exe`를 실행합니다. 받는 PC에는 Git, Node.js, Python이 필요 없습니다. 대신 그 PC에는 소스가 없으므로 앱 안 업데이트가 되지 않고, 새 폴더로 바꿔 줘야 합니다. WSL이나 Docker Desktop이 없으면 앱의 설정 › 준비 상태 › 한 번에 준비로 설치합니다(관리자 확인 1회, 재부팅 1회).

```powershell
# 한 번에 준비와 같은 명령
wsl --install --no-distribution
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
```

Docker Desktop이 WSL 업데이트를 요구하면 `wsl --update`를 실행한 뒤 Docker Desktop을 다시 시작합니다.

#### macOS

필요: Git, Node.js 22.18+, Docker Desktop(실행 중)

```sh
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```

### 데이터 위치

- **서류함** `~/Documents/My-bot`(Windows `문서\My-bot`): 요청마다 `YYYY-MM/MM-DD 제목/` 폴더가 생기고 그 안에 `받은 파일`·`결과물`·`요청.md`가 쌓입니다. 앱만 쓰는 폴더이며, 봇을 지워도 남습니다. 문서 폴더가 iCloud에 있으면 파일이 내려받아질 때까지 잠시 기다릴 수 있습니다. 처음 실행할 때 macOS가 문서 폴더 접근을 물으면 허용하세요.
- **앱 데이터** `~/Library/Application Support/My-bot/data`(Windows `%APPDATA%\My-bot\data`): 대화·봇 작업 폴더·설정. 예전 저장소 안 `.agent-desk`는 처음 시작할 때 자동으로 옮겨지고 `.agent-desk.migrated-<시각>`으로 남습니다.
- **복구**: 앱을 끄고 `npx tsx server/storage-migration-cli.ts --legacy <.agent-desk> --data <앱 데이터> --cabinet <서류함> --dry-run`으로 옮기기를 미리 확인합니다. 자세한 내용은 [docs/TECHNICAL.md](docs/TECHNICAL.md)의 "동작 및 저장".

<br>

## English

A work assistant that runs on your own PC. It takes Dooray mail and tasks and turns them into reply drafts, Hangul reports and filled forms, and asks before anything leaves the machine.

| Area | What it does |
|---|---|
| **Dooray · Mail** | Receives task, messenger and mail alerts, sorts them, drafts the result |
| **Documents** | KIST-style Hangul reports; fills Hangul, PowerPoint and Excel forms |
| **Research** | Policy and latest-news deep search, web search, source existence checks, goal lock |
| **Approval** | Confirmation card before mail, schedule changes or external transfers |
| **Browser** | Per-bot Chromium, ego lite browser, macOS app control |
| **Connections** | Google, inboxes, MCP catalog, Naver Booking, Daangn |
| **Desktop** | Desktop bear launcher, quick input bar, notifications |

### Reads Dooray for you

One personal Dooray API token connects tasks, messenger, calendar and wiki. New tasks assigned to you, comments, mentions and messenger messages go straight to a chosen bot, and each new mail is sorted into reply, form, document, research or reference with a draft attached. Files received by mail or messenger can be downloaded and uploaded to a Dooray drive folder or attached to a task comment, task subjects, bodies and your own comments and attachments can be edited or deleted, tasks can be nested or moved to another project, and task templates can be managed (official API, after approval). The previous version, files included, is backed up on this computer first, and tasks themselves are never deleted. Mail, with received or Drive files attached, is always saved to the Dooray drafts folder first; when you ask, that draft is sent unchanged after the approval card (Dooray has no IMAP/SMTP, so it goes through the web login; approval or encrypted mails stay in drafts for you to finish). A mail can also be captured as an image and attached to a task comment. Unified search (`/dooray`) finds mail, tasks, wiki and drive in one go, and alerts can be turned on or off for tasks, messenger and mail separately. Anything not verified is left as `[확인 필요]`.

> New-mail alerts, mail reading, drafts, sending and capture, messenger history and file downloads, and unified search use the routes the Dooray web app uses; they are not an official API.

### Hangul reports and forms in their original layout

Reports come out in the KIST bullet style as both HWPX and HWP (`/report`, `/hwp`). Received hwp, hwpx, pptx and xlsx forms are not rebuilt: only the text that changes is replaced in the original, so fonts, cells, merges and borders stay the same. The original is untouched and the filled copy is saved as `결과물/<name>-작성.<ext>`.

### Cites only what it checked

Policy, strategy and latest-news questions go to deep search (`deep_search`). It reads date-ordered domestic (Google News, 정책브리핑 press releases) and foreign (Google News, Federal Register, White House) sources, keeps only items published on the request day or the day before, lists them newest first with their publisher, drops blogs and communities, and follows the top articles and releases to the documents they cite (official pages, attached PDFs). Other web search goes through the bot's own Claude or ChatGPT account first. Each result gets a source type (government, journal, press, blog), and links, quotes and references are checked for existence before they go into a report (`/research`, `/verify`). Goal lock (`goal_set`, `goal_check`) fixes the request, deliverable and acceptance criteria up front and checks the result against them at the end.

### Asks before sending

Sending mail, changing schedules, external transfers and host commands show a confirmation card first. Edit the recipients, subject or body on the card and only the edited input runs and is logged. Make an `always allow` or `deny` rule for an exact input, or let the optional auto review decide by the guidance you wrote. Every action goes to the audit log.

### A browser per bot

Each conversation gets its own Chromium in Docker with logins kept. Watch it live, take control and hand it back, or record a demonstration to teach a skill. The bot can also use your ego lite browser (sites you are already logged in to) or the window of one allowed macOS app.

### Secrets the bot never sees

Web logins such as company SSO, payment cards and 1Password items live only in the OS secure store (Keychain, Windows Credential Manager). The bot sees display hints like a name or the last four digits; the real value is typed into the browser field after approval.

### Your Claude and ChatGPT accounts

Sign-in uses the official CLIs' OAuth, no API keys.

| Provider | Models |
|---|---|
| Claude (Claude Agent SDK) | `sonnet`, `opus`, `haiku` or a typed ID |
| ChatGPT (Codex SDK) | Local Codex model list or automatic |

Change the model for the next message mid-conversation, or use `fresh model memory` in bot settings to start a new session while keeping the chat on screen.

### Connections

| Service | What it does | Needs |
|---|---|---|
| **Dooray** | Tasks, messenger, calendar, wiki, drive, file uploads, mail alerts, unified search | Personal API token |
| **Google** | Gmail, Calendar, Drive, several accounts | Your own Google Cloud OAuth client |
| **Inboxes** | Per-bot IMAP/SMTP read and send | App password |
| **MCP catalog** | GitHub, Notion, Atlassian, Sentry and more | Each service's sign-in |
| **MCP on this Mac** | `npx` commands or local servers as MCP (kordoc etc.) | Nothing |
| **ego lite** | Use your ego lite browser | ego lite app |
| **Naver Booking** | Shops, products, open slots, iCal matching, slot watches | Nothing |
| **Daangn** | Keyword listing watches and alerts, search preview | Nothing |
| **1Password** | Use items for logins and commands after approval | 1Password CLI and app |
| **GitHub events** | Run routines on issue and PR events | Account connection |

Connect from the Plugins window or just ask in chat ("add the ego-lite MCP"). `mcpServers` JSON import/export and `my-bot-plugin.json` plugin packages are supported.

### Runs on schedule

Routines run on cron, interval, one-off, webhook, or GitHub events, with run history. Save repeated work as a skill and call it with `/name`, or let the bot pick the matching skill itself.

```text
/report    request → goal lock → research and checks → Hangul report
/research  same steps, answer in chat only
/verify    check links, quotes and references exist
/hwp       turn content into a Hangul file
/dooray    Dooray unified search
/mail      handle a Dooray request mail
```

### Bots per role, group chat

Each bot has its own name, avatar, model, memory, reference material and feature groups. Create bots from the template gallery (6 bundled), put 2–6 bots in one conversation and hand work over with `@bot`. Past Claude Code, Codex, GJC and OMP sessions can be indexed too, so a bot can read past tool steps and progress summaries, and browse the instructions, rules, skills, memories and settings in `~/.claude`, `~/.codex`, `~/.gjc` and `~/.omp` read-only (never credentials or caches).

### Right on the desktop

Pin a conversation to the desktop and a bear launcher appears. Click it for a small chat window, or use the shortcut for a quick input bar in the middle of the screen. Pending approvals and new replies show on the bear's ears, as OS notifications and as a Dock badge. Drop files on it or attach a screen capture. Voice supports local whisper dictation and spoken replies.

### Everything stays on your PC

Conversations and files are stored only on the PC. Each request gets a cabinet folder with `받은 파일`, `결과물` and `요청.md` that survives deleting the bot. Bots run in Docker containers isolated from the PC with the workspace read-only, and the shell runs in a throwaway container without network. Only received originals and bot-made results can be sent out.

### Not included yet

Bank and financial account links, auto-update for packaged installs (a source checkout follows its own branch: a `main` checkout follows `origin/main`, the release channel that gets dev once merged; a development `dev` checkout follows `origin/dev`. Commits that passed CI show up on the header icon and are pulled, built and restarted from there), meeting attendance.

### Install

The repository holds the Windows and macOS code (about 6 MB). `npm ci` and the build install and produce files for the OS they run on only.

| | Windows | macOS |
|---|---|---|
| Build output | `dist\native\My-bot-win32-x64` folder app (Python and bot images included) | `dist/native/My-bot-darwin-<arch>/My-bot.app` |
| Runs with | The folder alone (no Node.js or Python) | The repository folder and Node.js |

#### Windows (from a bare PC)

Run in **PowerShell** (not cmd). Quit My-bot first (tray included); a running app locks the files in `dist`. A folder without `.git` (a copied or downloaded build) cannot be updated in place; clone fresh.

```powershell
# 1) Allow npm.ps1 and signed modules (a fresh Windows blocks all scripts)
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force

# 2) winget, only if `winget --version` fails (Microsoft's documented repair route)
Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
Repair-WinGetPackageManager -Latest -Force

# 3) Build tools and Docker (Docker Desktop and WSL ask for administrator approval)
$w = '--accept-package-agreements', '--accept-source-agreements'
winget install -e --id Git.Git @w
winget install -e --id OpenJS.NodeJS.LTS @w
winget install -e --id Python.Python.3.12 @w
wsl --install --no-distribution
winget install -e --id Docker.DockerDesktop @w
```

Restart Windows, start Docker Desktop once and accept its terms, then in a new PowerShell:

```powershell
# The repository is private: git clone opens a GitHub sign-in window
git clone -b main https://github.com/sj00c/my-agent.git $HOME\my-agent
cd $HOME\my-agent
# Python for the build, by path: Windows' `python` Store alias can shadow a fresh install.
# Also saved as a user variable so in-app updates use the same Python
$env:MYBOT_BUILD_PYTHON = py -3.12 -c "import sys; print(sys.executable)"
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $env:MYBOT_BUILD_PYTHON, 'User')
# Network blocking deb.debian.org: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

Later updates happen in the app. An app packaged on this PC remembers its checkout (`source.json`): the header update icon pulls commits that passed CI (through git's own GitHub sign-in, no `gh` needed), builds them and repackages the app folder. **Restart to update** quits the app, swaps in the new folder and starts it again. A changed `package-lock.json` also runs `npm ci`; the bundled Python (when its pins are unchanged) and the loaded bot images are carried over instead of rebuilt. A failed swap restores and starts the previous app and writes the reason to `%APPDATA%\My-bot\data\desktop\update.log`. After an update that changes a bot image (its Dockerfile), run `npm run desktop:package:win:full` yourself.

- On first start the app starts Docker Desktop and loads the bot images by itself. Claude and ChatGPT sign-in (subscription OAuth) uses the official Claude Code and Codex CLIs bundled with the app, so nothing else needs installing (an installed CLI is used first).
- Then sign in with a Claude or ChatGPT account.

To deploy to another PC, copy the `dist\native\My-bot-win32-x64` folder and run `My-bot.exe`; that PC needs no Git, Node.js or Python, but having no checkout it cannot update in the app: replace the folder instead. Without WSL or Docker Desktop, install them from Settings › 준비 상태 › 한 번에 준비 in the app (one administrator prompt, one restart).

```powershell
# Same commands as 한 번에 준비
wsl --install --no-distribution
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
```

If Docker Desktop asks for a WSL update, run `wsl --update` and restart Docker Desktop.

#### macOS

Requires: Git, Node.js 22.18+, Docker Desktop (running)

```sh
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```

### Where files live

- **Cabinet** `~/Documents/My-bot` (Windows `Documents\My-bot`): one `YYYY-MM/MM-DD title/` folder per request with `받은 파일` (received), `결과물` (results) and `요청.md`. Only the app writes there, and deleting a bot keeps it. With Documents in iCloud, files may take a moment to download. Allow Documents access when macOS asks on first launch.
- **App data** `~/Library/Application Support/My-bot/data` (Windows `%APPDATA%\My-bot\data`): conversations, bot workspaces, settings. An old in-repo `.agent-desk` is moved there on first start and kept as `.agent-desk.migrated-<time>`.
- **Recovery**: quit the app and preview a move with `npx tsx server/storage-migration-cli.ts --legacy <.agent-desk> --data <app data> --cabinet <cabinet> --dry-run`. Details: "동작 및 저장" in [docs/TECHNICAL.md](docs/TECHNICAL.md).

<br>

---

<p align="center"><sub><a href="docs/TECHNICAL.md">docs/TECHNICAL.md</a></sub></p>
