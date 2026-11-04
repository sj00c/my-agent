# 기술 문서

Claude Agent SDK와 OpenAI Codex SDK를 사용하는 독립 로컬 작업 앱입니다. Grok Bot의 화면 구조를 참고하지만 Grok 서비스, 설치된 Grok Bot 앱, 비공개 API에는 연결하지 않습니다.

## 실행

필수: Node.js 22.18 이상, npm, 실행 중인 Docker Desktop 또는 Docker Engine. 데스크톱 빠른 채팅과 Claude 구독 인증은 macOS에서 검증합니다. 서버는 일반 사용자로 실행하세요.

```sh
npm ci
npm run runner:build
npm run computer:build   # 브라우저 컴퓨터를 쓸 때만
npm run desktop
```

`deb.debian.org`를 막는 네트워크에서는 `/debian`과 `/debian-security`를 모두 제공하는 미러 호스트를 `AGENT_DESK_APT_MIRROR`(예: `ftp.kr.debian.org`)로 지정하세요. `runner:build`·`computer:build`, 앱의 **한 번에 준비** 이미지 단계, `--with-images` 빌드가 이 값을 Docker 빌드 인자로 넘깁니다. 비우면 이미지 기본 저장소를 씁니다.

데스크톱 명령은 빌드 후 macOS에서 이름과 Dock 아이콘이 적용된 `dist/native/My-bot-darwin-<아키텍처>/My-bot.app`을 만들고 실행합니다. macOS에서는 `npm run native:build`로 `이 Mac 앱` helper도 함께 빌드해 번들의 `Contents/Helpers`에 넣습니다(소스가 바뀌지 않으면 재빌드하지 않아 권한 허용이 유지됨). 빌드된 코드로 앱 번들만 만들려면 `npm run desktop:package`를 사용하세요. 이 번들은 현재 프로젝트와 설치된 Node.js를 사용하는 로컬 실행 앱이므로 프로젝트 폴더를 유지해야 합니다. Finder에서 직접 열어도 빌드 당시의 Node.js와 명령 검색 경로를 사용합니다. 다른 운영체제에서는 기존 Electron 실행 경로를 사용합니다.

같은 프로젝트의 로컬 서버가 있으면 검증 후 재사용하고, 없으면 직접 시작합니다. 앱 종료 시 직접 시작한 서버만 종료합니다. 앱 번들에는 계정 정보나 대화·작업 폴더를 복사하지 않습니다.

브라우저만 사용하려면 `npm run build` 후 `npm start`로 실행하고 <http://127.0.0.1:4318>을 여세요. 개발 모드는 `npm run dev`입니다. **바탕화면 아이콘은 네이티브 데스크톱 앱에서만** 지원합니다.

SDK 실행기나 SDK 의존성을 바꾸면 `npm run runner:build`로 이미지를 다시 빌드해야 합니다. 앱 코드를 바꾸면 실행 중인 앱/서버를 종료하고 다시 실행하세요. 개발용 원격 디버깅 포트는 일반 실행에서 열지 않습니다.

### Windows (x64) 패키지

`npm run desktop:package:win`은 빌드 후 `dist/native/My-bot-win32-x64/` 폴더 앱을 만듭니다(macOS에서도 교차 빌드 가능, 아이콘은 Electron `nativeImage`로 `web/public/my-bot.png`에서 생성). 폴더를 Windows PC에 복사하고 `My-bot.exe`를 실행하세요. macOS 실행 앱과 달리 **자체 포함형**입니다: 서버는 Electron에 내장된 Node(`ELECTRON_RUN_AS_NODE`)로 실행되어 Node.js 설치가 필요 없고, `resources/app`에 빌드 결과·서버 자산(`server/office-form`, `server/hwp-report`)·서버가 import하는 운영 의존성(잠금 파일 버전, Windows용 바이너리, 타입 선언 `@types` 제외)만 담습니다. Chromium UI 언어 파일은 `ko`와 기본값 `en-US`만 남깁니다. 데이터는 `%APPDATA%\My-bot\data`(또는 `AGENT_DESK_DATA_DIR`)에 저장되며 서버의 작업 폴더도 이 경로입니다(`.env`를 여기에 둘 수 있음). 첫 실행 시 알림 표시를 위해 시작 메뉴 바로가기(`My-bot.lnk`)를 만들거나 갱신합니다. 설치 프로그램(MSI/NSIS)과 코드 서명은 아직 없습니다.

Windows·Linux 메인 창에는 별도 제목 표시줄과 메뉴 줄이 없습니다. macOS의 인셋 신호등 버튼처럼 최소화·최대화·닫기 버튼을 앱의 52px 머리글 오른쪽 끝에 겹쳐 그리고(`titleBarOverlay`, 기호 색은 앱 테마를 따름), 오른쪽 끝에 닿는 머리글(대화·정보 패널·스레드)은 Window Controls Overlay `env(titlebar-area-*)` 값만큼 비워 둡니다. 렌더러는 `agentDeskDesktop.platform`으로 `desktop-<플랫폼>` 클래스를 붙이고, 신호등 자리(왼쪽 80px)는 macOS에서만 비웁니다.

패키지에는 PC에서 따로 설치하지 않아도 되도록 다음이 함께 들어갑니다(내려받은 파일은 저장소 밖 빌드 캐시 `~/Library/Caches/My-bot/build`, Windows `%LOCALAPPDATA%\My-bot\build`, 그 밖 `~/.cache/my-bot/build` 또는 `MYBOT_BUILD_CACHE`에 보관). 패키지 스크립트는 `node --use-system-ca`로 실행해 사내 TLS 검사 인증서처럼 운영체제에 등록된 인증서를 신뢰합니다.

- **Python** `resources/app/python/`: python.org Windows 임베드형 CPython 3.12.10 x64(버전·SHA-256 고정, Windows on Arm은 x64 에뮬레이션으로 실행)와 양식 채우기·HWP 보고서 엔진 의존성 — python-hwpx, pyhwp(`hwp5`), lxml, python-pptx, openpyxl, fontTools, comtypes(COM, pywin32 대신), pypdfium2와 그 의존성(Pillow, cryptography, cffi, olefile, XlsxWriter 등) — 을 `Lib\site-packages`에 미리 풀어 둡니다. `desktop/package.mjs`의 고정 목록(버전 + SHA-256)을 빌드 호스트의 pip(`MYBOT_BUILD_PYTHON`, 기본 `python3`)로 `pip download --platform win_amd64 --python-version 3.12 --only-binary=:all: --require-hashes` 받고, wheel이 없는 순수 Python 패키지(pyhwp)는 한 번 `py3-none-any` wheel로 빌드합니다. win_amd64·none-any wheel이 없거나 고정되지 않은 의존성이 생기면 빌드가 실패합니다. Windows 서버는 이 `python.exe`를 가장 먼저 찾고, 없으면 설치된 python.org Python·`py`·PATH 순으로 찾습니다. pyhwp는 AGPL-3.0-or-later입니다(기존 의존성, 배포 시 소스 제공 의무 확인).
- **봇 이미지 빌드 컨텍스트** `resources/app/docker-contexts/runner`, `…/computer`: 각 Dockerfile이 COPY하는 저장소 파일만 같은 경로로 담고 Dockerfile은 컨텍스트 루트에 둡니다. PC에서 `docker build -t agent-desk-runner:local <컨텍스트>`(브라우저 컴퓨터는 `agent-desk-computer:local`)로 이미지를 만들 수 있습니다.
- **봇 이미지**(선택): `npm run desktop:package:win:full`(= 빌드 + `node desktop/package.mjs --platform=win32 --arch=x64 --with-images`)은 `docker buildx build --platform linux/amd64`로 두 이미지를 만들어 태그를 유지한 `docker save` 형식 gzip 파일 `resources/app/images/agent-desk-runner.tar.gz`, `agent-desk-computer.tar.gz`로 넣습니다(`docker load -i`로 바로 불러옴). 빌드 호스트에 buildx와 linux/amd64 에뮬레이션이 필요합니다.

Claude·Codex 공식 CLI는 패키지에 들어가지 않습니다(서버는 SDK를 import하지 않고 봇 이미지 안에서만 사용; Windows용 Claude 바이너리는 재배포 허용이 명시되지 않은 독점 라이선스, Codex는 `codex.exe`만 355 MB). 구독 로그인에 쓰는 CLI를 찾는 위치는 아래에 있습니다.

**설정 → 준비 상태**(필수 항목이 비어 있으면 대화 위에 준비 배너)는 이 PC를 점검하고 고칩니다(`GET /api/setup/status[?fresh=1]`, `POST /api/setup/fix|cancel|pick {id}`; 진행 기록은 `setup` 기능 이벤트로 갱신, 긴 작업은 `중지` 가능). 관리자 권한은 앱이 직접 얻지 않고 Windows 확인 창이 뜹니다.

**자동 준비**: 앱 서버가 시작되면 관리자 확인 창이 필요 없는 단계(`AUTO_PREPARE_ORDER`: Docker Desktop 시작 → 앱에 들어 있는 봇 이미지 `docker load` → 사용자별 Claude Code winget 설치)를 버튼 없이 바로 실행합니다(`fix.kind: 'auto'`, 진행은 준비 배너에 표시, `모두 중지`로 취소). 할 일이 없으면 실행하지 않습니다. 이미지를 인터넷에서 빌드해야 하는 경우(이미지 파일이 없는 패키지)와 WSL·Docker Desktop 설치는 시간이 오래 걸리거나 관리자 권한이 필요해 버튼으로만 시작합니다.

**한 번에 준비**(준비 상태 맨 위와 배너, `POST /api/setup/fix-all`, 중지 `POST /api/setup/fix-all/cancel`)는 실행할 단계 목록·관리자 확인 창·디스크와 시간을 한 번 보여 주고 동의를 받은 뒤 WSL 2 → Docker Desktop(설치 또는 시작) → 봇 이미지 → Python 엔진 → Claude Code 순으로, 준비되지 않았고 자동·동의 수정이 있는 항목만 하나씩 실행합니다(단계마다 직전에 다시 점검, 단계별 작업 기록은 각 항목에 표시). 첫 실패에서 멈추고 그 이유를 보여 줍니다. WSL 설치와 Docker Desktop 설치는 재부팅(또는 로그아웃)이 필요하지만 이어서 함께 설치하고, Docker 엔진이 필요한 단계(Docker 시작·이미지)만 건너뛴 뒤 `restart` 상태로 끝나 재부팅은 한 번입니다. 재부팅 후 My-bot을 열면 자동 준비가 남은 단계를 이어 갑니다. 끝나면 남은 항목, 로그인 필요 여부(`로그인 화면 열기`), 선택 사항인 한글 보안 모듈(라이선스 때문에 직접 등록)을 요약합니다. macOS에서는 기존 항목 외에 새로 설치하는 것이 없습니다.

- **Docker Desktop**: 실행 중이면 준비됨. Windows에서 설치되어 있으면 `Docker Desktop 시작`(엔진을 4분까지 기다림), 없으면 동의 후 `winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements`(winget이 없으면 공식 설치 안내 링크) — 설치 뒤 재부팅·약관 동의 안내. 서버 시작 후 설치된 Docker는 `%ProgramFiles%\Docker\Docker\resources\bin`을 PATH에 더해 찾습니다. macOS는 점검과 다운로드 페이지 링크만.
- **WSL 2**(Windows): `wsl --status`/`--version`으로 확인하고 동의 후 `wsl --install --no-distribution`(재부팅 필요) 또는 `wsl --update`.
- **봇 실행 이미지**: 없으면 `resources/app/images/*.tar.gz`를 `docker load`, 없으면 `docker-contexts/<runner|computer>`에서 `docker build`, 저장소 실행이면 `npm run runner:build`·`computer:build`와 같은 명령으로 만듭니다.
- **문서 엔진 (Python)**: 엔진이 쓰는 인터프리터(python-hwpx를 import하는 첫 후보)에서 python-hwpx·pyhwp·olefile·lxml·python-pptx·openpyxl·fontTools·pypdfium2·Pillow(Windows는 comtypes도)를 import해 봅니다. 앱에 포함된 Python이 아니면 `python -m pip install --user <빠진 패키지>`로 설치하고, 포함된 Python이 손상되었으면 재설치를 안내합니다.
- **한글 자동화·보안 모듈**(Windows, 선택): `HKCR\HWPFrame.HwpObject`(64·32비트 보기) 등록과 `HKCU\Software\HNC\HwpAutomation\Modules`의 파일 경로 보안 모듈을 확인합니다. 한컴 오토메이션은 개인·비상업적 이용만 무료이고 상업적 이용은 한컴 라이선스가 필요해 모듈을 포함·다운로드하지 않습니다: [한컴디벨로퍼](https://developer.hancom.com/hwpautomation)에서 받은 DLL을 사용자가 고르면(파일 선택 창 또는 경로 입력) `FilePathCheckerModuleExample` 값으로 HKCU에만 등록합니다.
- **PowerPoint · Excel**(Windows, 선택): `PowerPoint.Application`·`Excel.Application` 등록만 확인합니다.
- **Claude Code (로그인용)**(선택, Claude 구독 로그인에 필요): 로그인 흐름과 같은 탐색(`findAgentCli`: PATH·`%USERPROFILE%\.local\bin`·`%APPDATA%\npm`·`%LOCALAPPDATA%\Microsoft\WinGet\Links`)으로 `claude`를 찾습니다. Windows는 동의 후 Anthropic 공식 WinGet 패키지 `winget install -e --id Anthropic.ClaudeCode --accept-package-agreements --accept-source-agreements`(관리자 권한 불필요)를 설치하고 다시 찾으며, winget이 없거나 macOS면 [설치 안내](https://code.claude.com/docs/en/install) 링크만 보여 줍니다.
- **Claude · Codex 로그인**: 하나라도 연결되면 준비됨, 아니면 기존 로그인 화면을 엽니다(`claude`가 없으면 먼저 설치하라고 안내).

Windows PC에는 Docker Desktop(WSL2)이 필요합니다. Windows에서는 `이 Mac 앱` 제어·`host_command`(`/bin/sh`)·호스트 MCP 연결·시스템 음성이 비활성화되고, 작업 폴더 파일 접근은 `openat` 대신 경로 검사 방식(심볼릭 링크·정션·8.3 별칭 거부)을 사용합니다.

Windows에서 비밀 값(비밀 저장소·카드·웹 로그인·메일·연결·Google·두레이·Slack·네이버 캘린더 주소)과 Claude 구독 OAuth 토큰은 macOS Keychain 대신 **Windows 자격 증명 관리자**(일반 자격 증명, 대상 이름 `My-bot.features.<데이터 경로 해시>/<ID>`·`agent-desk.claude-oauth.<해시>/<계정>`, 이 PC에만 보관)에 저장합니다. 자격 증명 하나의 한도(2,560바이트)를 넘는 값은 AES-256-GCM으로 암호화해 `<데이터 경로>/secure-blobs/`에 두고, 복호화 키만 자격 증명 관리자에 저장합니다. Claude 로그인은 공식 `claude setup-token`을 Windows 가상 터미널(ConPTY, Windows 10 1809 이상)에서 실행하고, `claude`·`codex`는 PATH(PATHEXT)와 `%USERPROFILE%\.local\bin`·`%APPDATA%\npm`·`%LOCALAPPDATA%\Microsoft\WinGet\Links`(앱 실행 뒤 WinGet으로 설치해 PATH가 아직 갱신되지 않은 경우)에서 찾습니다. 1Password CLI 연결·보안 키(libfido2) 자동 설치·시스템 음성(TTS)·받아쓰기 엔진 자동 설치는 macOS 전용이며 Windows에서는 안내 문구와 함께 꺼집니다(받아쓰기는 `whisper-cli.exe`를 PATH나 `MYBOT_WHISPER_BIN`에 두면 사용 가능).

## 인증

공식 Claude Code CLI와 Codex CLI가 `PATH`에 있어야 로그인 버튼을 사용할 수 있습니다. 앱의 **설정 및 계정 → 에이전트 계정 → 로그인**을 누른 뒤 공식 브라우저에서 승인하세요. API 키는 사용하지 않습니다.

- **Claude Pro / Max:** 공식 `claude setup-token` 흐름을 실행합니다. 브라우저가 일회성 승인 코드를 보여 주면 앱의 `OAuth 승인 코드` 칸에 입력하세요. 비밀번호나 `sk-…` 토큰을 입력하는 곳이 아닙니다. 서버는 CLI의 커서 이동·화면 지움·줄바꿈을 터미널 화면으로 복원하고, 완료 안내까지 나온 전체 토큰만 앱 전용 macOS Keychain에 저장합니다. 원시 인증 출력은 메모리에서만 처리하고 시도 종료 시 폐기합니다. 호스트 Claude CLI의 인증정보는 가져오지 않습니다.
- Claude 장기 토큰은 1년 후 만료되어 다시 로그인해야 합니다. 이 연결은 개인·로컬 공식 CLI 연결이며, Anthropic이 승인한 제3자 OAuth 제품 통합이 아닙니다. **Claude 구독 OAuth를 제3자 제품으로 배포하려면 Anthropic의 사전 승인이 필요합니다.**
- **Codex · ChatGPT:** 공식 `codex login` 흐름을 앱 전용 프로필에서 실행합니다. 기존 `~/.codex/auth.json`의 ChatGPT OAuth 로그인도 읽기 전용으로 인식합니다. API 키 로그인 파일은 받아들이지 않습니다.
- 실행마다 Codex 인증 파일의 비공개 스냅샷을 읽기 전용으로 연결합니다. SDK가 갱신한 자격정보는 대화별 상태에 보존하고 원본 호스트 로그인 파일은 수정하지 않습니다. 재로그인하면 다음 실행부터 새 인증정보를 반영하며 대화 맥락은 유지합니다.
- 로그인 제한 시간은 10분입니다. 설정 창을 닫아도 로그인은 계속되고 다시 열면 진행 상태를 확인할 수 있습니다. `로그인 취소`는 해당 CLI와 자식 프로세스를 종료하며 기존 연결을 유지합니다.
- `앱 연결 해제`는 앱의 자격정보와 대화별 인증 사본을 제거하고 호스트 로그인 자동 사용을 끕니다. 호스트 CLI를 로그아웃하거나 작업 파일·대화를 지우지 않습니다. 해당 제공자가 실행 중일 때는 연결을 해제할 수 없습니다.
- `AGENT_DESK_CODEX_AUTH_FILE=none`은 호스트 로그인 사용을 끕니다. 다른 로그인 파일의 절대 경로로 지정할 수도 있습니다. `.env.example`은 비밀값 없는 서버 설정 예시입니다.
- “연결됨”은 자격정보 존재를 뜻합니다. 계정·모델 사용 권한은 실제 실행 시 확인합니다. 인증정보를 대화, 소스 코드 또는 로그에 넣지 마세요.

공식 안내: [Claude 인증](https://code.claude.com/docs/en/authentication), [Agent SDK 인증 정책](https://platform.claude.com/docs/en/agent-sdk/overview), [Codex 인증](https://developers.openai.com/codex/auth).

## 화면과 모델 선택

화면은 Grok Bot 데스크톱 구성을 따릅니다. 왼쪽 사이드바(기본 280px, 가장자리를 끌어 240–400px 조절)는 상단에 접기·검색·새 봇 버튼, 가운데에 봇 목록(아바타·이름·최근 메시지·시간·읽지 않음 점, 섹션·고정·숨긴 봇 접기), 하단에 플러그인과 설정 메뉴를 둡니다. `⌘B` 또는 접기 버튼으로 아바타만 보이는 88px 레일로 바꾸며, 창이 좁아 본문이 424px보다 작아지면 자동으로 레일이 됩니다. 너비와 접힘 상태는 저장됩니다. 컴퓨터·루틴·스킬·메모리·참고 자료·파일·봇 설정은 오른쪽 봇 정보 패널, 연결·플러그인·템플릿·Slack·메일은 플러그인 창, 승인·보관함·이 Mac 앱·음성·알림·로컬 명령은 설정 창에 있고 `⌘K` 검색에서도 모두 열 수 있습니다. 입력창의 `+` 메뉴에서 파일 첨부, 서식 도구, @봇 전달, /스킬, 음성을 엽니다. 밝기 모드는 시스템/밝게/어둡게를 따릅니다. 새 대화의 제안 버튼은 초안만 채우며 자동 전송하지 않습니다.

글꼴(XVF, XVF Mono)과 아이콘 글꼴(cursor-icons)은 저장소에 포함하지 않습니다. `npm run assets:grok`(dev·build 전에 자동 실행)이 설치된 `/Applications/Grok Bot.app`의 `app.asar`를 데이터로만 읽어 `web/src/generated/grok/`(gitignore)에 글꼴과 아이콘 이름→코드포인트 표를 만듭니다(다른 경로는 `GROK_BOT_ASAR`). 앱이 없으면 시스템 글꼴과 Lucide 아이콘으로 동작합니다. 앱·Dock·바탕화면 아이콘 원본은 `web/public/my-bot.svg`·`web/public/my-bot.png`(S 머리카락·J 입꼬리 초록 캐릭터), 메뉴 막대 아이콘은 같은 캐릭터의 흑백 템플릿 `web/public/my-bot-trayTemplate.png`(@2x 포함), 화면 아이콘은 `web/src/Icon.tsx`, 디자인 토큰은 `web/src/theme.css`에 있습니다.

- **새 대화**에서 Claude 또는 Codex를 선택합니다. 기존 대화의 제공자는 유지하며, **대화 상단의 모델 메뉴**에서 다음 메시지에 사용할 모델을 변경합니다. 실행 준비·실행 중에는 변경할 수 없습니다.
- 모델을 변경해도 초안, 대화 기록, SDK 세션과 파일은 유지됩니다. 선택 변경은 저장되고 다른 열린 창에도 동기화됩니다.
- **Claude:** 공식 [모델 별칭](https://code.claude.com/docs/en/model-config#model-aliases) `sonnet`, `opus`, `haiku`를 제공합니다. 별칭이 가리키는 실제 버전은 SDK가 결정합니다.
- **Codex:** `$CODEX_HOME/models_cache.json` 또는 `~/.codex/models_cache.json`에 있는 공개 모델 목록을 사용합니다. 캐시가 없으면 모델을 임의로 만들어 표시하지 않습니다. 목록은 오래되었거나 다른 계정에서 받은 것일 수 있으며, 사용 권한을 보장하지 않습니다.
- **자동 · SDK 기본값**은 모델을 강제로 지정하지 않습니다. 이어가는 대화에서는 SDK가 이전 모델 설정을 재사용할 수 있습니다. 정확한 모델 ID를 알고 있다면 메뉴의 고급 입력으로 직접 지정할 수 있습니다.
- 선택한 모델과 **SDK 보고 모델**을 구분합니다. Claude가 실제 모델을 보고하면 대화 상단과 작업 공간에 표시합니다. 현재 Codex SDK 이벤트에는 해당 필드가 없어 실제 모델을 추측해서 표시하지 않습니다. 지원하지 않는 모델이나 계정 권한 오류는 그대로 표시합니다.

## 바탕화면 빠른 채팅

1. 메인 창에서 대화를 선택하고 상단의 모니터 버튼으로 바탕화면에 고정하면, 앱 아이콘과 같은 52px 그래파이트 유리 **곰 마스코트**가 화면에 뜹니다(봇은 미리보기·대화 창 머리글에서 구분). 곰 모양 부분만 클릭을 받고 주변은 아래 창으로 통과합니다. 곰은 화면 어디로든 끌어 놓을 수 있고, 가장자리 근처(28px 이내)에 놓으면 가장자리에 딱 붙습니다. 위치는 디스플레이마다 기억해 재실행·모니터 재연결 후에도 복원합니다.
2. 마우스를 올리면 곰이 커서 쪽으로 살짝 기울고, 누르면 눌리듯 찌그러집니다(동작 줄이기 설정 시 기울기·애니메이션 없음). 실행 중에는 유리 몸 위로 빛줄기가 지나가고 주변이 은은하게 빛나며, 쉬는 동안에는 아무것도 움직이지 않습니다. 승인이 기다리면 왼쪽 귀에 빨간 점, 읽지 않은 답장은 오른쪽 귀에 숫자 배지로 표시합니다. 마우스를 올리면 봇 이름과 최근 답변 세 줄(서식 제거)을 미리 봅니다. 곰·대화 창·빠른 입력 막대는 유리 스타일이며, 투명 창에서는 바탕화면을 흐리게 할 수 없어 어떤 배경에서도 글자가 읽히도록 불투명도가 높은 서리 유리로 그립니다.
3. 곰을 클릭(또는 포커스 후 Enter)하면 옆에 **대화 창**(약 400×560)이 열립니다. 머리글에서 봇 전환, 모델 확인, `전체 대화 열기`, 열어 두기(고정), 닫기를 할 수 있고, 최근 메시지 20개를 메인 창과 같은 Markdown으로 실시간 표시합니다. 연속된 도구 실행은 `작업 중 · 도구 n개` 칩 하나로 접히며 펼치면 각 호출을 봅니다. 이 봇의 승인 대기는 대화 안에서 바로 허용/거절합니다.
4. 입력창은 여러 줄로 늘어나며 Enter는 전송, Shift+Enter는 줄바꿈입니다(한글 조합 중 Enter는 전송하지 않음). 파일 첨부·화면 캡처 버튼이 있고, 실행 중에는 중지 버튼과 함께 보낸 메시지가 대기열에 들어간다고 알려 줍니다. Esc나 곰 클릭으로 접어도 초안은 봇별로 보존합니다. 고정하지 않은 창은 다른 곳을 누르면 접힙니다(초안·업로드·캡처 중에는 유지).
5. 빠른 대화 단축키는 현재 화면 가운데에 **빠른 입력 막대**를 엽니다. Enter로 고정된 봇에게 보내고 곰 옆 대화 창을 열며, Esc나 다른 곳을 누르면 닫힙니다. 대화 창이 열려 있으면 단축키는 그 입력창으로 이동합니다.

곰 우클릭 메뉴에서 봇 전환·전체 대화 열기·파일 첨부·화면 캡처·바탕화면에서 제거를 할 수 있고, 파일을 곰이나 대화 창에 끌어다 놓아도 첨부됩니다. 메인 창을 자동으로 열거나 포커스를 옮기지 않습니다. 메인 창의 닫기 버튼은 대화가 고정되어 있으면 메인 창만 숨깁니다. 완전 종료는 앱 메뉴의 `Quit My-bot`입니다.

## 동작 및 저장

- 실시간 답변과 도구 실행 기록은 SSE로 전달됩니다. 연결이 끊기면 마지막 저장 이벤트 다음부터 다시 받습니다.
- 대화, 제공자 세션 ID, 실행 상태는 `.agent-desk/sessions.sqlite`에 저장됩니다.
- 각 대화의 파일은 `.agent-desk/sessions/<id>/workspace`, 비공개 SDK 상태는 같은 경로의 `state`에 저장됩니다. 서버 재시작 후에도 유지됩니다.
- My-bot으로 이름을 바꿔도 기존 대화·로그인을 유지하도록 내부 `.agent-desk` 저장 경로, Keychain 식별자와 `AGENT_DESK_*` 환경변수는 유지합니다.
- 중지 버튼은 해당 실행의 컨테이너와 자식 프로세스를 종료합니다. 이미 수행한 파일 변경이나 외부 작업을 되돌리지는 않습니다.
- 파일 업로드는 파일당 20MB까지이며 기존 파일을 덮어쓰지 않습니다. 실행 중에는 파일 목록·업로드·다운로드를 잠가 경로 검사와 모델의 파일 변경이 충돌하지 않게 합니다. 상위 경로 및 심볼릭 링크 다운로드는 거부합니다.
- 동시에 최대 2개 대화가 실행됩니다. 대화당 실행은 하나, 각 실행은 최대 30분, 실행기 출력은 최대 16MB입니다.
- 토큰 사용량은 SDK 보고값입니다. Claude 비용은 이전 대화 비용이 포함될 수 있어 가장 최근 보고값을 표시하며 합산 청구액으로 간주하지 않습니다.

## 격리와 한계

실행 경계는 네 가지입니다. 기본값에서는 **승인 없이 실행되는 작업 공간 변경·외부 동작이 없습니다.** 설정 → 승인의 `모든 작업 승인 없이 실행`(모든 봇)을 켜면 예외입니다(아래 참고).

| 경계 | 실행 위치 | 접근 범위 |
|---|---|---|
| SDK 실행기 | 대화별 Docker 컨테이너 | 비공개 SDK 상태와 해당 제공자 OAuth, 제공자 API 네트워크. 작업 폴더는 **읽기 전용**. Claude 기본 도구와 Codex 셸·패치·플러그인·훅·브라우저는 끕니다. |
| `workspace_*` 도구 | 서버(읽기·쓰기), 일회용 Docker(셸) | 대화 작업 폴더만. 셸 컨테이너는 자격정보·호스트 파일·네트워크가 없고 최대 120초입니다. |
| 브라우저 컴퓨터 | 대화별 Docker Chromium | 대화별 프로필·파일 볼륨. 외부 웹은 허용합니다. |
| 호스트 명령·파일 전달 | **호스트(샌드박스 없음)** | 승인한 정확한 명령·경로만. 시간·출력 한도와 비밀값 가림을 적용합니다. |
| 이 Mac 앱 제어 | 호스트의 별도 helper(`My-bot Computer Use`) | 봇별로 허용한 앱 하나의 창만. 터미널·스크립트 도구·비밀번호 관리자·시스템 설정·My-bot은 차단. 손쉬운 사용·화면 기록 권한 필요. |

모든 도구 호출은 서버의 승인 경계를 지납니다. 기본은 사람의 승인이며 요청은 10분 뒤 만료됩니다. `항상 허용`은 같은 대화·도구·위험 등급·**전체 입력**이 일치할 때만 적용됩니다. 선택형 자동 검토(기본 꺼짐)는 별도 Claude/Codex 검토자가 판단하며, 사용자가 저장한 `허용 지침`/`먼저 묻기 지침`을 따릅니다. 따라서 “승인됨”은 사람 승인, 저장된 정확 일치 규칙, 자동 검토 중 하나를 뜻합니다. 승인 화면의 미리보기는 토큰·URL 쿼리·인증 플래그를 가리지만, 지문은 원래 입력 전체로 계산합니다.

`모든 작업 승인 없이 실행`(모든 봇, 기본 꺼짐)을 켜면 대화별 정책·먼저 묻기·자동 검토·사람 전용(`requireHuman`, 이 Mac에서 실행하는 MCP 추가 등) 확인을 모두 건너뛰고 바로 실행합니다. 메일 발송·일정 변경·삭제·호스트 명령도 묻지 않습니다. 직접 만든 정확 일치 `거부` 규칙만 계속 막고, 요청과 감사 기록은 그대로 남습니다. 도구 자체가 사람에게 넘기는 단계(로그인·보안문자·결제 PIN, 자동 턴의 이 Mac MCP 추가 거부)는 승인과 별개라 그대로입니다.

Codex SDK 0.164는 승인 콜백이 없으므로 `mybot` MCP 서버의 승인을 My-bot 승인 경계에 위임합니다(`default_tools_approval_mode="approve"`). Codex 모델은 코드 모드로 도구를 호출하므로 SDK에 포함된 `codex-code-mode-host`를 켭니다. 셸 도구가 꺼져 있어 코드 모드도 승인 경계를 거치는 `mybot` 도구만 호출할 수 있습니다.

Claude 봇은 `mybot` 도구(약 150개, 정의만 약 4만 토큰)를 매 요청에 싣지 않고 **도구 검색**(`ToolSearch`, `ENABLE_TOOL_SEARCH=true`)으로 필요한 것만 불러옵니다. 첫 요청 맥락이 약 47k → 7k 토큰으로 줄었습니다. 이 설정은 새 SDK 세션부터 적용되며, 이미 진행 중인 대화는 처음 시작할 때의 방식을 유지합니다(봇 설정의 `모델 기억 새로 시작`으로 새 세션을 열 수 있음).

**짧은 시스템 지시문**: Claude 봇은 SDK의 코딩 CLI용 기본 지시문(`claude_code` 프리셋, 약 2.7k 토큰) 대신 `runner/index.ts`의 `systemPrompt()`가 만드는 약 600토큰짜리 지시문을 씁니다. 상시 개인 비서 역할, 계획 → 실행 → 결과 확인, 독립적인 도구는 병렬로, 짧은 진행 안내, 도구 결과를 지어내지 않기, 최신 정보는 검색 후 출처, 사용자 언어로 간결하게, 기억·스킬·루틴 활용, `mybot` MCP와 `ToolSearch` 사용법, 작업 폴더·승인·거부·자격정보 규칙, Markdown 이미지 표시가 들어 있습니다. Codex 봇은 SDK 기본 지시문을 유지하고 같은 내용을 `developer_instructions`로 붙입니다. 매 메시지에 붙던 이미지 표시 안내는 이 지시문으로 옮겼고, 메모리 주입은 출처(source) 없이 짧은 머리말로 넣습니다(출처는 `list_memories`로 조회). 측정(Claude, 새 세션, "안녕", 첫 요청 입력 토큰): 기존 프리셋 + 도구 156개(GitHub 46개 포함) **8,060** → 짧은 지시문 + 같은 도구 **5,784** → 짧은 지시문 + 기본 기능·Google만 켠 봇(도구 45개) **2,892**. 도구 검색 정의 자체가 약 1k, 도구 이름 하나가 약 14토큰(연결 도구는 해시 이름이라 약 42토큰)입니다.

**외부 네트워크는 SDK 실행기와 브라우저에서 허용됩니다.** 업로드한 자료와 프롬프트는 제공자에게 전송될 수 있습니다. 컨테이너는 자격정보 유출 방지 장치가 아닙니다. 서버는 `127.0.0.1`에만 바인딩하고 Host/Origin을 검사하며, 다중 사용자 인증은 제공하지 않습니다.

## 추가 기능

각 기능은 **로컬 SDK 기반의 독립 구현**입니다. Grok 클라우드·팀·모바일 기능은 포함하지 않습니다.

- **승인과 비밀값**: 승인 패널과 채팅 안 승인 카드, 정확 일치 규칙, 감사 기록, 자동 검토 지침. 메일·Slack·일정처럼 받는 사람/제목/본문/채널/시간 필드가 있는 도구 입력은 카드에서 편집한 뒤 허용할 수 있으며, **편집한 최종 입력만 실행·기록**되고 `항상 허용`도 최종 입력에만 적용됩니다. 같은 턴에서 에이전트가 다시 요청하면 바뀐 필드를 강조하고, 회의·일정 입력은 내 시간대로 표시합니다. 카드는 도구·대상(또는 자동 검토자)에서 만든 `허용 지침` 추가/대체 제안을 보여 주지만, 작업 허용과 별개로 사용자가 저장 버튼을 눌러야만 저장됩니다(20개·1,000자, 비밀값 가림). 비밀값은 앱 Keychain에 저장하고 대화에는 이름과 ID만 노출합니다.
- **브라우저 컴퓨터**: 대화별 지속 Chromium(로그인 쿠키 유지), 탭·이동·클릭·입력·스크롤, 직접 제어와 제어권 회수, 시연 녹화, 복구·재시작·프로필 초기화. 화면은 CDP 스크린캐스트로 실시간 전송합니다(루프백·CSRF/소유자 토큰, 최대 8fps·1280×800 JPEG, 대화당 시청 4개, 시청자가 없거나 대화 삭제 시 중지, 직접 제어 중에는 소유자 화면만 표시). 직접 제어에서는 포인터 누름/뗌/이동·드래그, 휠, 수정 키 단축키(macOS ⌘→원격 Ctrl), 한글 등 IME 조합, 호스트 클립보드 텍스트 붙여넣기를 지원합니다. 재시작 시 Chromium을 정상 종료해 쿠키를 저장하고 열린 탭(최대 20개)과 활성 탭을 복원합니다. **보안 키(WebAuthn) 전달**은 기본 꺼짐이며, 사용자가 시작한 `brew install libfido2` 설치 후 켜면 페이지의 로그인/등록 요청이 출처·RP ID를 보여 주는 확인 카드로 뜨고, 승인 시 연결된 USB/NFC 보안 키로 `fido2-assert`/`fido2-cred`를 실행합니다(PIN 재시도, 취소·시간 초과, 호출한 페이지 컨텍스트로만 응답). iCloud 키체인·Touch ID 플랫폼 패스키와 iframe 안 요청은 지원하지 않습니다. 원본처럼 하나의 공유 컴퓨터가 아니라 **대화별로 격리**됩니다.
- **이 Mac 앱**: 별도 helper로 실제 macOS 앱 하나를 조작합니다(`computer_apps`·`resolve_app`·`app_state`·`screenshot`·`click`·`move`·`drag`·`type`·`key`·`scroll`·`wait`·`set_value`·`app_action`·`check_permissions`). 대상은 번들 ID·PID·세대 ID로 묶여 앱 재실행·종료·재선택 시 무효가 되고, 클릭은 대상 앱 창인지 확인한 뒤에만 보냅니다. 봇별 앱 동의(묻기/허용/거부, 철회 가능)와 일반 도구 승인을 모두 거치며, 한 번에 한 앱만 제어하고 전체 화면 제어는 없습니다. 제어 중 표시와 즉시 중지·철회 버튼이 있습니다. helper는 `npm run native:build`로 만들고 앱 번들에 포함되며, 시스템 설정 → 개인정보 보호 및 보안에서 **손쉬운 사용**과 **화면 기록**을 `My-bot Computer Use`에 허용해야 합니다(helper를 다시 빌드하면 다시 허용 필요).
- **연결(MCP)**: 공식 문서로 확인한 원격 MCP 카탈로그(GitHub·Linear·Notion·Atlassian·Sentry·Stripe·Cloudflare·Intercom·HubSpot·Asana 등)와 검색·분류. 서비스를 고르면 쉬운 방법부터 고르는 **연결 카드**가 열리고 버튼 하나로 설치·Keychain 저장·연결·확인까지 끝납니다: `브라우저로 로그인`(동적 등록 OAuth, 로그인 완료 자동 감지), `이 Mac의 GitHub 로그인 사용`(`gh auth status`로 계정 표시, 명시적 동의 후에만 `gh auth token`을 읽어 Keychain에 저장), `토큰 붙여넣기`(서비스별 토큰 만들기 페이지·체크할 권한 안내·형식 힌트, 헤더 접두사 자동), 고급 `내 OAuth 앱`(단계 안내와 콜백 주소 복사). 실패는 쉬운 말로 안내하고(토큰·권한 오류, 네트워크, 로그인 취소, 이미 연결된 계정) 실패한 시도는 만든 항목을 되돌립니다. GitHub는 연결 뒤 계정 이름을 자동으로 채웁니다. 연결 후 도구 권한 프리셋 `읽기만`/`읽기 + 작성(댓글·이슈)`/`전체`(MCP `readOnlyHint`/`destructiveHint` 우선, 없으면 이름으로 분류, 모르는 쓰기는 `전체`)와 도구별 고급 목록을 고르며, GitHub 새 연결은 `읽기 + 작성`이 기본(병합·삭제·푸시·저장소 생성·포크 끔)이고 기존 연결은 사용자가 누를 때만 권장 설정을 적용합니다. 설치됨 탭은 서비스·계정별 상태(연결됨/로그인 필요/오류)와 `다시 연결`·`계정 추가`·`권한`·`연결 해제`를 보여 줍니다. 주소·전송 방식·출처는 `자세히`에 있습니다. HTTP/SSE MCP와 명시적으로 동의한 컨테이너 STDIO, 저장된 설정 편집, 자격정보를 뺀 `mcpServers` JSON 가져오기/내보내기, 한 서비스에 여러 계정(계정별 도구 이름), 연결별 사용자 지침(도구가 사용 가능할 때만 전달), 연결·스킬을 묶은 플러그인 패키지 설치·업데이트·제거(로컬 폴더 또는 git, 미리보기, 패키지 소유 항목만 제거). 봇·도구별로 사용을 허용하고(어떤 프리셋이든 외부 작업은 승인 필요), 원격 도구 이름에 자격정보가 비치면 등록을 거부합니다. Vercel·Figma는 승인된 클라이언트만 받아 연결이 거부될 수 있습니다.
- **채팅으로 커넥터 관리·이 Mac의 MCP 서버**: 봇이 `connectors_list`·`connectors_catalog`(읽기)와 `connectors_add`·`connectors_update`·`connectors_remove`(승인 필요)로 연결을 관리합니다("야 ego-lite MCP 추가해줘"). 추가는 카탈로그 항목, 원격 URL, 격리 Docker, 또는 **이 Mac에서 실행하는 명령**(`npx -y …`, 앱에 들어 있는 MCP 실행 파일; 프로그램 + 인자 배열, 셸 없음)과 `http://127.0.0.1:포트/mcp` 같은 로컬 서버를 지원하고, 기본 범위는 요청한 봇 전용(`scope: "bot"`)입니다. 연결되면 도구가 바로 등록되어 **다음 메시지부터** 쓸 수 있고(턴마다 도구 목록을 새로 받음), 로그인·토큰 입력이 필요하면 채팅에 연결 카드가 뜹니다(값은 채팅에 넣지 않음). **위험**: 이 Mac에서 실행하는 MCP 서버는 샌드박스 없이 사용자 권한으로 실행되어 파일·네트워크·다른 앱에 접근할 수 있습니다. 그래서 추가·변경은 매번 정확한 명령줄·환경 변수 이름·비밀 참조 이름·범위를 보여 주는 승인 카드에서 사람이 직접 허용해야 하고(항상 허용 규칙·자동 검토로 통과되지 않음), 루틴·메일·Slack·다른 봇·음성 같은 자동 턴에서는 거부됩니다. 비밀은 비밀 저장소 참조(`secretEnv`)로만 연결해 실행 직전에 Keychain에서 읽고, SQLite·내보내기·도구 결과에는 이름만 남습니다. 실행 환경은 My-bot 내부 값을 물려받지 않고 로그인 셸 PATH(Homebrew·nvm 포함)만 쓰며, 중지·제거·종료 시 프로세스 그룹 전체를 끝내고 stderr는 끝부분만 가려서 오류 안내에 보여 줍니다. UI의 "직접 추가"(이 Mac에서 실행)·가져오기(`npx` 등 명령 포함)도 같은 동의 확인을 거칩니다.
- **봇 작업 폴더 파일만 넘기는 MCP(`workspaceFiles`)와 kordoc**: 이 Mac에서 실행하는 연결에 `workspaceFiles: true`(UI "봇 작업 폴더의 파일만 넘기기", `POST /api/connectors`·`PUT /api/connectors/:id/config`·`connectors_add`·`connectors_update`, 내보내기 `x-my-bot.workspaceFiles`)를 켜면, 도구 입력 스키마에서 이름·설명으로 찾은 파일·폴더 인자(`file_path`·`output_dir`·`sample_paths[]`, 중첩 포함; `output_format`·내장 `template` 이름 같은 값은 제외)를 **부른 봇의 작업 폴더** 기준으로만 받습니다. 작업 폴더 기준 상대 경로와 `/workspace/...`만 허용하고, 이 Mac의 절대 경로·`~`·`..` 탈출·작업 폴더 밖을 가리키는 심볼릭 링크(없는 출력 파일은 부모 폴더로 확인)는 서버에 닿기 전에 거부합니다. 호출마다 `~/Library/Caches/My-bot/mcp-stage/<무작위>`(0700, TMPDIR 아님: 한컴오피스가 종료 시 지움; 점 폴더 없음: kordoc은 숨김 경로에 쓰지 않음)에 이름이 나온 입력만 복사해(호출당 100MB, 심볼릭 링크는 따라가지 않음) 서버가 그 복사본으로 작업하고, 서버가 새로 만든 파일과 출력 인자로 지정한 파일 중 바뀐 것만 작업 폴더로 되돌립니다(대상 자리의 심볼릭 링크는 따라가지 않고 건너뜀). 결과 글의 임시 폴더·작업 폴더 경로는 `/workspace/...`로, 그 밖의 데이터 폴더·홈 경로는 가려서 돌려주고, 임시 폴더는 성공·실패·취소와 관계없이 지웁니다. 서버 환경에는 `KORDOC_ROOT`=임시 폴더 상위가 들어가 kordoc 자체도 그 밖을 읽고 쓰지 못합니다. 이 연결의 도구는 출력 경로 인자가 있으면 `작성`, 없고 이름이 읽기 동사면 `읽기`로 분류됩니다. **kordoc**(HWP·HWPX·PDF·Office 파싱·서식 채우기·HWPX 생성·비교·검수·렌더링, `npx -y kordoc@4.24.38 mcp`)은 `connectors_add {template: "kordoc", scope: "all"}`(승인 카드 필요) 또는 "직접 추가 → 이 Mac에서 실행 → kordoc 채우기"로 추가하며, 작업 폴더 파일 제한과 `작성` 권한 설정(22개 도구 모두 켬)이 함께 적용됩니다.
- **ego lite 브라우저 MCP**(`mcp/ego-browser/server.mjs`): 봇이 사용자의 ego lite 브라우저(로그인된 쿠팡·네이버 등)를 쓰게 하는 작은 stdio MCP 서버입니다. 도구 호출마다 `ego-browser nodejs` 스크립트 하나를 실행하고 작업 공간(TaskSpace)을 이어 씁니다. 도구는 `browser_open`·`browser_snapshot`·`browser_click`·`browser_fill`·`browser_press`·`browser_select`·`browser_scroll`·`browser_extract`·`browser_screenshot`·`browser_tabs`·`browser_handoff`·`browser_finish`이며 **임의 자바스크립트 실행 도구는 없습니다**. 등록은 "이 Mac에서 실행" 연결로 `node /…/agent-desk/mcp/ego-browser/server.mjs`(환경 변수 `EGO_BROWSER_BIN`, `EGO_SPACE_NAME`)이고, 모든 호출은 일반 MCP 도구처럼 승인을 거칩니다. ego lite 창이 가려져 있으면 스크린샷은 실패할 수 있어 화면 읽기(`browser_snapshot`)를 기본으로 씁니다.
- **웹 검색**(`web_search`, 읽기 도구): 봇이 자기 모델 계정의 **네이티브 웹 검색**으로 출처가 붙은 답을 받습니다. Claude 봇은 Claude 구독 OAuth 토큰으로 Anthropic `web_search` 서버 도구를, Codex 봇은 ChatGPT 로그인으로 ChatGPT 백엔드 Responses `web_search`를 먼저 쓰고(모델은 봇의 Codex 모델 → `~/.codex/config.toml`의 `model` → 기본 목록 순, ChatGPT 계정이 지원하지 않는 모델이면 다음으로), 실패하면 연결된 다른 제공자, 마지막으로 키 없는 DuckDuckGo로 넘어갑니다(네이티브 120초·DuckDuckGo 15초 제한, 3초 후 DuckDuckGo 병행 요청). ChatGPT 토큰은 읽기 전용으로 쓰며 갱신·저장하지 않습니다: 원본 로그인과 대화별 SDK 갱신 사본 중 만료되지 않은 같은 계정 토큰을 고르고, 모두 만료되었으면 이유를 표시하고 건너뜁니다. 결과는 신뢰할 수 없는 외부 데이터로 표시되고 자격정보는 출력에서 가려집니다. 로그인된 사이트·실시간 쇼핑 가격은 ego lite 브라우저 도구를 씁니다. [Gajae Code](https://github.com/Yeachan-Heo/gajae-code)(MIT)의 `packages/coding-agent/src/web/search`에서 포팅했습니다(`server/web-search/LICENSE-gajae-code`).
- **출처 읽기·검증**(`web_fetch`·`verify_sources`, 읽기 도구, `server/source-check.ts`): 보고서에 실제로 존재하는 참고 문헌만 쓰도록 합니다. `web_search` 결과의 출처마다 `[정부·공공기관]`·`[학술지·학회]`·`[주요 언론]`·`[블로그·커뮤니티·SNS]` 같은 출처 유형을 붙이고(도메인 접미사 표, `notreuters.com`·`evil-gov.com` 같은 유사 도메인은 해당 없음), `authoritative: true`이면 검색 제공자에게 정부·국제기구·대학·연구기관·주요 통신사/언론을 우선하고 블로그·SEO 글을 피하라고 지시합니다. `web_fetch`는 공개 페이지·PDF(Homebrew `pdftotext`)를 읽어 최종 주소·제목·사이트·게시일·출처 유형과 본문 일부(메뉴·머리말·꼬리말·스크립트 제외, `offset`으로 이어 읽기)를 돌려주고, `verify_sources`(최대 20개, 동시 4개)는 주소마다 `verified`(접속 가능하고 인용문이 본문에 있으며 제목이 일치)·`quote_not_found`·`title_mismatch`·`not_found`(404/410, "페이지를 찾을 수 없습니다"류 200 응답, 홈으로 돌려보내는 링크)·`blocked`(401/403/429·유료벽·자바스크립트 전용 페이지 — 봇 브라우저로 확인)·`unreachable`을 판정하고 인용문 주변 근거 발췌(300자)를 붙입니다. 인용문은 NFKC·소문자·문장부호 제거 후 일치, 아니면 낱말 85% 이상 겹침(한국어 조사 무시)을 근사 일치로 봅니다. 공개 주소만 접속(접속 시점 DNS 결과 검사, 리디렉션 5번까지 매번 재검사), 10초·4MB(PDF 16MB) 제한입니다.
- **한글 보고서**(`hwp_report`, `server/hwp-report.ts`): 보고서를 **KIST 개조식 서식으로** HWPX와 HWP 둘 다 봇 작업 폴더 `reports/`에 만듭니다(덮어쓰지 않고 `-2`… 붙임). 서식은 두 파일로 고정합니다. ① 서식 프로필 `server/hwp-report/kist-style.json`: 공식 KIST 보고서류 52건의 최빈값으로 정한 쪽 여백(20/20/15/15/10/10mm), 글꼴(HY헤드라인M·휴먼명조·맑은 고딕), 문단 역할별 크기·굵기·정렬·줄 간격·들여쓰기(제목, `(날짜, 부서)` 줄, `1.` 제목, `□`→`○`→`-`→`·` 단계, `※`·`*` 주석, 표), 글머리표 폭(한컴 글꼴 파일에서 잰 글자 폭)과 인용 정책. 내어쓰기는 "글머리표+공백"의 실제 폭이라 둘째 줄이 첫 줄 글자 아래에 정확히 맞고, 줄 나눔은 어절 단위입니다. 내용·주제와 무관한 서식만 담습니다. ② 양식 파일 `server/hwp-report/kist-report.hwpx`: 제목 띠 표와 표 틀(테두리·머리글 음영)만 가져오는 자리표시 문서. 공식 문서에는 `[n]` 인용과 참고문헌 목록이 거의 없어(118건 중 1건) 기본으로 `[n]`은 지우고 목록은 넣지 않으며, `printReferences: true`일 때만 `참고 자료`(하이퍼링크)를 넣습니다. 문서 속성(제목·작성자·날짜)과 미리보기는 새 보고서 기준으로 씁니다. 호스트 `python3`(lxml, python-hwpx: HWP 5.0 저장)로 만들며, 쓰기 전에 ① 보고서 전체를 현재 목표(아래 목표 고정)와 독립 점검으로 대조해 목표에서 벗어나거나 수락 기준이 하나라도 빠지면 거부하고, ② 출처는 인쇄 여부와 상관없이 모두 `verify_sources`와 같은 검사로 확인해 없는 페이지·연결 불가·제목 불일치가 있으면 거부합니다(접근 제한 출처는 `[접근 제한·수동 확인 필요]` 표시). 출처를 인쇄할 때 본문의 `[n]`이 참고문헌에 없으면 거부합니다.
- **목표 고정**(`goal_set`·`goal_check`, `server/goal-guard.ts`): 요청 기반 작업이 요청한 목표만 향하게 합니다. `goal_set`은 요청(핵심 질문)·결과물·수락 기준·제외 범위·제약을 받아, **요청 원문**(메일 요청이면 `mailId`로 그 메일 본문과 인용된 이전 대화 전체, 여기에 이번 턴에 사용자가 직접 쓴 전제가 있으면 함께; 아니면 이번 턴의 사용자 메시지)과 독립 모델(대화·도구 없이 한 번 호출, `runIndependentModel`; 짧은 판정이라 Claude 봇은 Sonnet, Codex 봇은 봇 모델로 판정하고 작업 자체는 봇의 모델이 함)로 대조해 **실질적인** 누락·추가·오독이 있을 때만 거부합니다(문구·순서·세부 표현은 지적하지 않고, 한 번에 모두 알려 재시도가 반복되지 않게). 회신 초안·사용자 보고·[확인 필요] 목록은 추가로 보지 않습니다. `goal_check`는 plan·evidence·draft·final 단계마다 기준별 충족(met/partial/unmet)·벗어난 내용(drift)·빠진 것·다음 행동을 판정해 기록하고(`task_goals`·`task_goal_checks`), 목표를 정한 턴에서는 plan 점검이 on_track이 되기 전까지 `web_search`가 거부됩니다. 파일을 쓰는 도구(`hwp_report`·`office_fill`)는 그 파일 하나만 판정합니다(다른 파일·회신 초안이 맡는 기준은 `elsewhere`로 보고 막지 않고, 파일 안의 벗어난 내용만 거부). 판정 모델을 부를 수 없으면 통과시키지 않습니다. 메일 알림 턴에는 "메일 본문의 이전 대화가 맥락의 전부이며 다른 메일·업무·위키로 맥락을 넓히지 말 것, 일이면 `goal_set`부터"를 안내합니다.
- **슬래시 명령**(모든 봇, 입력창에 `/`): `/report` 요청 → 목표 고정 → 조사·원문 확인·검증 → 한글 보고서, `/research` 같은 절차로 채팅 답변만, `/verify` 링크·인용·참고문헌 실존 검증, `/hwp` 내용을 한글 파일로, `/dooray` 두레이 통합 검색, `/mail` 두레이 요청 메일 처리(메일마다 양식 작성·문서 작성·조사·회신·참고로 분류 → 초안 파일과 회신 초안 → 사용자 확인, 그 메일만 맥락), `/form` 받은 양식 작성 지침(실제 공문·양식 약 120건에서 정리한 유형·구조 요소(라벨-값 표, 격자표, 머리행, 체크 방식, 자리표시, 장식 칸, 반복 표)·작성 관례·틀리기 쉬운 곳; `office_inspect` 표시 `[hdr]`·`[deco]`·`(caption)`·`[box]`와 함께 씀). 스킬로 저장되어 있어 스킬 탭에서 고칠 수 있습니다.
- **스킬·루틴**: 스킬 저장·호출·브라우저 시연 학습(사용자 확인 후 대화로 학습 요청). 봇에 켜진 스킬이 있으면 매 요청 앞에 `Skills you have …` 목록(이름과 지침 첫 문장 80자, 최대 20개)을 붙여 "보고서 만들어줘"처럼 스킬과 맞는 요청에서 봇이 `skills_use`로 그 스킬을 씁니다(`/이름`으로 직접 부르면 목록 없이 스킬 지침으로 펼침). cron·간격·1회·웹훅 루틴, 실행 이력, 채팅 도구로 루틴 관리. 일시 중지된 루틴도 `지금 실행`할 수 있습니다. **계정 연결 이벤트 루틴**: GitHub 토큰(또는 확인 후 `gh auth token` 가져오기)·Linear API 키로 약 1분 간격 폴링, Slack은 Socket Mode로 받으며, 접근 가능한 저장소/팀과 수신 상태를 표시합니다. 커서는 재시작 후에도 유지되고 이벤트는 루틴별로 한 번만, 신뢰할 수 없는 데이터로 승인 후 전달됩니다. 공개 URL은 필요 없지만 My-bot이 실행 중이어야 합니다.
- **Slack 봇**: 직접 만든 Slack 앱(제공 manifest)의 봇·앱 토큰을 Keychain에 저장하고 Socket Mode로 연결합니다. 허용한 Slack 사용자의 DM·멘션·연결된 스레드만 선택한 봇에 신뢰할 수 없는 메시지로 전달하고, 스레드마다 같은 봇 대화에 묶어 최종 답변을 같은 스레드에 올립니다.
- **봇·기억·협업**: 이름·아바타(모양 8종·색 11종 팔레트와 두 눈 얼굴, 지정하지 않으면 봇 ID로 정해지는 기본 모양·색; 이미지는 선택·붙여넣기·끌어놓기로 1024px·256KiB 자동 축소 후 모양대로 잘림, 글자·이모지도 가능)·섹션·고정·숨김·삭제(확인 문구 필요), 프로필/로그 기억과 가져오기, 2~6개 봇 그룹 대화(`@everyone`/`@all`, 답변을 기다리는 봇과 답이 올 위치 표시), 봇 간 전달(입력창 `@봇이름` 또는 봇의 `send_to_bot`, 최대 4단계·체인당 12회; 1:1 전달은 받은 봇의 답이 `[봇이름의 답장]`으로 보낸 쪽 대화에 돌아와 이어서 처리), 실행 중 추가 지시(대기·중단 후 전달), 본문 검색·명령 팔레트·답글. 봇별 **참고 자료 라이브러리**(작업 파일과 분리, 파일당 25MiB·200개·전체 1GiB, 읽기 전용 `reference_list`/`reference_read`).
- **이 봇이 쓰는 기능**(봇 설정): 봇 역할에 필요한 기능 묶음만 켜 둡니다. 꺼 둔 묶음의 도구는 봇의 도구 목록에서 빠지고 직접 호출해도 승인 전에 거절됩니다(서버 `server/tool-groups.ts`의 이름 → 묶음 표 하나로 판단). 묶음: `기본 기능`(작업 파일·웹 검색·메모리·루틴·스킬·참고 자료·연결 관리·비밀 요청·봇 협업, 항상 켜짐), `봇 전용 브라우저`(`browser_*`), `Mac 앱 조작`(`computer_*`), `Mac 명령·파일 전달`(`host_*`), `Google`(`gmail_*`·`gcal_*`·`gdrive_*`), `Dooray`, `메일함`(`mail_*`), `네이버 예약`(`naver_booking_*`·`calendar_free_time`), `당근`, `결제 카드`, `저장된 웹 로그인`(`list_saved_logins`·`login_fill`), `1Password`. 연결(MCP) 서비스는 같은 목록에 서비스마다 스위치 하나로 나오며 기존 연결별·봇별 스위치를 그대로 바꿉니다. 기존·새 봇 모두 기본은 전부 켜짐이고 **다음 메시지부터** 적용됩니다. API: `GET /api/product/bots/:id/tool-groups` → `{ groups: [{ id, label, description, toggleable, enabled, toolCount }] }`, `PUT` 같은 주소 `{ enabled: ["browser", "google", …] }`(목록에 없는 묶음은 꺼짐, `core`는 항상 켜짐, 모르는 ID는 400).
- **모델 기억 새로 시작**(봇 설정): 확인 후 다음 메시지부터 새 SDK 세션으로 시작합니다(`POST /api/sessions/:id/reset-context`, 실행·대기 중이면 409). 대화에는 "새 맥락으로 시작 — 이전 대화는 화면에 남지만 모델은 기억하지 않습니다" 구분선(`context-reset` 이벤트)이 남고, 메모리·루틴·스킬·파일은 그대로입니다.
- **템플릿 갤러리**: 기본 템플릿 6개와 저장한 템플릿을 검색·분류해 봇을 만듭니다. 템플릿은 설명·메모리·봇 전용 스킬·루틴(항상 일시 중지로 설치)·필요한 연결·시작 프롬프트·선택한 참고 자료를 담고, 만들기 전에 설치될 내용과 필요한 연결을 정확히 보여 줍니다. 저장할 때마다 변경 불가 리비전이 쌓이고 특정 리비전을 파일로 내보냅니다. 공개 링크는 없습니다(127.0.0.1 전용).
- **대화**: Markdown 수식(KaTeX, 신뢰 모드 끔)·Mermaid 다이어그램(strict, 이미지로 표시)·구문 강조 코드 블록(복사·줄바꿈), 답변별 **스레드 답장**(같은 제공자·모델의 새 SDK 세션에 원본까지 최근 메시지 최대 20개·16,000자만 전달, 파일·외부 작업은 복제하지 않음), 채팅 창 끌어놓기·붙여넣기 첨부(파일별 상태 칩), 검색 가능한 이모지 반응, 전송되지 않은 메시지 카드(다시 보내기·편집·삭제), 서식 도구 모음과 목록 이어쓰기, @봇·/스킬 참조 칩, 첫 실행 역할별 시작 안내.
- **대화 속 이미지**: 도구가 돌려준 이미지(봇 브라우저 `browser_screenshot`, ego lite 스크린샷, Mac 앱 창 캡처, MCP 이미지)는 작업 폴더 `screenshots/`에 저장되어 도구 카드 아래 썸네일로 바로 보이고(누르면 파일 미리보기), 봇은 답변에 `![설명](screenshots/…png)`로 다시 넣을 수 있습니다. 답변의 외부 이미지 `![설명](https://…)`(상품 사진 등)는 로컬 프록시(`/api/image-proxy`)로만 불러옵니다: http(s)·래스터 이미지(PNG/JPEG/GIF/WebP/AVIF, SVG 제외)만, 10MB·10초 제한, 쿠키·리퍼러 없음, 루프백·사설·링크 로컬 주소는 접속 시점의 DNS 결과까지 검사해 거부합니다. 불러오지 못하면 링크로 표시합니다. 봇 브라우저 도구 이름은 `browser_navigate`·`browser_click`·`browser_type`·`browser_key`·`browser_scroll`·`browser_tabs`·`browser_read`·`browser_screenshot`입니다(Mac 앱 도구 `computer_*`와 이름이 겹쳐 한쪽이 가려지던 문제를 고침).
- **봇 존재 표시**(dots 방식): 대화가 있는 채팅 상단 가운데에 봇 아바타가 떠 있고 상태 한 줄(생각하는 중·`도구` 사용 중·답변 쓰는 중·실패·대기 중)을 보여 줍니다. 대기 중에는 천천히 떠다니고 눈이 마우스 포인터를 따라가며, 생각할 때는 두리번거리고, 도구를 쓸 때는 좌우로 흔들고, 끝나면 한 번 뛰고, 실패하면 고개를 젓습니다. 시스템의 "동작 줄이기"를 켜면 움직이지 않습니다.
- **음성**: 로컬 whisper.cpp 받아쓰기(공식 모델 SHA-256 검증), macOS `say` 또는 브라우저 음성 출력, 답변 스트리밍 낭독과 말 끊기, 동의한 경우에만 음성 보관·구간 탐색. Claude/Codex는 텍스트 SDK이므로 원본의 실시간 음성 프로토콜과는 다릅니다.
- **파일 미리보기**: 텍스트·코드(구문 강조)·Markdown·JSON(트리/원문)·CSV·이미지·PDF·HTML/SVG(샌드박스)·DOCX 본문·XLSX 셀 값. 전체 화면 보기, 찾기(일치 수·이전/다음), 시트 셀 선택과 탭 구분 복사. 텍스트는 2MB까지 버전 확인 후 편집합니다. Office 파일은 실제 압축 해제량(항목 16MB·전체 48MB)으로 제한하고, XLSX는 병합·유효성 범위를 펼치지 않고 셀 값만 읽습니다(날짜 서식만 변환). 저장하지 않은 편집은 다른 파일을 열 때 확인합니다. `*.visual.html`은 **대화형 시각 문서**로, 스크립트는 실행되지만 네트워크·앱 출처 접근이 없는 격리 프레임에서 열립니다.
- **데스크톱**: 시스템 알림(권한 상태 표시), 알림음 켜기/선택/미리 듣기(앱에서 만든 음 5종 또는 시스템 기본음, 한 번만 재생), 읽음 상태, Dock 배지, 메뉴 막대 아이콘(최근·고정 봇, 실행/읽지 않음 표시, 빠른 채팅 고정/해제), `mybot://session/<id>`·`mybot://template-import?file=` 딥링크(자동 전송·실행 없음), 빠른 채팅 **화면 캡처**(영역/창 선택, My-bot 창 제외, 초안에만 첨부, 기본 `Alt+Shift+Space`), 빠른 채팅 단축키, 맞춤법 검사·전역 시간대·하드웨어 가속(재시작 필요) 설정, 테마·언어, 월간 사용량 한도, 로컬 업데이트(검증된 재빌드와 롤백).
- **호스트 도구**: 승인 기반 호스트 명령과 파일 전달. 전달은 임시 파일에 완전히 복사한 뒤 원자적으로 교체하며, 기본적으로 기존 파일을 덮어쓰지 않습니다.
- **결제 카드 보관함**(비밀 저장소 → 결제 카드): 카드 번호·유효기간·선택 보안 코드·소유자·별칭과 저장 청구지 주소를 추가/편집/삭제합니다. 번호·보안 코드·주소는 Keychain에만 저장되고 봇은 브랜드·끝 4자리·유효기간만 봅니다. `fill_payment_card`는 카드 라벨과 정확한 결제 출처(HTTPS)를 명시한 승인 후에만, 그 출처가 활성 탭일 때 대화 브라우저 양식에 직접 입력합니다. 값은 프롬프트·도구 결과·기록에 남지 않으며 결제 제출은 별도 확인이 필요합니다.
- **웹 로그인**(비밀 저장소 → 웹 로그인): 회사 SSO(예: `https://nsso.kist.re.kr`)처럼 자주 쓰는 사이트의 이름·https 주소·아이디·비밀번호·사용할 봇(기본 모든 봇)을 한 번 저장하면, 봇이 로그인 화면에서 `list_saved_logins` → `login_fill`로 스스로 로그인합니다. 아이디·비밀번호는 Keychain에만 저장되고(SQLite에는 이름·주소·봇 목록만) 화면에는 아이디 앞 두 글자만 보입니다. 봇은 값을 보지 못하고, 로그인 이름과 사이트가 표시된 승인 후 봇 브라우저 활성 탭의 출처가 저장된 주소와 정확히 같을 때만(같은 출처 iframe 포함) 입력·제출하며 결과는 입력한 칸 종류와 제출 여부뿐입니다. 비밀번호가 채워진 동안 모델용 스크린샷은 막히고, OTP·보안 문자는 봇이 실시간 화면에서 사용자에게 넘깁니다. API: `GET`/`POST /api/web-logins`, `PUT`/`DELETE /api/web-logins/:id`.
- **1Password**(비밀 저장소 → 1Password): 사용자가 시작한 `brew install --cask 1password-cli` 설치(취소 가능, 공식 코드 서명 확인)와 1Password 앱 생체 인증 연동으로 계정을 연결합니다(서비스 계정 없음). 보관함 목록·생성, 항목 메타데이터(제목·종류·웹사이트)만 표시, 봇별 허용 보관함. `onepassword_use_credential`은 항목·대상 사이트/환경을 명시한 승인 후 브라우저에 직접 입력하거나(저장된 웹사이트와 일치할 때만) 15분짜리 `op_…` 참조를 발급해 `host_command`의 `secretEnv`에서 승인 시점에 해석합니다. 보관함 간 이동은 미리보기·항목별 진행·부분 실패 표시와 재시도를 지원합니다. 1Password 앱 → 설정 → 개발자 → “1Password CLI와 통합”이 필요합니다.
- **봇 메일함**(메일함): 사용자 소유 IMAP/SMTP 계정을 봇마다 여러 개 연결합니다(앱 비밀번호는 Keychain, TLS/STARTTLS 필수, 메일함은 읽기 전용으로 열어 읽음 표시를 바꾸지 않음). 연결 이후 도착한 메일만 UID 커서로 가져와 한 번씩만 봇에 **신뢰할 수 없는 외부 메시지**로 전달하고(자동 발송·자기 발신 메일은 저장만), 첨부는 크기 제한 후 작업 폴더에 저장합니다. 도구 `mail_list`·`mail_read`·`mail_send`(보내는 주소가 보이는 승인, 받는 사람·제목·본문 편집 가능). 연결 해제 시 비밀번호와 메일 기록을 삭제합니다.
- **Google**(플러그인 → Google): "Google로 로그인" 한 번으로 Gmail·Google 캘린더·Google 드라이브를 연결합니다(OAuth PKCE, 여러 계정 가능, 모든 봇이 사용). 처음 한 번은 화면 안내에 따라 **내 Google Cloud에 데스크톱 앱 OAuth 클라이언트**를 등록해 ID와 보안 비밀번호를 붙여 넣습니다. 앱을 **프로덕션으로 게시**해야 하며(테스트 상태는 7일마다 로그인 만료), 100명 미만 개인 사용은 Google 심사가 필요 없고 "확인되지 않은 앱" 경고는 정상입니다. 클라이언트 비밀번호·토큰은 Keychain에만 저장합니다. 도구: `gmail_search`·`gmail_read`·`gmail_labels`(읽기), `gmail_modify`(라벨·보관·읽음·별표)·`gmail_trash`(휴지통, 영구 삭제 없음)·`gmail_create_label`·`gmail_draft`(작업), `gmail_send`(외부, 승인 카드에서 수정 가능), `gcal_list_calendars`·`gcal_events`·`gcal_free_busy`(읽기), `gcal_create_event`·`gcal_update_event`·`gcal_delete_event`(외부, 초대 메일은 기본으로 보내지 않음), `gdrive_search`·`gdrive_read`(읽기 전용). 계정별로 새 메일을 지정한 봇에 **신뢰할 수 없는 외부 메시지**로 전달할 수 있습니다(연결 이후 메일만).
- **두레이**(플러그인 → 두레이): 두레이 웹 **설정 → API → 인증 토큰**에서 만든 개인 토큰을 붙여 넣으면(Keychain에만 저장, API 주소 기본 `https://api.dooray.com`, 공공 클라우드 등은 변경 가능) 업무·메신저·캘린더·위키를 모든 봇이 씁니다. 고른 봇 하나에 앱이 켜져 있는 동안 주기적으로(기본 3분) 새 항목을 **신뢰할 수 없는 외부 메시지**로 전달합니다: 나에게 배정·참조된 새 업무, 배정·참조된 업무의 새 댓글, 나를 멘션한 업무·댓글(업무별로 묶음), 다른 사람이 보낸 메신저 메시지(대화방별로 묶음, 봇 채널 제외). 첫 확인은 기준점만 잡아 이전 항목을 보내지 않고, 커서와 전달 기록으로 재시작 후에도 중복 전달하지 않습니다. 도구: `dooray_me`·`dooray_projects`·`dooray_tasks`·`dooray_task_get`·`dooray_calendar_events`·`dooray_messenger_channels`·`dooray_messenger_read`·`dooray_member_search`·`dooray_wiki_get`(읽기), `dooray_task_create`·`dooray_task_comment`·`dooray_task_update`·`dooray_messenger_send`(외부, 승인 카드에서 수정 가능). **메신저 대화 읽기(`/messenger/v1/channels/{id}/logs`)는 두레이 공식 문서에 없는 경로**라 예고 없이 막힐 수 있어 계정별로 끌 수 있고, 실패하면 업무 확인은 계속하며 화면에 "메신저 읽기 실패"로 표시합니다. 두레이 메일은 메일함 탭의 **"두레이 메일" 프리셋**(imap.dooray.com:993 · smtp.dooray.com:465, TLS)으로 연결합니다. API 동작은 [dooray-cli](https://github.com/jon890/dooray-cli)(MIT)의 실측 기록을 따랐습니다.
- **두레이 메일**(IMAP을 막아 둔 조직용, 둘 다 비공식 경로): ① **새 메일 알림**: 메신저의 "Dooray! News" 알림방(채널 ID = 내 멤버 ID, 공식 채널 목록에는 없지만 API 토큰으로 읽힘)의 `WEBHOOK` 메일 카드를 읽어 보낸 사람·제목·미리보기를 한 번에 묶어 받는 봇에 전달합니다(기본 켜짐, 첫 확인은 기준점만, 재시작 후 중복 없음). 알림 턴은 `/mail` 절차(메일마다 양식 작성·문서 작성·조사·회신·참고로 분류 → 일이면 `goal_set` → 초안 파일과 회신 초안 → 사용자 확인 대기, 보내기는 사용자가)를 따르라고 안내합니다. ② **본문 읽기** `dooray_mail_list`·`dooray_mail_read`: 봇 브라우저에서 회사 두레이 웹(`/v2/wapi/mails…`)을 같은 출처로 호출하며, 로그인이 풀려 있으면 비밀 저장소 → 웹 로그인에 저장된 회사 SSO 로그인으로 한 번 자동 로그인합니다(OTP 등이 뜨면 직접 제어로 넘김). 첨부는 이름·크기만 돌려주고, `saveAttachments: true`이면 파일을 봇 작업 폴더에 `mail-<메일ID>-<이름>`으로 받습니다(같은 출처 내려받기, 20개·25MB까지, 덮어쓰지 않음, 내려받기 주소는 봇에 넘기지 않음). 분석 기록: `~/dev/dooray-re/findings.md`.
- **받은 양식 채우기**(`office_inspect`·`office_fill`, `server/office-form.ts` + `server/office-form/`): 메일로 받은 hwp·hwpx·pptx·xlsx 양식을 **원본 파일에 직접** 채워 `forms/<이름>-작성.<확장자>`로 저장합니다(원본은 그대로, 덮어쓰지 않음). 다시 만들지 않고 바꿀 글자만 고치므로 글꼴·글자 모양·칸 크기·병합·테두리·체크박스·쪽 설정이 원본과 같고, Mac·Windows 어디서든 원본 양식과 똑같이 열립니다. hwp는 HWP 5.0 레코드 단위(바꾼 문단의 `PARA_TEXT`·글자 모양 위치·줄 배치 캐시만, 나머지 스트림은 바이트 그대로), hwpx는 바뀐 문단의 XML 바이트 구간만, pptx·xlsx는 바뀐 XML 파트만 고칩니다. `office_inspect`는 칸마다 id·현재 글·옆 라벨·칸 크기·글꼴·자리표시 여부와 문서 글꼴의 Windows(기본·Office·한컴)·Mac 제공 여부를 돌려줍니다. 편집: `set`(칸·문단 글, 줄바꿈은 같은 모양 문단 복제), `insert_after`(양식의 예시 줄 모양으로 항목 추가), `delete`(작성 요령 줄 삭제), `replace`(기관명·○○ 등 전체 치환), `check`(체크박스 컨트롤), `tick`(□ → ■). 파란·빨간·기울임 안내 글 위에 쓰면 문서 안의 같은 글꼴 검정 글자 모양으로 바꿉니다(`plain`, 없으면 유지하고 알림). 저장 전 독립 리더(pyhwp·python-hwpx·python-pptx·openpyxl)로 다시 열어 글이 들어갔는지, 손대지 않은 부분이 그대로인지 확인하고 하나라도 실패하면 아무것도 쓰지 않습니다. 칸에 들어갈 줄 수보다 글이 길면 경고해 줄이게 합니다. 폭은 이 PC에 설치된 글꼴 파일(Mac: 한글·Word 내장 글꼴과 시스템 글꼴, Windows: `C:\Windows\Fonts`·사용자 글꼴·한컴 `Program Files\Hnc\…\Shared\TTF`)로 재고, 없으면 `server/office-form/font-metrics.json`(한컴·Office·macOS 글꼴 184종의 글자 폭만 담은 표, 글꼴 파일·윤곽선은 담지 않음; 한양신명조 같은 한컴 HFT 글꼴은 한컴 대체 표대로 바탕 등으로 잼)으로, 그것도 없으면 어림값으로 잽니다. 표는 한글·Office가 깔린 Mac에서 `python3 server/office-form/font_metrics_gen.py`로 다시 만듭니다. 실제 앱으로 렌더한 미리보기를 봇이 보고 확인합니다: Mac은 한글 첫 쪽(백그라운드로 열어 창만 캡처, 사용자가 한글을 쓰는 중이면 건너뜀)·PowerPoint PDF·xlsx Quick Look, Windows는 한글(`HWPFrame.HwpObject`)·PowerPoint·Excel을 COM으로 열어 PDF로 저장한 뒤 앞 6쪽을 pypdfium2로 그림으로 만듭니다(한글·Excel은 미리보기용으로 새로 띄운 프로세스만 닫고, PowerPoint는 원래 켜져 있지 않았을 때만 종료; 응답이 없으면 100초 뒤 그 프로세스만 끝냄). Windows 한글은 한컴디벨로퍼의 보안 모듈 `FilePathCheckerModuleExample.dll`을 `HKCU\Software\HNC\HwpAutomation\Modules`에 등록해 두면 "파일 접근 허용" 확인 창 없이 동작합니다. 목표가 정해진 턴에서는 채울 내용을 먼저 목표 점검에 통과시킵니다. 필요: macOS — 호스트 `python3`에 python-hwpx·pyhwp·python-pptx·openpyxl·fontTools, Xcode 명령줄 도구(창 캡처 도우미 빌드); Windows — Python 3(python.org 설치본, `py` 런처 또는 PATH의 `python`)에 python-hwpx·pyhwp·python-pptx·openpyxl·pywin32(또는 comtypes)·pypdfium2(fontTools는 선택, 없으면 저장된 폭 표 사용).
- **두레이 알림 켜고 끄기**: 업무·메신저·메일 알림을 각각 끌 수 있습니다. 받는 봇의 채팅 상단 "두레이 알림" 스위치 3개, 플러그인 → 두레이 체크박스, 또는 봇에게 말하기(`dooray_alerts`, 메신저 범위 포함). 끄면 봇에게 자동으로 보내는 것만 멈추고 봇이 직접 읽는 건 계속 되며, 다시 켜면 그때부터 온 것만 보냅니다.
- **두레이 통합 검색** `dooray_search`(비공식 경로): 두레이 웹의 통합 검색과 같은 API로 메일(`POST /v2/wapi/mails/search`, 기본 2년)·업무(`/wapi/task/v1/projects/*/tasks?all=`, 모든 프로젝트)·위키(`POST /v2/wapi/pages/search`)·드라이브(`POST /v2/wapi/drives/search`)를 한 번에 찾아 ID·링크를 돌려줍니다(범위·개수 지정 가능, 한 범위가 실패해도 나머지는 반환). 봇 브라우저의 두레이 웹 로그인으로 실행되며, 새 메일 알림 턴은 이 검색으로 맥락(이전 메일·관련 업무·위키 절차·서식)을 먼저 찾도록 안내합니다.
- **네이버 예약**(플러그인 → 네이버 예약): 네이버 지도·플레이스·예약 주소로 매장을 찾아 디자이너·상품, 결제 방식(현장 결제/선결제/예약금), 확정 방식, 상품별 휴무를 보여 주고, 네이버 예약 공개 GraphQL로 14일 이내 빈 시간(30분 단위, 60초 캐시, 공휴일 휴무 반영)을 조회합니다. 봇별 **비공개 iCal(ICS) 캘린더**(Google·iCloud 등, 주소는 Keychain에만)를 연결하면 빈 시간과 맞춰 후보를 고릅니다(RRULE은 DAILY/WEEKLY/MONTHLY/YEARLY·COUNT·UNTIL·BYDAY·BYMONTHDAY·BYMONTH·EXDATE·RECURRENCE-ID 부분 집합, 그 외 규칙은 경고). 도구 `naver_booking_lookup`·`naver_booking_slots`·`calendar_free_time`·`naver_booking_plan`(읽기), `naver_booking_reserve`·`naver_booking_cancel`(외부 작업 승인, 날짜·시간·디자이너·메뉴·요청사항 편집 가능, `dry_run` 지원), `naver_booking_my_reservations`, `naver_booking_watch_create`·`_list`·`_delete`. 예약은 봇 컴퓨터 브라우저의 네이버 로그인으로 진행하고 확정 직전 화면의 매장·디자이너·날짜·시간·메뉴를 다시 대조해 다르면 중단합니다. **현장 결제 예약만 자동 완료**되며, 로그인·보안문자·추가 인증·선결제·결제 비밀번호(PIN) 단계에서는 멈추고 실시간 화면에서 직접 하도록 안내합니다(봇은 비밀번호·PIN을 입력·저장하지 않음). 빈 자리 감시는 5분 이상 간격(오류 시 지연), 만들 때 열려 있던 시간은 기준으로만 두고 새로 열린 시간만 한 번씩 봇에 알리며, 감시 알림 턴에서는 예약할 수 없습니다.

원본에는 있지만 외부 전제 조건이 없어 포함하지 않은 기능: **은행/금융 계좌 연결**(금융 데이터 제공자 계정과 호스팅 동의 콜백 필요), **배포판 자동 업데이트 피드**(릴리스 서버·Developer ID 서명·공증 필요, 로컬 재빌드 업데이트는 있음), **회의 참석 백엔드**(승인 카드는 회의·일정 입력을 표시하지만 회의 참여 기능 자체는 없음).

## 설정

| 환경변수 | 기본값 | 용도 |
|---|---|---|
| `PORT` | `4318` | 브라우저 서버의 HTTP 포트. 네이티브 앱은 `4318` 고정 |
| `AGENT_DESK_DATA_DIR` | `.agent-desk` | 대화·작업·SDK 상태 저장 경로 |
| `AGENT_DESK_RUNNER_IMAGE` | `agent-desk-runner:local` | 로컬 실행 이미지 |
| `AGENT_DESK_CODEX_AUTH_FILE` | `~/.codex/auth.json` | Codex 로그인 파일 또는 `none` |
| `AGENT_DESK_COMPUTER_IMAGE` | `agent-desk-computer:local` | 브라우저 컴퓨터 이미지 |
| `AGENT_DESK_APT_MIRROR` | 없음 | 봇 이미지 빌드에 쓸 Debian 미러 호스트(`/debian`, `/debian-security` 제공). `deb.debian.org`가 막힌 네트워크용 |
| `MYBOT_WHISPER_BIN` | Homebrew `whisper-cli` | 받아쓰기 엔진 절대 경로. 모델은 `<데이터 경로>/voice/ggml-base.bin` |
| `MYBOT_RESOURCES_DIR` | 현재 작업 폴더 | 서버 자산(`server/office-form`, `server/hwp-report`, `dist/web`; Windows 패키지는 `python`, `docker-contexts`, `images`도)의 루트. Windows 패키지 앱이 `resources/app`으로 설정 |

SDK 상태에 자격정보가 저장되므로 `.agent-desk`를 소스 저장소나 공유 폴더에 넣지 마세요. 종료된 뒤 필요한 결과물만 별도로 보관하세요.

## 코드와 검증

- `desktop/`: 네이티브 창, 바탕화면 패널, 메뉴 막대·딥링크·화면 캡처, 알림·배지·단축키, 제한된 preload IPC, 로컬 서버 수명주기
- `native/macos-computer/`: `이 Mac 앱` Swift helper(손쉬운 사용·화면 기록, JSON 줄 stdio)
- `server/`: OAuth, SQLite, API/SSE, 실행 대기열, 승인·도구 브로커, 브라우저 컴퓨터·보안 키, Mac 앱 제어, MCP 연결·카탈로그·플러그인, 루틴·이벤트 수신·Slack, 메일·카드·1Password, 템플릿·참고 자료, 스레드, 음성, 파일 경계
- `runner/`: 실제 SDK 스트림 어댑터, 턴 전용 MCP 브리지, Linux 이미지
- `computer/`: 브라우저 컴퓨터 이미지와 인증 CDP 중계
- `templates/`: 기본 제공 봇 템플릿
- `web/`: 메인 채팅과 기능 패널, OAuth 설정, 바탕화면 입력/응답 UI. 페이지 전체가 `/api/activity` 연결 하나를 공유합니다(`web/src/activity.ts`, 브라우저의 호스트당 연결 6개 한도 때문)
- `shared/`: 서버·실행기·UI 이벤트 및 데스크톱 IPC 계약

로딩 구조:
- 메인 창과 바탕화면 패널은 서로 다른 번들을 불러옵니다(`web/src/main.tsx`의 분리된 `import()` 두 개). 스타일시트는 순서가 결과를 바꾸므로 모두 `main.tsx`에서 원래 순서대로 불러오며, 새 컴포넌트 스타일시트는 그 목록에 추가해야 합니다(`server/web-styles.test.ts`가 확인).
- 수식(KaTeX)은 수식이 들어 있을 수 있는 메시지가 처음 나올 때, PDF 미리보기(pdf.js)는 처음 열 때 불러옵니다. zod 스키마는 서버 전용(`server/automation.ts`)입니다.
- 상태 확인(`/api/health`, 턴 시작 전 확인 포함)은 `docker image inspect`를 먼저 쓰고 실패할 때만 `docker info`로 원인을 가립니다. 실행기는 사용하는 제공자의 SDK와, 도구를 쓰는 턴에만 MCP 브리지를 불러옵니다(반영하려면 `npm run runner:build`). 실행기 이미지에는 `runner.mjs`가 import하는 패키지(esbuild 메타파일 기준, `runner/install-runtime.mjs`)와 그 잠금 파일 의존성만 설치하고, musl용 SDK 바이너리는 지웁니다.

`npm test`는 OAuth·자격정보 경계, 모델 변경, 파일 경로·링크·원자적 복사, Office 압축 폭탄·범위 확장, 시각 문서 CSP, 승인 규칙 우선순위·만료·마스킹·편집 입력 바인딩·이미지 데이터 보존, 대기열 취소·재시작, 삭제 예약, 스레드 맥락·정리, 템플릿 설치·참고 자료 한도, 커넥터 자격정보 반사·OAuth 재시도·플러그인 수명주기, 이벤트 중복 제거·Slack 스레드 연결, 카드·웹 로그인·1Password·메일 마스킹과 승인 전 미해석, Mac 앱 동의·차단 목록·오래된 대상, 브라우저 카드 입력·보안 키 출처 바인딩, 웹 로그인 입력란 탐지·제출·출처 불일치 거절(이 Mac에 Chrome/Chromium이 있으면 로컬 테스트 페이지에서 실제로 확인, 없으면 건너뜀), 비밀값 경쟁 조건, 등록된 모든 기본 도구의 기능 묶음 분류·꺼진 묶음의 목록 제외와 호출 거절, 스킬 목록 주입, 모델 기억 새로 시작을 확인합니다. `npm run build`는 TypeScript 검사와 프런트엔드/서버/데스크톱 빌드를 수행합니다.

실제 OAuth 계정으로 Claude Haiku → Sonnet 변경 및 Codex 명시 모델 → 자동 선택 후 같은 SDK 세션에서 후속 답변을 확인했습니다. 네이티브 창을 닫고 바탕화면 아이콘으로 전송했을 때 메인 창을 열지 않고 말풍선에 답변이 도착하는 것도 확인했습니다.

추가 기능은 격리된 데이터 폴더의 실제 서버에서 확인했습니다. 실제 Codex 실행에서 `workspace_write` 승인 → 파일 생성, 거부 → 미생성을 확인했습니다. 실제 앱의 Claude(Haiku) 실행에서도 `workspace_write` 승인 → 파일 생성을 확인했습니다. `workspace_shell`은 비루트·자격정보 없음·네트워크 없음 상태에서 실행됐습니다. 그 밖에 승인 기반 호스트 파일 전달(덮어쓰기 거부 포함), XLSX/DOCX 미리보기, 저장하지 않은 편집 보호 UI, 실제 음성 WAV의 whisper.cpp 받아쓰기와 `say` 음성 생성, 브라우저 컴퓨터 시작·직접 제어·화면·재시작 후 쿠키 유지, 봇 삭제 시 브라우저 컨테이너·볼륨 제거를 확인했습니다.

실제 앱에서 기본 템플릿으로 봇 만들기(스킬 2개·일시 중지 루틴 2개·메모리 3개 설치), 실제 Claude 답변의 수식·Mermaid·구문 강조 렌더링, 스레드 답장이 새 세션에서 전달된 맥락으로 답하는 것, 이모지 반응 저장, 클립보드 파일 붙여넣기 첨부, 새 기능 화면 렌더링, 메뉴 막대 아이콘 등록을 확인했습니다. 브라우저 실시간 화면·IME 입력·카드 입력은 격리된 세션에서 확인했습니다. **Mac 앱 제어(권한 허용 필요), 딥링크 화면 전환, 화면 캡처, 알림음, 마이크 말 끊기, 실제 Slack·GitHub·Linear·메일·1Password·MCP 계정 연결, 하드웨어 보안 키, 예약 루틴 자동 실행, 로컬 업데이트 적용은 실제 환경에서 확인하지 않았습니다.**

## 원본 참고 범위

Grok Bot 0.75.3 배포 코드에서 `IUe → Ule.offerPreview → preview-changed → hover-preview`와 별도 입력 캡슐을 추적했습니다. 원본 미리보기는 전체 대화창이 아니라 로스터의 최근 메시지를 가공한 텍스트입니다. 호버 지연은 표시 250ms/숨김 150ms이며 미리보기를 클릭하면 작은 입력창이 열립니다.

이 앱은 그 입력 캡슐·말풍선 구조를 참고하되, 요청에 따라 **전송 후 말풍선을 자동 표시하고 원본의 전송 시 메인 창 포커스 이동은 하지 않습니다.** 답변 데이터는 Grok 로스터가 아니라 선택한 SDK의 실제 스트림입니다.

추가 기능은 REA MCP로 원본 `app.asar`(SHA-256 `15c94ce3…ac04`)를 추출해 **클라이언트 코드 계약을 정적으로 대조**했습니다. 원본 서버 동작은 배포물에 없어 확인할 수 없습니다. 대조 결과 다음을 원본에 맞췄습니다: 채팅으로 루틴 관리, 일시 중지 중 `지금 실행`, 시연 녹화를 대화로 학습, `@all` 별칭, 기억 가져오기·프로필/로그 구분, 지속 음성 감지·말 끊기·음성 기록 탐색, 자연어 허용/먼저 묻기 지침, 승인 미리보기 마스킹 범위.

의도적으로 다른 부분도 있습니다. 대화별 격리 브라우저(원본은 공유 컴퓨터), 정확 입력 일치 승인 규칙, 원본의 서버 권한 단축 경로 미채택, 로컬 STT+TTS 음성, 팀 학습 검토 제외, 로컬 템플릿 갤러리(원본의 원격 마켓플레이스 대신 공식 문서로 확인한 커넥터만 수록)가 그 예입니다. 네비게이션·패널 배치는 독립 설계이며 원본 화면과 같다고 보장하지 않습니다.

SDK 자료: [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript), [Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript). UI 참고: [Grok Bot 시작하기](https://cursor.com/docs/grok-bot/get-started).
