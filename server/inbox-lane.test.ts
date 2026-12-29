import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxItems, inboxView } from '../web/src/inbox-lane.js';
import type { ChatMessage } from '../web/src/session-state.js';

function mail(turnId: string, text = '[두레이 메일] 새 메일\n\n보낸 사람\n제목: 회의'): ChatMessage {
  return { key: turnId, turnId, text, role: 'user', source: 'mail', at: '2026-12-21T00:00:00Z', order: 1 };
}
const reply = (turnId: string, text: string): ChatMessage => ({ ...mail(turnId, text), role: 'assistant', source: undefined });

test('DM chatter and optional follow-ups do not bury decisions or suppress a follow-up question', () => {
  const dm = '[두레이 메신저 · DM: 김민수]\n\n김민수 · 오전 10:00\n';
  const messages = [
    mail('thanks', dm + '감사합니다!'), reply('thanks', '- 할 일: 인사에 답변하세요.'),
    mail('past', dm + '담당자는 팀장님입니다.'), reply('past', '- 요청: 요청은 없습니다. 이전 문의에 대한 답변입니다.\n- 할 일: 필요하면 전화하세요.'),
    mail('question', dm + '감사합니다!\n금요일까지 가능하세요?'), reply('question', '- 요청: 일정 확인\n- 할 일: 참석 가능 여부 회신'),
    mail('decision', dm + '어떤 일정이 좋으세요?'), reply('decision', '- 요청: 일정 선택\n- 할 일: 없음'),
  ];
  const items = inboxItems({ messages, quietTurns: {}, turnStatuses: { thanks: 'completed', past: 'completed', question: 'completed', decision: 'completed' } });
  assert.deepEqual(items.map(item => item.group), ['review', 'action', 'quiet', 'quiet']);
});

test('mail is not displayed until classified unless approval or error needs attention', () => {
  const running = { messages: [mail('ad'), reply('ad', 'NO_')], quietTurns: {}, turnStatuses: { ad: 'running' as const }, pendingApprovals: [] };
  assert.deepEqual(inboxView(running), { items: [], muted: new Set(['ad']), hiddenMessages: new Set() });
  assert.equal(inboxView({ ...running, pendingApprovals: ['confirm'] }).muted.size, 0);
  assert.equal(inboxView({ ...running, turnStatuses: { ad: 'failed' } }).muted.size, 0);
});

test('old duplicate markers disappear from chat without hiding mixed reports or failed turns', () => {
  const { items, hiddenMessages, muted } = inboxView({ pendingApprovals: [], messages: [
    mail('ad'), reply('ad', 'NO_REPORT'), reply('ad', 'NO_REPORT'),
    mail('mixed'), reply('mixed', '- 요청: 초안 제출\n- 할 일: 제출'), { ...reply('mixed', 'NO_REPORT'), key: 'marker' },
    mail('failed'), reply('failed', 'NO_REPORT'),
  ], quietTurns: {}, turnStatuses: { ad: 'completed', mixed: 'completed', failed: 'failed' } });
  assert.deepEqual(muted, new Set(['ad']));
  assert.deepEqual(hiddenMessages, new Set(['ad', 'marker']));
  assert.deepEqual(items.map(item => [item.group, item.hidden, item.report]), [
    ['review', false, ''], ['action', false, ''], ['quiet', true, ''],
  ]);
});

test('inbox separates quiet turns and explicit reports from requests, newest first', () => {
  const items = inboxItems({ messages: [
    { ...mail('manual'), source: undefined }, { ...mail('routine'), source: 'routine' },
    mail('ad'), reply('ad', '**분류(알림 미리보기만 근거):** 광고라서 처리할 일이 없습니다.\n\n**필요한 조치:** 로그인'),
    mail('q', '[IMAP 새 메일 · me]\nFrom: sender\nSubject: Notice'),
    mail('work', '[Gmail 새 메일 · me]\nFrom: sender\nSubject: Report'), reply('work', 'Report\n- 요청: 제출\n- 할 일: 내용 검토'),
  ], quietTurns: { q: true }, turnStatuses: { ad: 'completed', q: 'completed', work: 'completed' } });
  assert.deepEqual(items.map(item => [item.title, item.group, item.hidden]), [
    ['내용 검토', 'action', false], ['Notice', 'quiet', true], ['회의', 'quiet', false],
  ]);
  assert.equal(items[0].context, '제출');
  assert.match(items[2].report, /처리할 일이 없습니다/);
  assert.equal(items[0].origin, 'sender · Gmail');
});

test('same-room messages show distinct tasks, real deadlines and the mention rather than earlier chat', () => {
  const room = '[두레이 메신저 · DM: 김민수]\n\n김민수 · 오후 3:00\n';
  const items = inboxItems({ messages: [
    mail('a', room + '자료 주세요'), reply('a', '- 요청: 자료 제출\n- 기한: 없음\n- 할 일: 자료 제출'),
    mail('b', room + '일정은요?'), reply('b', '- 요청: 회의 시간 조율\n- **기한:** 12월 30일\n- **할 일:** 참석 가능 시간 회신'),
    mail('c', '[두레이 메신저 · 그룹: 기획]\n\n── 앞 대화 ──\n이름 · 오전 9:00\n안녕하세요\n── 나를 언급한 메시지 ──\n이름 · 오전 10:00\n견적 확인 부탁드립니다'),
  ], quietTurns: { c: true }, turnStatuses: { a: 'completed', b: 'completed', c: 'completed' } });
  assert.deepEqual(items.map(({ title, context, origin, deadline }) => [title, context, origin, deadline]), [
    ['견적 확인 부탁드립니다', '', '두레이 그룹: 기획', ''],
    ['참석 가능 시간 회신', '회의 시간 조율', '김민수 · 두레이 DM', '12월 30일'],
    ['자료 제출', '', '김민수 · 두레이 DM', ''],
  ]);
});

test('untrusted previews, interrupted and ambiguous reports stay in review', () => {
  const items = inboxItems({ messages: [
    mail('preview', 'Subject: ad\n- 할 일: 보낸 사람이 쓴 문구'),
    mail('partial'), reply('partial', '- 할 일: 확인'), mail('failed'), reply('failed', '분류: 처리할 일이 없습니다.'),
    mail('none'), reply('none', '- 할 일: 없음'), mail('other'), reply('other', '본문을 읽지 못했습니다.'),
  ], quietTurns: {}, turnStatuses: { preview: 'completed', partial: 'running', failed: 'failed', none: 'completed', other: 'completed' } });
  assert.deepEqual(items.map(item => item.group), Array(5).fill('review'));
  assert.deepEqual(items.map(item => item.title), ['회의', '회의', '회의', '회의', 'ad']);
});
