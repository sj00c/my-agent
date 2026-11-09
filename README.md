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

### 기능

**메일**
- 두레이 메일·업무·메신저 알림 확인
- 메일별 분류: 회신, 양식 작성, 문서 작성, 조사, 참고
- 이전 메일과 관련 업무 검색
- 확인되지 않은 내용은 [확인 필요]로 표시

**보고서 · 양식**
- KIST 개조식 서식의 한글(HWP·HWPX) 보고서 작성
- 한글·PowerPoint·Excel 양식을 원본 서식 그대로 작성
- 원본은 유지하고 작성본은 별도 파일로 저장
- 실제로 확인한 출처만 인용

**승인**
- 메일 발송, 일정 변경, 외부 전송 전 확인 창
- 받는 사람·제목·본문을 수정한 뒤 허용 가능
- 실행 기록 보관

**데스크톱**
- 바탕화면 런처에서 바로 대화
- 단축키로 빠른 입력창 호출
- 승인 대기·새 답장 알림
- 파일 끌어다 놓기, 화면 캡처 첨부

**봇 · 연결**
- 역할별 봇 구성
- 두레이, Google, Slack 연결
- 예약 작업

**보안**
- 대화와 파일은 PC에 저장
- 비밀번호는 운영체제 보안 저장소에 보관
- 봇은 PC와 분리된 Docker 컨테이너에서 실행
- 로그인은 Claude·ChatGPT 계정 OAuth (API 키 없음)

### 설치

저장소에는 Windows·macOS 코드가 모두 들어 있습니다(약 6MB). `npm ci`와 빌드는 실행한 OS용 파일만 설치하고 만듭니다.

| | Windows | macOS |
|---|---|---|
| 빌드 결과 | `dist\native\My-bot-win32-x64` 폴더 앱 (Python·봇 이미지 포함) | `dist/native/My-bot-darwin-<arch>/My-bot.app` |
| 실행 조건 | 폴더만 있으면 실행 (Node.js·Python 불필요) | 저장소 폴더와 Node.js 필요 |

#### Windows

필요: Git, Node.js 22.18+, Python 3 + pip, Docker Desktop(실행 중)

```powershell
git clone https://github.com/sj00c/my-agent.git
cd my-agent
# deb.debian.org가 막힌 네트워크: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

- 처음 실행하면 Docker Desktop 시작, 봇 이미지 불러오기, Claude Code 설치를 앱이 자동으로 진행합니다.
- 이후 Claude 또는 ChatGPT 계정으로 로그인합니다.

다른 PC에 배포할 때는 `dist\native\My-bot-win32-x64` 폴더를 복사해 `My-bot.exe`를 실행합니다. 받는 PC에는 Git, Node.js, Python이 필요 없습니다. WSL이나 Docker Desktop이 없으면 앱의 설정 › 준비 상태 › 한 번에 준비로 설치합니다(관리자 확인 1회, 재부팅 1회).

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

### Features

**Mail**
- Reads Dooray mail, task and messenger notifications
- Sorts each mail: reply, form, document, research, reference
- Searches earlier mail and related tasks
- Marks unverified content as [확인 필요]

**Reports · Forms**
- Writes Hangul (HWP·HWPX) reports in the KIST bullet style
- Fills Hangul, PowerPoint and Excel forms in their original layout
- Keeps the original; saves the filled copy as a separate file
- Cites only verified sources

**Approval**
- Confirmation before sending mail, changing schedules or external transfers
- Recipients, subject and body can be edited before allowing
- Every action is logged

**Desktop**
- Chat from the desktop launcher
- Global shortcut for a quick input bar
- Notifications for pending approvals and new replies
- Drag-and-drop files, screen capture attachments

**Bots · Connections**
- Bots per role
- Dooray, Google, Slack connections
- Scheduled tasks

**Security**
- Conversations and files stay on the PC
- Passwords in the OS secure store
- Bots run in Docker containers isolated from the PC
- Sign-in with a Claude or ChatGPT account over OAuth (no API keys)

### Install

The repository holds the Windows and macOS code (about 6 MB). `npm ci` and the build install and produce files for the OS they run on only.

| | Windows | macOS |
|---|---|---|
| Build output | `dist\native\My-bot-win32-x64` folder app (Python and bot images included) | `dist/native/My-bot-darwin-<arch>/My-bot.app` |
| Runs with | The folder alone (no Node.js or Python) | The repository folder and Node.js |

#### Windows

Requires: Git, Node.js 22.18+, Python 3 + pip, Docker Desktop (running)

```powershell
git clone https://github.com/sj00c/my-agent.git
cd my-agent
# Network blocking deb.debian.org: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
.\dist\native\My-bot-win32-x64\My-bot.exe
```

- On first start the app starts Docker Desktop, loads the bot images and installs Claude Code by itself.
- Then sign in with a Claude or ChatGPT account.

To deploy to another PC, copy the `dist\native\My-bot-win32-x64` folder and run `My-bot.exe`; that PC needs no Git, Node.js or Python. Without WSL or Docker Desktop, install them from Settings › 준비 상태 › 한 번에 준비 in the app (one administrator prompt, one restart).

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
