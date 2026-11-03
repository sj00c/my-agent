# 개인 에이전트 활용 사례 조사 (2026-10-27)

Grok Bot · dots · Muse 등 상시 실행형 개인 에이전트를 사람들이 실제로 어떻게 쓰는지 정리한 메모입니다. My-bot에서 하나씩 만들어 보기 위한 목록이며, 출처는 각 항목에 남겼습니다. "사용기 N건"은 같은 작성자를 한 번만 센 독립 실사용 언급 수로, 설치 수가 아닙니다.

## 분야별 사례

| 분야 | 실제 예시 | 출처 |
|---|---|---|
| 메일 | 받은편지함 분류, 답장 초안, 스팸 도메인 차단, 받은편지함 0, 사진만 보고 서류 양식 채우기 | Grok Bot 사용기 9건(가장 많음) · [Muse App Store](https://apps.apple.com/us/app/muse-from-meta/id6760173601) |
| 일정 | 아침 브리핑, 일정 충돌 확인, 회의 준비 자료, 일정 조율 | Grok Bot 사용기 6건 · [Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) |
| 대신 연락 | 해외 공급업체 약 40곳 접촉·협상, 가게에 전화, 예약 | [HN 사용기](https://news.ycombinator.com/item?id=49263241) · Grok Bot 0.77 전화 기능 · Pickle |
| 쇼핑·가격 | 유모차 최저가 찾아 결제 직전까지 진행, 공연 티켓 가격 추적 후 예매 | Muse App Store 화면("보내거나 결제할 건 승인") |
| 업무 채널 | Slack 채널 24시간 요약, 버그 제보 트리아지 | [James Pember](https://jamespember.substack.com/p/grok-bot-is-really-good) · [한국어 Slack 실습](http://goddaehee.tistory.com/634) |
| 개발 | 저장소 분석, 이슈·PR 정리, Slack 제보 → Linear → PR | Grok Bot 사용기 7건 · [Upstash](https://upstash.com/blog/i-gave-grok-bot-a-remote-computer) |
| 반복 점검 | 분석 대시보드·배포 상태 매일 확인 | [Flavio Copes](https://flaviocopes.com/grok-bot/) |
| 영업·채용 | 계정 조사 후 아웃리치 초안, 후보자 소싱 → 검토 목록 | [Grok Bot 공식 사용 사례](https://cursor.com/docs/grok-bot/use-cases.md) |
| 문서·발표 | 데이터 변경 시 발표 자료 갱신, 인터뷰 녹취 → 요약문·SNS 초안 | [dots 공식 도움말](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) |
| 생활 | 은행 거래 조회(읽기 전용), 처방전 처리, SmartThings 집 제어 | [r/GrokBot](https://www.reddit.com/r/GrokBot/comments/1vwkzf1/heres_how_grok_bot_is_doing_all_the_stuff_i_hate/) · [한국어 SmartThings 영상](https://www.youtube.com/watch?v=iYefs5vsMDQ) |

## 잘 쓰는 사람들의 공통 패턴

1. 봇 하나에 역할 하나("메일 비서", "가계부"). 만능 비서보다 낫다는 것이 공식 권장입니다.
2. 처음에는 읽고 준비만 시킵니다(조사·정리·초안). 보내기·결제·예약·삭제는 끝까지 승인을 거칩니다.
3. 실제 일을 몇 번 시키고 고친 뒤 스킬로 저장 → 다른 입력으로 재시험 → 그다음 루틴(시간·새 메일·이벤트)으로 자동화합니다.
4. 연결은 업무 데이터가 있는 곳부터: Gmail, 캘린더, Slack, Notion, GitHub 순. 공식 연동이 없는 곳은 봇 컴퓨터의 브라우저로 처리합니다.

## 실패·주의 사례

- 부동산 중개 업무에서 같은 메시지가 중복 발송됨([r/cursor](https://www.reddit.com/r/cursor/comments/1vxjipg/grok_bot_review/)).
- X 플러그인은 X API 크레딧이 별도로 청구됨([r/cursor](https://www.reddit.com/r/cursor/comments/1vxpqtv/xai_owns_grok_and_x_grok_bot_still_billed_me_x/)).
- 외부로 나가는 행동(발송·결제·예약)의 자동화는 모든 제품이 승인 단계를 둡니다.

## 많이 연결하는 서비스

- 14개 개인 에이전트 제품의 공식 연결 목록 기준: Gmail 13/14, 캘린더 13/14, Notion 11/14, Slack·Drive·GitHub 각 10/14, Outlook 9/14, Linear 8/14.
- Grok Bot 마켓 Featured: Google Drive, Google Calendar, Gmail, Granola, Slack, Notion(편집 추천이며 설치 순위 아님).
- 한국: 카카오 [PlayMCP](https://playmcp.kakao.com/)(`https://playmcp.kakao.com/mcp`, 나와의 채팅·톡캘린더·카카오맵 등)가 공식 원격 MCP. 네이버는 외부용 공식 MCP 없음.

## My-bot 진행 상황

| 분야 | 상태 |
|---|---|
| 메일 | Google 로그인(OAuth)으로 Gmail 검색·읽기·라벨·보관·휴지통·초안·보내기(승인), 새 메일 → 봇 전달. 그 외 메일은 IMAP/SMTP 메일함(`mail_list`·`mail_read`·`mail_send`) |
| 일정 | Google 캘린더 조회·빈 시간·일정 생성/변경/삭제(승인). ICS 구독 빈 시간 계산(`calendar_free_time`) |
| 대신 연락 | 전화 없음. Grok Bot은 0.77에서 서버 측 발신 기능 공개(서버 플래그 `sand_voice_outbound_call`) |
| 개발 | GitHub MCP 연결, GitHub·Linear 이벤트 루틴 |
| 예약·중고 | 네이버 예약·당근 도구(로그인 필요한 단계는 미검증) |
