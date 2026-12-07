# My-bot

내 PC에서 돌아가는 업무 에이전트입니다. macOS·Windows 데스크톱 앱입니다.

[English](README.en.md) · [자세한 설치·개발](docs/INSTALL.md) · [기술 문서](docs/TECHNICAL.md)

두레이 메일과 업무로 들어온 요청을 봇이 맡아 처리합니다. 회신 초안, 한글 보고서, 받은 양식의 작성본처럼 바로 쓸 수 있는 결과물을 만듭니다.

- Claude와 ChatGPT 구독 계정으로 동작하며 API 키가 필요 없습니다.
- 대화와 파일은 이 PC에만 남고, 봇은 PC와 분리된 Docker 컨테이너에서 실행됩니다.
- 메일 발송이나 외부 전송처럼 밖으로 나가는 일은 실행 전에 사람에게 묻습니다.

## 설치 (Windows)

**PowerShell**(cmd 아님, 관리자 아님)에 아래를 붙여 넣습니다. `<아이디>`는 본인 GitHub 아이디입니다.

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force
if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null; Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser; Repair-WinGetPackageManager -Latest -Force }
winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
git clone -b main https://<아이디>@github.com/sj00c/my-agent.git $HOME\my-agent
& $HOME\my-agent\scripts\install-windows.ps1
```

- `git clone` 때 GitHub 로그인 창이 한 번 뜹니다.
- 설치 스크립트가 Node.js·Python을 설치하고 앱을 빌드한 뒤 실행합니다(몇 분).
- 앱이 뜨면 준비 카드의 **한 번에 준비**를 누릅니다. WSL·Docker Desktop·봇 이미지를 설치합니다(관리자 확인 한 번, 재시작 한 번, 이미지 10~30분). 재시작 뒤 My-bot을 열면 남은 준비를 이어서 합니다.
- Claude 또는 ChatGPT 계정으로 로그인하면 끝입니다. 이후 새 버전은 앱 머리글의 업데이트 버튼으로 받습니다.

## 설치 (macOS)

Xcode 명령줄 도구(`xcode-select --install`), [Homebrew](https://brew.sh), [Node.js](https://nodejs.org) 22.18 이상, [Docker Desktop](https://www.docker.com/products/docker-desktop/), [python.org](https://www.python.org/downloads/)의 Python 3.10 이상을 설치한 뒤:

```sh
brew install gh && gh auth login   # GitHub.com → HTTPS → 브라우저 로그인
git clone https://github.com/sj00c/my-agent.git
cd my-agent
npm ci
npm run runner:build
npm run computer:build
npm run desktop
```
