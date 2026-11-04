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
    <td width="50%" align="center"><img src="docs/images/quickbar.png" alt="Quick bar" width="100%"><br><br><img src="docs/images/bear.png" alt="Desktop bear" width="45%"></td>
  </tr>
</table>

<br>

## 한국어

### 기능

**메일**
- 두레이 메일·업무·메신저 알림 확인
- 메일별 분류: 회신 · 양식 작성 · 문서 작성 · 조사 · 참고
- 이전 메일·관련 업무 맥락 검색
- 불확실한 내용 [확인 필요] 표시

**보고서 · 양식**
- KIST 개조식 서식 한글(HWP·HWPX) 보고서 작성
- 한글·파워포인트·엑셀 양식을 원래 서식 그대로 채움
- 원본 보존, 작성본 별도 저장
- 실제 확인한 출처만 인용

**승인**
- 메일 발송·일정 변경·외부 전송 전 확인 창
- 받는 사람·제목·본문 수정 후 허용
- 실행 기록 보관

**바탕화면 비서**
- 바탕화면 곰 클릭으로 대화
- 단축키 빠른 입력창
- 확인 대기 빨간 점, 새 답장 숫자 알림
- 파일 끌어다 놓기, 화면 캡처 첨부

**봇 · 연결**
- 역할별 여러 봇
- 두레이·Google·Slack 연결
- 예약 작업

**보안**
- 대화·파일 PC 내 저장
- 비밀번호는 운영체제 보안 저장소 보관
- 봇은 PC와 분리된 컨테이너에서 실행

### 설치

#### Windows

빌드 PC (Node.js 22.18+, Python 3 + pip, Docker Desktop):

```powershell
git clone https://github.com/sj00c/my-agent.git
cd my-agent
# deb.debian.org 차단 망: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
# 결과: dist\native\My-bot-win32-x64\
```

사용 PC (`My-bot-win32-x64` 폴더에서 PowerShell):

```powershell
wsl --install --no-distribution
# 재부팅
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
# 재부팅 → Docker Desktop 실행
docker load -i resources\app\images\agent-desk-runner.tar.gz
docker load -i resources\app\images\agent-desk-computer.tar.gz
winget install -e --id Anthropic.ClaudeCode --accept-package-agreements --accept-source-agreements
.\My-bot.exe
# 위 단계 = 앱의 설정 › 준비 상태 › 한 번에 준비
```

#### macOS

Node.js 22.18+, Docker Desktop 실행 중:

```sh
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```

<br>

## English

### Features

**Mail**
- Checks Dooray mail, task and messenger notifications
- Sorts each mail: reply · form · document · research · reference
- Finds context in earlier mail and related tasks
- Marks uncertain content as [확인 필요]

**Reports · Forms**
- Writes Hangul (HWP·HWPX) reports in the KIST bullet style
- Fills Hangul, PowerPoint and Excel forms in their original layout
- Keeps the original; saves the filled copy separately
- Cites only verified sources

**Approval**
- Confirmation before sending mail, changing schedules or external transfers
- Edit recipients, subject and body before allowing
- Every action logged

**Desktop assistant**
- Click the desktop bear to chat
- Global shortcut for a quick input bar
- Red dot for pending approvals, count for new replies
- Drag-and-drop files, screen capture attachments

**Bots · Connections**
- Multiple bots by role
- Dooray, Google, Slack connections
- Scheduled tasks

**Security**
- Conversations and files stay on the PC
- Passwords in the OS secure store
- Bots run in containers isolated from the PC

### Install

#### Windows

Build PC (Node.js 22.18+, Python 3 + pip, Docker Desktop):

```powershell
git clone https://github.com/sj00c/my-agent.git
cd my-agent
# Network blocking deb.debian.org: $env:AGENT_DESK_APT_MIRROR = "ftp.kr.debian.org"
npm ci
npm run desktop:package:win:full
# Output: dist\native\My-bot-win32-x64\
```

Target PC (PowerShell in the `My-bot-win32-x64` folder):

```powershell
wsl --install --no-distribution
# Reboot
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
# Reboot → start Docker Desktop
docker load -i resources\app\images\agent-desk-runner.tar.gz
docker load -i resources\app\images\agent-desk-computer.tar.gz
winget install -e --id Anthropic.ClaudeCode --accept-package-agreements --accept-source-agreements
.\My-bot.exe
# Same steps as Settings › 준비 상태 › 한 번에 준비 in the app
```

#### macOS

Node.js 22.18+, Docker Desktop running:

```sh
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```

<br>

---

<p align="center"><sub><a href="docs/TECHNICAL.md">docs/TECHNICAL.md</a></sub></p>
