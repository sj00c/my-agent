# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

메일(두레이·Gmail·IMAP)과 두레이 업무로 들어온 요청을 봇이 맡아, 바로 쓸 수 있는 결과물로 만듭니다.

- 회신 초안
- 한글 보고서
- 받은 양식의 작성본 (HWPX 양식 칸에 영수증·사진도 넣음)

## 동작 방식

- **계정**: Claude·ChatGPT 구독으로 동작. API 키 필요 없음.
- **격리**: 대화와 파일은 이 PC에만 남음. 봇은 PC와 분리된 Docker 컨테이너에서 실행.
- **실행 전에 묻는 일**:
  - 메일 발송·게시·삭제
  - 기억·스킬·자동화 저장, 커넥터 변경, 다른 봇에게 넘기기
  - 이 PC에서 파일을 지우는 명령
  - 이 PC의 기존 파일을 덮어쓰는 복사, 자격 증명·키 파일 가져오기
- **묻지 않는 일**: 봇 작업 폴더 안 만들기·저장, 메일 초안, 이 PC의 그 밖의 명령과 파일 복사.
- **비밀값**: 웹 로그인·API 키는 macOS 키체인(Windows는 자격 증명 관리자)에 보관. 봇은 값을 볼 수 없음. **설정 → 계정**에서 관리.

## 설치 — Windows

**처음 설치할 때** 작업 관리자 → 성능 → CPU에서 **가상화: 사용**을 확인하세요. 꺼져 있으면 BIOS/UEFI에서 Intel VT-x 또는 AMD SVM을 켜세요. C 드라이브에 30GB 이상이 필요합니다. 이미 설치했다면 [업데이트](#업데이트)를 보세요.

**1. 일반 PowerShell**에서 실행하세요.

```powershell
irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
```

설치기가 앱을 빌드하고 필요한 경우 WSL과 Docker Desktop을 설치합니다. 관리자 확인 창에서 **예**를 누르세요. 다시 시작하라는 안내가 나오면 Windows를 재시작하세요. WSL 기능을 켠 뒤에는 다음 로그인 때 설치가 이어지며 Docker 설치 후 한 번 더 재시작할 수 있습니다.

**2. Docker Desktop**을 열고 약관에 동의한 뒤 **Engine running**을 기다리세요. 로그인·설문은 건너뛰어도 됩니다.

**3. My-bot**을 열고 준비 카드의 **한 번에 준비**(봇 이미지, 10~30분)를 누른 뒤 Claude 또는 ChatGPT 계정으로 로그인하세요.

<details>
<summary>WSL 자동 설치가 실패한 경우만: 수동 설정</summary>

PowerShell을 **관리자 권한으로 실행**하고:

```powershell
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
```

끝나면 Windows를 **다시 시작**합니다.

다시 관리자 PowerShell에서:

```powershell
wsl --update --web-download
wsl --set-default-version 2
```

완료되면 일반 PowerShell에서 1단계를 다시 실행하세요.
</details>

### 막히면

| 화면에 뜬 것 | 할 일 |
|---|---|
| Virtual Machine Platform is not enabled | 가상화 설정과 재시작 여부를 확인하고 위 WSL 수동 설정 참고 |
| WSL needs updating / WSL 2 installation is incomplete | 관리자 PowerShell에서 `wsl --update --web-download` |
| not in the docker-users group | 관리자 PowerShell에서 `net localgroup docker-users "$env:USERDOMAIN\$env:USERNAME" /add` 후 로그아웃·로그인 |
| Docker 엔진이 안 켜짐 | `wsl --shutdown` 후 Docker Desktop 다시 열기 |
| 봇 실행 이미지 준비 실패 | **설정 → 시스템 → 시스템 상태 → 봇 실행 이미지**에서 오류 안내와 **작업 기록**을 확인합니다. 포함된 이미지가 손상됐고 **이미지 만들기**가 표시되면 앱을 재설치하지 않고 새로 만들 수 있습니다. |
| Electron download stalled / exceeded | GitHub Releases 다운로드가 가능한지 프록시·방화벽을 확인한 뒤 1단계를 다시 실행하세요. 검증된 Electron 파일은 재사용합니다. |

## 설치 — macOS

터미널에 붙여 넣습니다. Mac 암호를 물으면 입력하고, Docker Desktop이 약관을 물으면 동의합니다. 처음 20~40분.

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
```

앱이 뜨면 준비 카드의 **한 번에 준비** → Claude 또는 ChatGPT 계정으로 로그인. 중간에 멈추면 화면 안내대로 고친 뒤 같은 한 줄을 다시 실행합니다(끝난 단계는 건너뜀).

## Horizon 동향 조사 (선택)

슬래시 없이 “Horizon으로 국내 로봇 산업 동향 조사해줘”라고 요청해도 됩니다. 내장 스킬이 켜진 봇에서는 질문에 맞춰 모델이 스킬을 선택합니다. “웹 검색만”이라고 지정하면 Horizon을 사용하지 않도록 안내합니다.

`/horizon 국내 로봇 산업 동향`은 내장 스킬입니다. Horizon 서버는 앱에 포함되지 않습니다. Windows 또는 Mac에서 `uv`와 [설정을 마친 Horizon 프로젝트](https://github.com/Thysrael/Horizon/blob/main/src/mcp/integration.md)를 준비한 뒤 **확장 → 플러그인 → Horizon**에서 `pyproject.toml`이 있는 프로젝트 폴더를 지정하고 실행을 승인하세요. Windows에서는 `uv.exe`가 필요합니다. `uv run horizon-mcp`가 사용자 권한으로 실행되며 의존성을 내려받을 수 있습니다. 수집 결과는 Horizon에 남고, 현재 봇이 질문에 맞는 근거를 선별합니다. 일반 웹 조사에는 연결 없이 `/research`를 쓸 수 있습니다.

## 결과물과 내 폴더

- **결과물**: 봇이 만든 파일은 `문서/My-bot/output/<날짜>/`에 쌓입니다. **서류함 → 결과물 폴더 열기**를 누르면 바로 열립니다.
- **연결된 폴더**: **봇 설정 → 참고 자료**에서 내 폴더를 넣으면 봇이 그 안의 파일을 읽고 고칩니다. 결과물 사본도 그 폴더의 `output/<날짜>/`에 저장됩니다. 자격 증명·`.env`·키 파일은 읽지 못합니다.

## 업데이트

새 버전이 나오면 앱 위쪽에 **업데이트** 버튼이 뜹니다. 누르면 받아서 다시 시작하고, 대화와 설정은 그대로입니다.

Windows 설치 명령을 다시 실행해도 설치 파일이 현재 소스와 일치하면 앱을 다시 빌드하지 않습니다. `already running`이면 실행 중인 앱을 그대로 쓰세요. 종료된 앱은 설치기가 시작합니다. Git 다운로드 완료만으로는 설치 성공이 아닙니다.

| 이럴 때 | 할 일 |
|---|---|
| 버튼이 한 번도 뜬 적 없음 (예전 방식 설치) | 작업이 끝나면 위의 설치 한 줄을 일반 PowerShell에서 **한 번** 다시 실행. 같은 폴더의 이전 My-bot은 설치 중 종료됩니다. |
| Windows: 포트 4318 오류 | 표시된 PID를 작업 관리자 → 세부 정보에서 확인하세요. 다른 앱이나 별도 서버라면 해당 프로그램에서 정상 종료한 뒤 다시 실행하세요. |
| Windows: "업데이트 도우미(PowerShell) 실행 실패 … (종료 코드 0)" | 업데이트 기능이 고장 난 예전 버전. 위와 같이 **한 번만** 다시 설치 |
| macOS: "빌드 중"에서 10분 넘게 멈춤 | 예전 버전의 버그. My-bot을 끄고 터미널에서 `rm -rf ~/my-agent/.local-update/local-update-*` 실행 후 다시 열기 |

Windows 명령 프롬프트(CMD)에서는 `powershell -NoProfile -Command "irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex"`를 실행하세요. `My-bot … is ready`와 버전이 표시되면 새 서버까지 확인된 것입니다. 다시 시작 안내가 뜨면 먼저 Windows를 재시작하세요.

자세한 동작은 [설치·개발 문서의 업데이트](docs/INSTALL.md#업데이트)에 있습니다.
