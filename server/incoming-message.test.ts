import assert from 'node:assert/strict';
import test from 'node:test';
import { incomingPlainText, parseIncomingMessage, previewIncomingBody } from '../web/src/incoming-message.js';

test('Dooray mail shows its recipient category, sender, subject, body and folded identifier without changing source text', () => {
  const raw = '[두레이 메일] 새 메일\n\n김도윤 <kim@example.test> · 오후 2:15\n제목: 발주 승인 요청\n거래처 발주를 오늘 확인해 주세요.\n메일 ID: mail-204';
  const message = parseIncomingMessage(raw);

  assert.equal(message.kind, 'dooray-mail');
  assert.equal(message.sender, '김도윤 <kim@example.test>');
  assert.equal(message.subject, '발주 승인 요청');
  assert.equal(message.body, '거래처 발주를 오늘 확인해 주세요.');
  assert.deepEqual(message.ids, [{ label: '메일 ID', value: 'mail-204' }]);
  assert.equal(message.raw, raw);
});

test('Dooray task extracts its work destination and author while keeping task text separate from its ID', () => {
  const raw = '[두레이 업무 · OPS 42]\n제목: 배포 일정 확인\n상태: 진행 중 · 나에게 배정됨\n업무 ID: task-42 · https://dooray.example/task-42\n\n새 업무 · 등록: 박민수 · 2026-12-29T10:00:00+09:00\n금요일 배포 가능 여부를 알려주세요.';
  const message = parseIncomingMessage(raw);

  assert.equal(message.kind, 'dooray-work');
  assert.equal(message.recipient, 'OPS 42');
  assert.equal(message.sender, '박민수');
  assert.equal(message.subject, '배포 일정 확인');
  assert.equal(message.body, '금요일 배포 가능 여부를 알려주세요.');
  assert.equal(message.ids[0]?.value, 'task-42 · https://dooray.example/task-42');

  const comment = parseIncomingMessage('[두레이 업무 · OPS 42]\n제목: 확인 요청\n상태: 진행 중 · 나를 멘션함\n업무 ID: task-43\n\n- 댓글 · 이수진 · 2026-12-29T10:05:00+09:00\n검토 결과를 알려주세요.');
  assert.equal(comment.sender, '이수진');
  assert.equal(comment.body, '검토 결과를 알려주세요.');
});

test('Dooray DM mention and HTML entities become readable text without exposing a link or loading an image', () => {
  const raw = '[두레이 메신저 · 운영 채널]\n\n이정민 · 오후 4:47\n[@나](dooray://org/members/member-7 "member") 확인 부탁해요.&lt;br&gt;&lt;span&gt;배포 전 로그를 봐 주세요.&lt;/span&gt;&lt;img src=&quot;https://tracker.example/pixel&quot; alt=&quot;첨부 이미지&quot;&gt;';
  const message = parseIncomingMessage(raw);

  assert.equal(message.kind, 'dooray-dm');
  assert.equal(message.recipient, '운영 채널');
  assert.equal(message.sender, '이정민');
  assert.equal(message.body, '@나 확인 부탁해요.\n배포 전 로그를 봐 주세요.첨부 이미지');
  assert.doesNotMatch(message.body, /dooray:\/\/|tracker\.example|<\/?(?:span|img|br)/i);

  const withLead = parseIncomingMessage('[두레이 메신저 · 개발 채널]\n\n── 앞 대화 ──\n이전 사람 · 오후 3:00\n배경 메시지\n\n── 나를 언급한 메시지 ──\n새 사람 · 오후 3:05\n확인 부탁합니다.');
  assert.equal(withLead.sender, '새 사람');
  assert.match(withLead.body, /이전 사람 · 오후 3:00[\s\S]*확인 부탁합니다/);
});

test('Gmail and other-recipient headers are parsed, and header-looking body text is kept', () => {
  const gmail = parseIncomingMessage('[Gmail 새 메일 · user@example.test]\nFrom: 서연 <seo@example.test>\nSubject: 회의 자료\nGmail message ID: gmail-9\n\n자료를 확인해 주세요.');
  assert.equal(gmail.kind, 'gmail');
  assert.equal(gmail.recipient, 'user@example.test');
  assert.equal(gmail.sender, '서연 <seo@example.test>');
  assert.equal(gmail.subject, '회의 자료');
  assert.equal(gmail.body, '자료를 확인해 주세요.');
  assert.deepEqual(gmail.ids, [{ label: 'Gmail message ID', value: 'gmail-9' }]);

  const other = parseIncomingMessage('[Webhook · #ops]\n받는 사람: 운영팀\n알림: 배포 상태\n본문입니다.\nFrom: 이 줄은 본문입니다.');
  assert.equal(other.kind, 'other');
  assert.equal(other.recipient, '운영팀');
  assert.equal(other.subject, undefined);
  assert.equal(other.body, '알림: 배포 상태\n본문입니다.\nFrom: 이 줄은 본문입니다.');
});

test('long bodies and quoted replies fold in the preview but keep the complete body', () => {
  const body = `${'새 내용 '.repeat(90)}\n> 이전에 보낸 답장\n두 번째 인용 줄`;
  const message = parseIncomingMessage(`[IMAP 새 메일 · me@example.test]\nFrom: 동료\nSubject: 답장\n\n${body}`);
  const preview = previewIncomingBody(message.body);

  assert.equal(message.body, body);
  assert.equal(preview.folded, true);
  assert.equal(preview.quote, true);
  assert.ok(preview.text.length <= 520);
});

test('entities, HTML tags, bidi controls and bare Dooray URLs never become rendered markup', () => {
  const text = incomingPlainText('&lt;span&gt;A&amp;B&lt;/span&gt;&lt;br/&gt;&lt;img src="https://x.invalid" alt="photo"/&gt; [민지](dooray://org/members/secret "member") dooray://org/members/secret \u202E');
  assert.equal(text, 'A&B\nphoto 민지 두레이 링크');
  assert.doesNotMatch(text, /<|dooray:\/\/|x\.invalid|\u202E/);
});
