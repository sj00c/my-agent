# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

메일(두레이·Gmail·IMAP)과 두레이 업무로 들어온 요청을 봇이 맡아 처리합니다. 바로 쓸 수 있는 결과물을 만듭니다.

- 회신 초안
- 한글 보고서
- 받은 양식의 작성본. HWPX 양식 칸에는 영수증·사진 같은 그림도 넣습니다.

동작 방식:

- Claude와 ChatGPT 구독 계정으로 동작하며 API 키가 필요 없습니다.
- 대화와 파일은 이 PC에만 남고, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.
- 실행 전에 묻는 일:
  - 메일 발송·게시·삭제
  - 기억·스킬·루틴 저장, 커넥터 변경, 다른 봇에게 넘기기
  - 이 PC에서 파일을 지우는 명령
  - 파일 복사로 이 PC의 기존 파일 덮어쓰기, 자격 증명·키 파일 가져오기
- 묻지 않는 일: 봇 작업 폴더 안 만들기·저장, 메일 초안, 이 PC의 그 밖의 명령과 파일 복사.
- 웹 로그인과 API 키는 macOS 키체인(Windows는 자격 증명 관리자)에 보관하고, 봇은 그 값을 볼 수 없습니다. **설정 → 계정·비밀값**에서 관리합니다.

## 설치 — Windows

순서대로 하세요. Windows는 재시작이 두 번 들어갑니다. 처음 1~1.5시간쯤 걸립니다.

**0. 확인** — 작업 관리자 → 성능 → CPU의 **가상화: 사용**인지 봅니다. "사용 안 함"이면 BIOS/UEFI에서 Intel VT-x(또는 AMD SVM)를 켜야 합니다. C 드라이브에 30GB 이상 비어 있어야 합니다.

**1. WSL 기능 켜기 → 재시작①** — 시작 메뉴에서 PowerShell을 오른쪽 클릭해 **관리자 권한으로 실행**하고:

```powershell
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
```

끝나면 Windows를 **다시 시작**합니다.

**2. WSL 설치** — 다시 관리자 PowerShell에서:

```powershell
wsl --update --web-download
wsl --set-default-version 2
```

**3. My-bot 설치 (20~40분)** — 이번에는 **일반** PowerShell에서:

```powershell
irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
```

Git·Node.js·Python을 설치하고 앱을 빌드한 뒤 Docker Desktop(약 600MB)을 설치합니다. 관리자 확인 창이 뜨면 **예**. 바탕화면과 시작 메뉴에 **My-bot**이 생깁니다.

**4. 재시작②** — Docker 사용 권한(docker-users)이 다시 로그인해야 적용됩니다.

**5. Docker Desktop 처음 실행** — 시작 메뉴에서 열고 약관 **Accept**, 로그인·설문은 **Skip**, 왼쪽 아래 **Engine running**까지 기다립니다.

**6. My-bot** — 바탕화면의 **My-bot** → 준비 카드의 **한 번에 준비**(봇 이미지, 10~30분) → Claude 또는 ChatGPT 계정으로 로그인.

### 막히면

| 화면에 뜬 것 | 할 일 |
|---|---|
| Virtual Machine Platform is not enabled | 1단계 후 재시작했는지 확인. 했는데도 뜨면 0단계(BIOS 가상화) |
| WSL needs updating / WSL 2 installation is incomplete | 관리자 PowerShell에서 `wsl --update --web-download` |
| not in the docker-users group | 관리자 PowerShell에서 `net localgroup docker-users "$env:USERDOMAIN\$env:USERNAME" /add` 후 로그아웃·로그인 |
| Docker 엔진이 안 켜짐 | `wsl --shutdown` 후 Docker Desktop 다시 열기 |
| 설치 스크립트가 중간에 멈춤 | 고친 뒤 3단계 한 줄을 다시 실행. 끝난 단계는 건너뜁니다 |

## 설치 — macOS

터미널에 붙여 넣습니다. Mac 암호를 물으면 입력하고, Docker Desktop이 약관을 물으면 동의합니다. 처음 20~40분.

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
```

앱이 뜨면 준비 카드의 **한 번에 준비** → Claude 또는 ChatGPT 계정으로 로그인. 중간에 멈추면 화면 안내대로 고친 뒤 같은 한 줄을 다시 실행합니다(끝난 단계는 건너뜀).

## 결과물과 내 폴더

- **결과물**: 봇이 만든 파일은 `문서/My-bot/output/<날짜>/`에 쌓입니다. 왼쪽 아래 **결과물 폴더**를 누르면 바로 열립니다.
- **연결된 폴더**: 봇 → **설정** 맨 위에 내 폴더를 넣으면 봇이 그 안의 파일을 읽고 고칩니다. 결과물 사본도 그 폴더의 `output/<날짜>/`에 저장됩니다. 자격 증명·`.env`·키 파일은 읽지 못합니다.

## 업데이트

- 새 버전이 나오면 앱 위쪽에 **업데이트** 버튼이 뜹니다. 누르면 받아서 다시 시작합니다. 대화와 설정은 그대로입니다.
- 버튼이 한 번도 뜬 적이 없으면(예전 방식으로 설치한 경우) 위의 설치 한 줄을 **한 번만** 다시 실행합니다. Windows는 먼저 작업 표시줄의 My-bot 아이콘 → **My-bot 종료**. 그다음부터는 버튼이 뜹니다.
- Windows에서 업데이트 버튼을 눌렀더니 "업데이트 도우미(PowerShell) 실행 실패 … (종료 코드 0)" 창이 뜨면, 그 앱의 업데이트 기능이 고장 난 버전입니다. 같은 방법(My-bot 종료 → 설치 한 줄)으로 **한 번만** 다시 설치하면 그다음부터는 버튼으로 업데이트됩니다.
- macOS에서 업데이트가 "빌드 중"에서 10분 넘게 멈춰 있으면 예전 버전의 버그입니다. My-bot을 끄고 터미널에서 `rm -rf ~/my-agent/.local-update/local-update-*`를 실행한 뒤 다시 열면 이어서 업데이트됩니다. 한 번 업데이트되면 다시 생기지 않습니다.

자세한 동작은 [설치·개발 문서의 업데이트](docs/INSTALL.md#업데이트)에 있습니다.
