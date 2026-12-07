# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

두레이 메일과 업무로 들어온 요청을 봇이 맡아 처리합니다. 회신 초안, 한글 보고서, 받은 양식의 작성본처럼 바로 쓸 수 있는 결과물을 만듭니다.

- Claude와 ChatGPT 구독 계정으로 동작하며 API 키가 필요 없습니다.
- 대화와 파일은 이 PC에만 남고, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.
- 메일 발송이나 외부 전송처럼 밖으로 나가는 일은 실행 전에 사람에게 묻습니다.

## 설치

아래 한 줄을 붙여 넣으면 필요한 프로그램부터 앱 실행까지 알아서 합니다. 이 저장소에 초대된 GitHub 계정이 필요합니다.

**Windows** — PowerShell(관리자 아님)

```powershell
irm https://gist.githubusercontent.com/sj00c/835f6ad6891b44e76bac91e0c668a41d/raw/install-my-bot.ps1 | iex
```

**macOS** — 터미널

```sh
bash -c "$(curl -fsSL https://gist.githubusercontent.com/sj00c/835f6ad6891b44e76bac91e0c668a41d/raw/install-my-bot-mac.sh)"
```

### 설치 중에 할 일

| | Windows | macOS |
|---|---|---|
| 1 | GitHub 아이디 입력, GitHub 로그인 창에서 로그인 | Mac 암호 입력, 브라우저에서 GitHub 로그인 |
| 2 | 앱이 뜨면 준비 카드의 **한 번에 준비** → 관리자 확인 → Windows 재시작 → My-bot 다시 열기 | Docker Desktop이 약관을 물으면 동의 |
| 3 | Claude 또는 ChatGPT 계정으로 로그인 | Claude 또는 ChatGPT 계정으로 로그인 |
| 걸리는 시간 | 앱 빌드 몇 분, 봇 이미지 10~30분 | 처음 20~40분 |

### 설치한 뒤

- 새 버전이 나오면 앱 머리글에 업데이트 버튼이 뜹니다. 누르면 받아서 다시 시작합니다.
- 설치가 중간에 멈추면 화면의 안내대로 고친 뒤 같은 한 줄을 다시 실행합니다. 끝난 단계는 건너뜁니다.
- 대화와 설정은 다시 설치해도 남습니다.
