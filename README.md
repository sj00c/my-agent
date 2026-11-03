<p align="center">
  <img src="web/public/my-bot.png" alt="" width="96">
</p>

<h1 align="center">My-bot</h1>

<p align="center">
  메일 확인부터 보고서·양식 작성까지, 내 PC에서 일하는 업무 비서<br>
  <sub>봇은 준비하고, 결정은 사람이 합니다</sub>
</p>

<p align="center">
  <img src="docs/images/hero.png" alt="바탕화면 곰과 대화 창" width="440">
</p>

<br>

## 한눈에 보기

- 새 메일을 먼저 읽고 할 일별로 정리
- 회신 초안, 보고서, 작성할 양식까지 미리 준비
- KIST 개조식 서식 그대로 한글 문서 작성
- 보내기·제출은 사람이 확인한 뒤에만 실행

<br>

## 할 수 있는 일

### 메일 정리
- 두레이 메일·업무·메신저 알림을 대신 확인
- 메일마다 회신 · 양식 작성 · 문서 작성 · 조사 · 참고로 분류
- 이전 메일과 관련 업무를 함께 찾아 맥락 파악
- 확인이 필요한 부분은 [확인 필요]로 따로 표시

### 보고서 · 양식
- KIST 보고서 서식의 한글(HWP·HWPX) 보고서 작성
- 받은 한글·파워포인트·엑셀 양식을 원래 모양 그대로 채움
- 원본은 그대로 두고 작성본을 따로 저장
- 조사 내용에는 실제로 확인한 출처만 사용

### 사람이 최종 결정
- 메일 발송, 일정 변경, 외부 전송 전에 확인 창 표시
- 받는 사람·제목·본문을 고친 뒤 허용 가능
- 실행한 내용은 모두 기록으로 남음

### 바탕화면 비서
- 바탕화면의 작은 곰을 눌러 바로 대화
- 단축키 하나로 화면 가운데 입력창 호출
- 확인할 일은 빨간 점, 새 답장은 숫자로 알림
- 파일 끌어다 놓기, 화면 캡처로 바로 첨부

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/approval.jpg" alt="보내기 전 확인 창" width="100%"><br><sub>보내기 전 확인</sub></td>
    <td width="50%" align="center"><img src="docs/images/quickbar.png" alt="빠른 입력창" width="100%"><br><sub>어디서든 빠른 입력</sub><br><br><img src="docs/images/bear.png" alt="바탕화면 곰" width="45%"><br><sub>새 답장 알림</sub></td>
  </tr>
</table>

### 여러 봇, 여러 도구
- 메일 담당, 보고서 담당처럼 역할별로 봇 구성
- 두레이, Google, Slack 등 필요한 서비스만 연결
- 정해진 시간에 반복할 일 예약

<br>

## 일하는 순서

**메일 도착** → **분류** → **초안 준비** → **사람 확인** → **회신**

<br>

## 시작하기

**Windows**
1. 받은 My-bot 폴더를 PC에 복사
2. My-bot 실행
3. 설정 › 준비 상태 › **한 번에 준비**
   - 관리자 확인 창이 뜨면 "예"
   - 재부팅 안내가 나오면 재부팅 후 다시 누르기 (멈춘 곳부터 이어서 진행)
4. Claude 또는 ChatGPT 계정으로 로그인

**Mac**
1. Docker Desktop 설치 후 실행
2. My-bot 실행
3. 설정 › 준비 상태에서 빠진 항목 확인
4. Claude 또는 ChatGPT 계정으로 로그인

<br>

## 안심하고 쓰기

- 대화와 파일은 내 PC에 저장
- 답을 만들 때 필요한 내용만 연결한 AI 서비스로 전달
- 비밀번호는 운영체제 보안 저장소에 보관, 봇에게 보이지 않음
- 봇은 PC와 분리된 작업 공간에서 실행

<br>

## 자주 묻는 질문

<details>
<summary>봇이 혼자 메일을 보내나요?</summary>
<br>

- 기본 설정에서는 보내지 않음. 보내기 전에 확인 창이 뜨고, 허용해야 실행됨
</details>

<details>
<summary>어떤 계정이 필요한가요?</summary>
<br>

- Claude(Pro·Max) 또는 ChatGPT 구독 계정 하나
- 두레이·Google 등은 필요한 것만 연결
</details>

<details>
<summary>한글 프로그램이 없어도 되나요?</summary>
<br>

- 문서 작성은 한글 없이도 가능
- 결과 확인에는 한글이 있으면 편리
</details>

<details>
<summary>'한 번에 준비'가 멈췄어요.</summary>
<br>

- 멈춘 이유가 화면에 표시됨
- 재부팅 안내였다면 재부팅 후 다시 누르면 이어서 진행
</details>

<br>

---

<p align="center"><sub>개발 문서 · <a href="docs/TECHNICAL.md">docs/TECHNICAL.md</a></sub></p>
