import test from 'node:test';
import assert from 'node:assert/strict';
import { activityNotice, initiativeNotice, mailOwnerNotice, routineEventNotice, suggestionNotice, sweepNotice } from '../desktop/notification-text.js';

const due = (deadline: string) => `D(${deadline})`;

test('a user turn says the answer arrived, titled and grouped by bot, one id per kind', () => {
  assert.deepEqual(activityNotice('s1', 'completed', { bot: '네이버 봇', source: 'user' }, true, due), { title: '네이버 봇', groupId: 's1', id: 's1:completed', body: '답변 도착' });
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'other' }, false, due)?.body, 'Reply ready');
  assert.equal(activityNotice('s1', 'completed', {}, true, due)?.title, 'My-bot');
});

test('a routine names itself; one without a name still says it finished', () => {
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'routine', routine: '아침 브리핑' }, true, due)?.body, '정기 실행 끝: 아침 브리핑');
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'routine', routine: null }, true, due)?.body, '정기 실행 끝');
});

test('a mail turn notifies only with a filed request, showing title and deadline', () => {
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'mail', mail: null }, true, due), null);
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'mail', mail: { title: '평가자료', deadline: null } }, true, due)?.body, '회신 초안 준비: 평가자료');
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'mail', mail: { title: '평가자료', deadline: 'X' } }, true, due)?.body, '회신 초안 준비: 평가자료 · 마감 D(X)');
  assert.equal(activityNotice('s1', 'completed', { bot: 'A', source: 'mail', mail: { title: 'T', deadline: 'X' } }, false, due)?.body, 'Reply draft ready: T · due D(X)');
});

test('approval is its own kind and always notifies', () => {
  assert.deepEqual(activityNotice('s1', 'approval', { bot: 'A', source: 'mail' }, true, due), { title: 'A', groupId: 's1', id: 's1:approval', body: '승인 필요' });
});

test('a sweep lists up to three closed requests with reasons, then the count of the rest', () => {
  const closed = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `요청${i + 1}`, reason: `사유${i + 1}` }));
  assert.equal(sweepNotice({ at: 'a', closed: [] }, true), null);
  assert.deepEqual(sweepNotice({ at: 'a', closed: closed(2) }, true), { title: '받은 요청 정리', groupId: 'cabinet-sweep', body: '- 요청1 (사유1)\n- 요청2 (사유2)' });
  assert.equal(sweepNotice({ at: 'a', closed: closed(3) }, true)?.body, '- 요청1 (사유1)\n- 요청2 (사유2)\n- 요청3 (사유3)');
  assert.equal(sweepNotice({ at: 'a', closed: closed(5) }, true)?.body, '- 요청1 (사유1)\n- 요청2 (사유2)\n- 요청3 (사유3)\n외 2건');
  assert.equal(sweepNotice({ at: 'a', closed: closed(4) }, false)?.body.split('\n').pop(), '+1 more');
});

test('a routine event notice is titled with the bot and replaces the bot\'s older one', () => {
  assert.deepEqual(routineEventNotice({ sessionId: 's1', bot: '현황 봇', text: 'Mentions: 이벤트 3건을 실행하지 않음 (조건을 확인하지 못했습니다)' }), { title: '현황 봇', body: 'Mentions: 이벤트 3건을 실행하지 않음 (조건을 확인하지 못했습니다)', groupId: 's1', id: 's1:routine-events' });
  assert.equal(routineEventNotice({ sessionId: 's1', bot: '', text: 'x' }).title, 'My-bot');
});

test('new 다시 연결 cards are one app notice: up to three titles, then a count', () => {
  assert.equal(initiativeNotice([], true), null);
  assert.deepEqual(initiativeNotice(['Google 다시 로그인 필요: a@b.c'], true), { title: '다시 연결 필요 1건', body: '- Google 다시 로그인 필요: a@b.c', groupId: 'my-bot', id: 'my-bot:initiative' });
  assert.equal(initiativeNotice(['1', '2', '3', '4', '5'], true)?.body, '- 1\n- 2\n- 3\n외 2건');
});

test('new 제안 cards are one notice per bot: up to three titles, then a count', () => {
  assert.equal(suggestionNotice('bot-1', [], true), null);
  assert.deepEqual(suggestionNotice('bot-1', ['아침 요약'], true), { title: '제안 1건', body: '- 아침 요약', groupId: 'bot-1', id: 'bot-1:initiative' });
  assert.equal(suggestionNotice('bot-1', ['1', '2', '3', '4'], false)?.title, '4 suggestions');
  assert.equal(suggestionNotice('bot-1', ['1', '2', '3', '4'], true)?.body, '- 1\n- 2\n- 3\n외 1건');
});

test('mail handed back to the inbox is one app notice: subject and reason, up to three, then a count', () => {
  assert.equal(mailOwnerNotice([], true), null);
  assert.deepEqual(mailOwnerNotice([{ subject: '견적 요청', reason: '주간 보고 루틴이 실행하지 못함: 승인 시간 초과' }], true), { title: '메일 처리 변경 1건', body: '- 견적 요청 (주간 보고 루틴이 실행하지 못함: 승인 시간 초과)', groupId: 'my-bot', id: 'my-bot:mail-owners' });
  assert.equal(mailOwnerNotice([1, 2, 3, 4].map(n => ({ subject: n === 2 ? '' : `S${n}`, reason: 'r' })), true)?.body, '- S1 (r)\n- (제목 없음) (r)\n- S3 (r)\n외 1건');
});
