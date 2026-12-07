# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

두레이 메일과 업무로 들어온 요청을 봇이 맡아 처리합니다. 회신 초안, 한글 보고서, 받은 양식의 작성본처럼 바로 쓸 수 있는 결과물을 만듭니다.

- Claude와 ChatGPT 구독 계정으로 동작하며 API 키가 필요 없습니다.
- 대화와 파일은 이 PC에만 남고, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.
- 메일 발송이나 외부 전송처럼 밖으로 나가는 일은 실행 전에 사람에게 묻습니다.

## 설치 (Windows)

1. GitHub에 로그인한 브라우저에서 [install-my-bot.cmd](https://github.com/sj00c/my-agent/raw/main/scripts/install-my-bot.cmd)를 받아 더블클릭합니다. 보안 경고가 뜨면 **실행**(또는 **추가 정보 → 실행**)을 누릅니다.
2. GitHub 아이디를 물으면 입력하고, 뜨는 GitHub 로그인 창에서 로그인합니다. 그다음은 알아서 Git·Node.js·Python을 설치하고 앱을 빌드해 실행합니다(몇 분).
3. 앱이 뜨면 준비 카드의 **한 번에 준비**를 누릅니다. WSL·Docker Desktop·봇 이미지를 설치합니다(관리자 확인 한 번, 재시작 한 번, 이미지 10~30분). 재시작 뒤 My-bot을 열면 남은 준비를 이어서 합니다.
4. Claude 또는 ChatGPT 계정으로 로그인하면 끝입니다. 이후 새 버전은 앱 머리글의 업데이트 버튼으로 받습니다.

중간에 멈추면 원인을 고친 뒤 같은 파일을 다시 더블클릭합니다. 끝난 단계는 건너뜁니다.

## 설치 (macOS)

1. GitHub에 로그인한 브라우저에서 [install-my-bot-mac.sh](https://github.com/sj00c/my-agent/raw/main/scripts/install-my-bot-mac.sh)를 받습니다.
2. 터미널에서 실행합니다.

   ```sh
   bash ~/Downloads/install-my-bot-mac.sh
   ```

3. Mac 암호를 물으면 입력하고, GitHub 로그인은 브라우저에서 합니다. Homebrew·Node.js·Docker Desktop·Python·봇 이미지를 설치하고 앱을 빌드해 실행합니다(처음엔 20~40분). Docker Desktop이 약관을 물으면 동의합니다.
4. Claude 또는 ChatGPT 계정으로 로그인하면 끝입니다.
