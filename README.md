# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

두레이 메일과 업무로 들어온 요청을 봇이 맡아 처리합니다. 회신 초안, 한글 보고서, 받은 양식의 작성본처럼 바로 쓸 수 있는 결과물을 만듭니다.

- Claude와 ChatGPT 구독 계정으로 동작하며 API 키가 필요 없습니다.
- 대화와 파일은 이 PC에만 남고, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.
- 메일 발송이나 외부 전송처럼 밖으로 나가는 일은 실행 전에 사람에게 묻습니다.

## 설치

아래 한 줄을 붙여 넣으면 필요한 프로그램부터 앱 실행까지 알아서 합니다.

**Windows** — PowerShell(관리자 아님)

```powershell
irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
```

**macOS** — 터미널

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot-mac.sh)"
```

### 설치 중에 할 일

| | Windows | macOS |
|---|---|---|
| 1 | 관리자 확인 창이 뜨면 **예** | Mac 암호 입력 |
| 2 | WSL·Docker Desktop 설치가 끝나면 Windows 재시작 → 바탕화면의 **My-bot** 열기 → 준비 카드의 **한 번에 준비**(봇 이미지) | Docker Desktop이 약관을 물으면 동의 |
| 3 | Claude 또는 ChatGPT 계정으로 로그인 | Claude 또는 ChatGPT 계정으로 로그인 |
| 걸리는 시간 | 설치 스크립트 10~20분(Docker 600MB 포함), 봇 이미지 10~30분 | 처음 20~40분 |

### 설치한 뒤

- 새 버전이 나오면 앱 머리글에 업데이트 버튼이 뜹니다. 누르면 받아서 다시 시작합니다.
- 설치가 중간에 멈추면 화면의 안내대로 고친 뒤 같은 한 줄을 다시 실행합니다. 끝난 단계는 건너뜁니다.
- 대화와 설정은 다시 설치해도 남습니다.
