import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, SubmitOptions, ToolResult } from './feature-context.js';
import { installGoalGuard, parseJudgeReply, type GoalJudgeModel } from './goal-guard.js';
import { Store } from './store.js';
import { taskRegistry } from './tasks.js';
import { z } from 'zod';

const MAIL = '제목: Physical AI 동향 검토 요청\n보낸 사람: 박팀장 <park@example.invalid>\n\n미국 Physical AI 정책 뉴스에 대한 우리 연구단 입장을 금요일까지 2쪽 보고서로 주세요.\n\n> 이전 메일: 지난주 회의에서 휴머노이드 분야는 제외하기로 했습니다.';
const faithful = { verdict: 'faithful', missing: [], added: [], misread: [], note: '요청과 일치' };
const onTrack = (statuses: ('met' | 'partial' | 'unmet')[], verdict = 'on_track') => ({ verdict, criteria: statuses.map((status, index) => ({ criterion: `c${index + 1}`, status, note: '' })), drift: [], missing: [], next: '다음' });
const IMAP = '제목: 회의록 정리 요청\n보낸 사람: Dan <dan@example.invalid>\n\n지난 회의록을 1쪽으로 정리해 주세요. 관련 기사도 찾아 붙여 주세요.';
const IMAP_KEY = 'imap:acct-1:1700:42';
const GMAIL = '제목: 견적서 요청\n보낸 사람: Carol <carol@example.invalid>\n첨부: 양식.hwp\n\n견적서를 양식에 맞춰 보내 주세요.';

async function fixture(t: TestContext, replies: unknown[], mailTurns?: Record<string, string>, gmailTurns?: Record<string, string>, imapTurns?: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-goal-'));
  const store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, 'Goal bot').session;
  store.append(bot.id, 'turn-1', { type: 'user', text: '이 주제로 1쪽 요약만 해 줘: 로봇 수입 규제' });
  const prompts: string[] = [], mails: string[] = [], gmails: string[] = [], imaps: string[] = [], gmailReads: { sessionId: string; turnId: string; messageId: string }[] = [];
  const judge: GoalJudgeModel = async (_sessionId, prompt) => { prompts.push(prompt); const next = replies.shift(); return next === null ? null : `\`\`\`json\n${JSON.stringify(next)}\n\`\`\``; };
  const submissions = new Map<string, SubmitOptions>();
  const context = { store, tools: new Map(), deletingSessions: new Set<string>(), submission: (turnId: string) => submissions.get(turnId) } as unknown as FeatureContext;
  const guard = installGoalGuard(context, { judge, readMail: async (_sessionId, mailId) => { mails.push(mailId); return MAIL; }, ...(mailTurns ? { mailTurns: () => new Map(Object.entries(mailTurns)) } : {}),
    readGmail: async (sessionId, turnId, messageId) => { gmails.push(messageId); gmailReads.push({ sessionId, turnId, messageId }); return { text: GMAIL, accountId: 'account-a' }; }, ...(gmailTurns ? { gmailTurns: () => new Map(Object.entries(gmailTurns)) } : {}),
    readImap: async mailKey => { imaps.push(mailKey); return IMAP; }, ...(imapTurns ? { imapTurns: () => new Map(Object.entries(imapTurns)) } : {}) });
  t.after(() => guard.close());
  const call = (name: string, input: Record<string, unknown>, turnId = 'turn-1'): Promise<ToolResult> => context.tools.get(name)!.execute(input, { sessionId: bot.id, turnId, signal: new AbortController().signal });
  const body = (r: ToolResult) => JSON.parse(r.content[0]?.type === 'text' ? r.content[0].text : '{}') as Record<string, unknown>;
  return { bot, guard, call, body, prompts, mails, gmails, imaps, gmailReads, store, submissions };
}
const goal = { request: '미국 Physical AI 정책 뉴스에 대한 연구단 입장', deliverable: '2쪽 보고서', criteria: ['미국 정책 뉴스 요약', '연구단 입장(안)'], constraints: ['금요일까지', '휴머노이드 제외'] };

test('goal_set audits the goal against the mail with its quoted thread; a non-faithful goal is refused and not stored', async t => {
  const f = await fixture(t, [{ verdict: 'needs_fix', missing: ['휴머노이드 제외 조건'], added: ['중국 동향'], misread: [], note: '범위 다름' }, faithful]);
  const refused = await f.call('goal_set', { ...goal, constraints: ['금요일까지'], mailId: 'https://acme.dooray.com/mail/mails/5000000000000000001' });
  assert.equal(refused.isError, true);
  assert.deepEqual([f.body(refused).missing, f.body(refused).added], [['휴머노이드 제외 조건'], ['중국 동향']]);
  assert.deepEqual(f.mails, ['5000000000000000001'], 'mail links are reduced to the mail ID');
  assert.match(f.prompts[0]!, /이전 메일: 지난주 회의에서 휴머노이드 분야는 제외/, 'the auditor sees the quoted thread');
  assert.match(f.prompts[0]!, /\[이 메일에 대한 사용자 지시\]\n이 주제로 1쪽 요약만 해 줘/, 'and, without a delivery record, the user\'s own premise in this turn');
  assert.equal((await f.call('goal_check', { stage: 'plan', work: '검색 계획' })).isError, true, 'a refused goal is not stored');

  const accepted = await f.call('goal_set', { ...goal, mailId: '5000000000000000001' });
  assert.equal(f.body(accepted).accepted, true);
});

test('a Gmail request takes its goal from the Gmail message, with the user\'s instructions since its alert, and files as a gmail request', async t => {
  const f = await fixture(t, [faithful], { '5000000000000000009': 'turn-dooray' }, { 'gmail:account-a:m7': 'turn-gmail' });
  f.store.append(f.bot.id, 'turn-gmail', { type: 'user', text: '[Gmail 새 메일] 견적서 요청', source: 'mail' });
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '금액은 비워 두고 진행해' });
  f.store.append(f.bot.id, 'turn-dooray', { type: 'user', text: '[두레이 메일] 다른 메일', source: 'mail' });
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: '이건 두레이 메일 얘기야' });
  f.store.append(f.bot.id, 'turn-4', { type: 'user', text: '아까 견적서 메일 마저 해' });
  await assert.rejects(f.call('goal_set', { ...goal, mailId: '5000000000000000001', gmailMessageId: 'm7' }, 'turn-4'), /하나만/);
  const accepted = await f.call('goal_set', { ...goal, gmailMessageId: 'm7', title: '견적서 요청' }, 'turn-4');
  assert.equal(f.body(accepted).accepted, true);
  assert.equal(f.body(accepted).source, 'gmail m7');
  assert.deepEqual([f.gmails, f.mails], [['m7'], []]);
  assert.deepEqual(f.gmailReads, [{ sessionId: f.bot.id, turnId: 'turn-4', messageId: 'm7' }], 'goal_set scopes the Gmail lookup to its session and turn');
  const source = f.prompts[0]!.slice(f.prompts[0]!.indexOf('\nSOURCE\n'));
  assert.match(source, /견적서를 양식에 맞춰 보내 주세요[\s\S]*\[이 메일에 대한 사용자 지시\]\n금액은 비워 두고 진행해\n\n아까 견적서 메일 마저 해$/m, 'the window stops at the next mail alert of either kind');
  assert.doesNotMatch(source, /두레이 메일 얘기야|로봇 수입 규제/);
  const task = taskRegistry(f.store).taskByKey(f.bot.id, 'gmail:account-a:m7')!;
  assert.equal(task.kind, 'gmail', 'the same request folder gmail_read files the attachments under');
  assert.equal(taskRegistry(f.store).taskFor(f.bot.id, 'turn-4').id, task.id);
});

test('Gmail instructions for the same message ID in a different account stay out of the goal', async t => {
  const f = await fixture(t, [faithful], {}, { 'gmail:account-b:m7': 'alert-b' });
  f.store.append(f.bot.id, 'alert-b', { type: 'user', text: 'B', source: 'mail' });
  f.store.append(f.bot.id, 'follow-b', { type: 'user', text: 'B 계정만 금액을 비워 줘' });
  f.store.append(f.bot.id, 'direct-a', { type: 'user', text: 'A 계정 견적서 작성' });
  await f.call('goal_set', { ...goal, gmailMessageId: 'm7' }, 'direct-a');
  assert.match(f.prompts[0]!, /A 계정 견적서 작성/);
  assert.doesNotMatch(f.prompts[0]!, /B 계정만/);
});

test('received Gmail goals use only a verified existing request binding', async t => {
  const f = await fixture(t, [faithful]);
  const registry = taskRegistry(f.store);
  const task = registry.ensureTask(f.bot.id, { kind: 'gmail', key: 'gmail:m7', title: '견적서' });
  f.submissions.set('turn-1', { source: 'mail', mailKey: 'gmail:m7' });
  await assert.rejects(f.call('goal_set', { ...goal, gmailMessageId: 'm7' }), /계정을 확인/);
  assert.equal(f.prompts.length, 0);
  registry.bindTurn('turn-1', task.id, f.bot.id);
  assert.equal(f.body(await f.call('goal_set', { ...goal, gmailMessageId: 'm7' })).accepted, true);
  assert.equal(registry.taskFor(f.bot.id, 'turn-1').id, task.id);
});

test('an IMAP mail turn sets its goal from the IMAP mail and may then search along its plan', async t => {
  const f = await fixture(t, [faithful, onTrack(['partial'])], undefined, undefined, { [IMAP_KEY]: 'turn-imap' });
  f.store.append(f.bot.id, 'turn-imap', { type: 'user', text: `[IMAP 새 메일 · me@example.invalid]\n메일 키: ${IMAP_KEY}`, source: 'mail' });
  assert.match(f.guard.planRequired(f.bot.id, 'turn-imap') ?? '', /imapMailKey/, 'a mail turn must set its goal before searching');
  await assert.rejects(f.call('goal_set', { ...goal, gmailMessageId: 'm7', imapMailKey: IMAP_KEY }, 'turn-imap'), /하나만/);
  await assert.rejects(f.call('goal_set', { ...goal, imapMailKey: 'imap:../x' }, 'turn-imap'), /imap:<계정>/);
  await assert.rejects(f.call('goal_set', { ...goal, imapMailKey: `${IMAP_KEY}:9` }, 'turn-imap'), /imap:<계정>/);
  // The same mail written with a leading zero is the alert's key.
  const accepted = await f.call('goal_set', { ...goal, imapMailKey: ' imap:acct-1:1700:042 ', title: '회의록 정리' }, 'turn-imap');
  assert.equal(f.body(accepted).accepted, true);
  assert.equal(f.body(accepted).source, `imap ${IMAP_KEY}`);
  assert.deepEqual([f.imaps, f.gmails, f.mails], [[IMAP_KEY], [], []]);
  assert.match(f.prompts[0]!, /SOURCE\n제목: 회의록 정리 요청[\s\S]*관련 기사도 찾아 붙여 주세요/);
  assert.equal(taskRegistry(f.store).taskByKey(f.bot.id, IMAP_KEY)!.kind, 'imap', 'the same request imap_read files attachments under');
  await f.call('goal_check', { stage: 'plan', work: '회의록 정리 계획, 기사 검색어' }, 'turn-imap');
  assert.equal(f.guard.planRequired(f.bot.id, 'turn-imap'), undefined, 'searching is open after the plan check');
});

test('without a mail the source is this turn\'s own user message', async t => {
  const f = await fixture(t, [faithful]);
  await f.call('goal_set', { request: '로봇 수입 규제 요약', deliverable: '1쪽 요약', criteria: ['수입 규제 요약'] });
  assert.match(f.prompts[0]!, /SOURCE\n이 주제로 1쪽 요약만 해 줘: 로봇 수입 규제/);
  assert.equal(f.mails.length, 0);
});

test('goal_check judges work against the latest goal; off-track work is an error with the next step', async t => {
  const f = await fixture(t, [faithful, onTrack(['met', 'partial']), { ...onTrack(['unmet', 'unmet'], 'off_track'), drift: ['중국 로봇 산업 분석'], next: '미국 정책으로 돌아가기' }]);
  await f.call('goal_set', goal);
  const fine = await f.call('goal_check', { stage: 'plan', work: '미국 정책 검색' });
  assert.equal(fine.isError, undefined);
  assert.equal(f.body(fine).verdict, 'on_track');
  assert.match(f.prompts[1]!, /STAGE: plan[\s\S]*WORK\n미국 정책 검색/);
  const off = await f.call('goal_check', { stage: 'draft', work: '중국 로봇 산업 분석' });
  assert.equal(off.isError, true);
  assert.deepEqual([f.body(off).drift, f.body(off).next], [['중국 로봇 산업 분석'], '미국 정책으로 돌아가기']);
  assert.match(String(f.body(off).instruction), /벗어난 내용이 있습니다\. drift만 버리고/);
});

test('a check that found pieces missing but nothing off-goal does not tell the bot it drifted', async t => {
  const f = await fixture(t, [faithful, { ...onTrack(['met', 'partial'], 'drifting'), missing: ['연구단 입장(안)'] }, onTrack(['met', 'met'])]);
  await f.call('goal_set', goal);
  const short = f.body(await f.call('goal_check', { stage: 'draft', work: '미국 정책 요약' }));
  assert.match(String(short.instruction), /^벗어난 내용은 없습니다\. missing 가운데 이 단계에서 채울 것을 채우고/);
  assert.equal(f.body(await f.call('goal_check', { stage: 'final', work: '요약과 입장' })).instruction, undefined, 'on track: nothing to act on');
});

test('a turn that set a goal saves its reply only after a final check ran in that turn, whatever its verdict', async t => {
  const drifting = onTrack(['met', 'partial'], 'drifting');
  const f = await fixture(t, [faithful, onTrack(['met', 'met']), drifting, faithful, drifting, drifting]);
  assert.equal(f.guard.finalRequired(f.bot.id, 'turn-1'), undefined, 'no goal: a plain reply (참석 여부, 확인) is not held');
  const mail = { ...goal, mailId: '5000000000000000001' };
  await f.call('goal_set', mail);
  await f.call('goal_check', { stage: 'draft', work: '초안' });
  assert.match(f.guard.finalRequired(f.bot.id, 'turn-1')!, /^The reply draft was not saved: [\s\S]*goal_check with stage "final"/, 'a draft check is not the final one');
  assert.equal(f.guard.finalRequired(f.bot.id, 'turn-2'), undefined, 'another turn is not held by this goal');
  await f.call('goal_check', { stage: 'final', work: '완성본과 회신 문안' });
  assert.equal(f.guard.finalRequired(f.bot.id, 'turn-1'), undefined, 'the check ran; acting on a drifting verdict is the bot\'s work');

  // The same mail again in a later turn: the earlier turn's final check judged other work.
  await f.call('goal_set', mail, 'turn-2');
  assert.ok(f.guard.finalRequired(f.bot.id, 'turn-2'));
  await f.call('goal_check', { stage: 'final', work: '다시 만든 완성본' }, 'turn-2');
  assert.equal(f.guard.finalRequired(f.bot.id, 'turn-2'), undefined);

  // A goal set again in the same turn keeps the check already made in it.
  const g = await fixture(t, [faithful, drifting, faithful]);
  await g.call('goal_set', mail);
  await g.call('goal_check', { stage: 'final', work: '완성본' });
  await g.call('goal_set', mail);
  assert.equal(g.guard.finalRequired(g.bot.id, 'turn-1'), undefined);
});

test('the final stage with its judge budget spent in earlier turns does not hold the reply', async t => {
  const drifting = onTrack(['met', 'partial'], 'drifting');
  const f = await fixture(t, [faithful, drifting, drifting, faithful]);
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '진행해' });
  const mail = { ...goal, mailId: '5000000000000000001' };
  await f.call('goal_set', mail);
  for (const work of ['완성본 1', '완성본 2']) await f.call('goal_check', { stage: 'final', work });
  await f.call('goal_set', mail, 'turn-2');
  assert.equal(f.body(await f.call('goal_check', { stage: 'final', work: '완성본 3' }, 'turn-2')).exhausted, true);
  assert.equal(f.guard.finalRequired(f.bot.id, 'turn-2'), undefined, 'no further judge call can be made for this stage');
});

test('after goal_set, research in that turn waits for an on-track plan check; other turns are not gated', async t => {
  const f = await fixture(t, [faithful, onTrack(['met', 'met'], 'drifting'), onTrack(['met', 'met'])]);
  assert.equal(f.guard.planRequired(f.bot.id, 'turn-1'), undefined, 'no goal yet');
  await f.call('goal_set', goal);
  assert.match(f.guard.planRequired(f.bot.id, 'turn-1')!, /goal_check with stage "plan"/);
  await f.call('goal_check', { stage: 'plan', work: '중국 포함 검색' });
  assert.ok(f.guard.planRequired(f.bot.id, 'turn-1'), 'a drifting plan does not open the gate');
  await f.call('goal_check', { stage: 'plan', work: '미국 정책 검색' });
  assert.equal(f.guard.planRequired(f.bot.id, 'turn-1'), undefined);
  assert.equal(f.guard.planRequired(f.bot.id, 'turn-2'), undefined, 'a later turn (e.g. an unrelated question) is not gated');
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: '/report 새 요청: 일본 로봇 정책' });
  assert.match(f.guard.planRequired(f.bot.id, 'turn-3')!, /fix the goal first with goal_set/, 'a /report turn cannot search before its own goal');
  f.store.append(f.bot.id, 'turn-4', { type: 'user', text: '[두레이 메일] 새 메일 1통', source: 'mail' });
  assert.match(f.guard.planRequired(f.bot.id, 'turn-4')!, /goal_set/, 'a delivered mail is a request turn too');
});

test('every judge prompt carries the proposed-values rule; red text and memos are the author\'s marks, and the plan stage does not call research on the request\'s own subject drift', async t => {
  const f = await fixture(t, [faithful, ...['plan', 'evidence', 'draft', 'final'].map(() => onTrack(['met', 'met']))]);
  await f.call('goal_set', goal);
  for (const stage of ['plan', 'evidence', 'draft', 'final']) await f.call('goal_check', { stage, work: stage });
  assert.equal(f.prompts.length, 5);
  for (const prompt of f.prompts) {
    assert.match(prompt, /targets\/KPIs[\s\S]*belongs in "proposed"[\s\S]*no basis[\s\S]*belongs in "confirm"[\s\S]*Red text and margin memos[\s\S]*never count as notes put into the document[\s\S]*evident inconsistency in the form/);
    assert.doesNotMatch(prompt, /확인 필요|elsewhere/, 'no placeholder wording or review-only status is left in the prompts');
  }
  assert.match(f.prompts[1]!, /request's own subject[\s\S]*never drift/);
  assert.doesNotMatch(f.prompts[2]!, /request's own subject/, 'only the plan stage carries the research rule');
  assert.match(f.prompts[0]!, /"첨부:" header line names the files that came with the mail\. The assistant has opened them and you cannot[\s\S]*is not a finding/, 'the auditor is told the attachments are part of the mail');
  assert.match(f.prompts[0]!, /standard handling of a request is never a finding[\s\S]*for a forwarded mail the forwarder[\s\S]*a deadline in the mail has already passed/, 'and what the app does with every request');
  assert.match(f.prompts[0]!, /^\{"missing":\[\.\.\.\],"added":\[\.\.\.\],"misread":\[\.\.\.\],"note":"short explanation","verdict":"faithful"\|"needs_fix"\}$/m, 'the verdict is asked for after the findings it rests on');
  for (const prompt of f.prompts.slice(1)) assert.match(prompt, /A checkpoint comes before the steps after it[\s\S]*the reply is not saved yet and the user has not been told yet/, 'later steps are not missing work at an earlier checkpoint');
});

test('goal_check defaults the proposed and confirm lists a judge reply leaves out', async t => {
  const f = await fixture(t, [faithful, { verdict: 'on_track', criteria: [], drift: [], missing: [], next: '' }]);
  await f.call('goal_set', goal);
  const checked = f.body(await f.call('goal_check', { stage: 'draft', work: '초안' }));
  assert.deepEqual([checked.proposed, checked.confirm], [[], []]);
});

test('goal_set refusals are capped: after two, the next goal is accepted with the findings and every audit is recorded', async t => {
  const refusal = { verdict: 'needs_fix', missing: [], added: ['KPI 목표치'], misread: [], note: '추가됨' };
  const f = await fixture(t, [refusal, refusal, refusal]);
  assert.equal((await f.call('goal_set', goal)).isError, true);
  assert.equal((await f.call('goal_set', goal)).isError, true);
  const third = await f.call('goal_set', goal);
  assert.equal(third.isError, undefined);
  assert.equal(f.body(third).accepted, true);
  assert.deepEqual((f.body(third).auditFindings as { added: string[] }).added, ['KPI 목표치']);
  assert.equal(f.prompts.length, 3, 'the third call still runs the auditor');
  assert.equal((f.store.db.prepare('SELECT COUNT(*) AS count FROM task_goal_audits').get() as { count: number }).count, 3);
});

test('goal_check judges a stage at most twice off track; then it returns the last result as exhausted and the plan gate lifts', async t => {
  const drifting = { ...onTrack(['met', 'partial'], 'drifting'), drift: ['중국'], next: '미국으로' };
  const f = await fixture(t, [faithful, drifting, drifting, { ...drifting, verdict: 'off_track' }]);
  await f.call('goal_set', goal);
  await f.call('goal_check', { stage: 'plan', work: '계획 1' });
  assert.ok(f.guard.planRequired(f.bot.id, 'turn-1'));
  await f.call('goal_check', { stage: 'plan', work: '계획 2' });
  assert.equal(f.guard.planRequired(f.bot.id, 'turn-1'), undefined, 'the gate is bounded by the same two calls');
  const third = await f.call('goal_check', { stage: 'plan', work: '계획 3' });
  assert.equal(third.isError, undefined);
  assert.equal(f.body(third).exhausted, true);
  assert.equal(f.body(third).next, '미국으로');
  assert.equal(f.prompts.length, 3, 'no judge call once the stage is exhausted');
  assert.equal(f.body(await f.call('goal_check', { stage: 'draft', work: '초안' })).verdict, 'off_track', 'other stages keep their own budget');
});

test('a mail goal reads the user\'s own instructions since its alert, up to the next mail alert, plus this turn', async t => {
  const deliveries: Record<string, string> = { '5000000000000000001': 'turn-mail' };
  const f = await fixture(t, [faithful, faithful, faithful, faithful, faithful], deliveries);
  const mail = { ...goal, mailId: '5000000000000000001' };
  const source = (index: number) => f.prompts[index]!.slice(f.prompts[index]!.indexOf('\nSOURCE\n'));
  f.store.append(f.bot.id, 'turn-mail', { type: 'user', text: '[두레이 메일] FW: RFP 초안 작성 요청', source: 'mail' });
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '맡게 된거 맞아, 진행해봐' });
  f.store.append(f.bot.id, 'turn-task', { type: 'user', text: '[두레이 업무] 새 댓글', source: 'mail' });
  f.store.append(f.bot.id, 'turn-routine', { type: 'user', text: '매일 아침 루틴: 뉴스 요약', source: 'routine' });
  f.store.append(f.bot.id, 'turn-handoff', { type: 'user', text: '다른 봇: 범위를 넓혀라', source: 'handoff' });
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: '초안이라도 완벽한 형태로 완성시켜놔야지' });
  await f.call('goal_set', mail, 'turn-3');
  assert.match(source(0), /\[이 메일에 대한 사용자 지시\]\n맡게 된거 맞아, 진행해봐\n\n초안이라도 완벽한 형태로 완성시켜놔야지/, 'a task alert in between does not end the window');
  assert.doesNotMatch(source(0), /로봇 수입 규제/, 'an earlier, unrelated task is not part of the request');
  assert.doesNotMatch(source(0), /\[두레이 (메일|업무)\]|루틴|다른 봇/, 'alerts, routines and handoffs are not the user\'s instructions');

  deliveries['5000000000000000009'] = 'turn-next-mail';
  f.store.append(f.bot.id, 'turn-next-mail', { type: 'user', text: '[두레이 메일] 다른 메일', source: 'mail' });
  f.store.append(f.bot.id, 'turn-6', { type: 'user', text: '이건 다른 메일 얘기야' });
  f.store.append(f.bot.id, 'turn-7', { type: 'user', text: '아까 RFP 메일 마저 해' });
  await f.call('goal_set', mail, 'turn-7');
  assert.match(source(1), /맡게 된거 맞아[\s\S]*완성시켜놔야지\n\n아까 RFP 메일 마저 해$/m, 'the window stops at the next mail alert, and this turn always counts');
  assert.doesNotMatch(source(1), /이건 다른 메일 얘기야/);

  deliveries['5000000000000000002'] = 'turn-alert-now';
  f.store.append(f.bot.id, 'turn-alert-now', { type: 'user', text: '[두레이 메일] 지금 온 메일', source: 'mail' });
  f.store.append(f.bot.id, 'turn-queued', { type: 'user', text: '대기 중인 다음 지시' });
  await f.call('goal_set', { ...goal, mailId: '5000000000000000002' }, 'turn-alert-now');
  assert.ok(!source(2).includes('[이 메일에 대한 사용자 지시]') && !source(2).includes('대기 중인 다음 지시'), 'a goal set in the alert turn itself does not read queued later turns');

  delete deliveries['5000000000000000001'];
  await f.call('goal_set', mail, 'turn-7');
  assert.match(source(3), /\[이 메일에 대한 사용자 지시\]\n아까 RFP 메일 마저 해/, 'without a delivery record: this turn only');
  assert.doesNotMatch(source(3), /맡게 된거/);
});

test('the user\'s instructions about a mail are capped at 4000 characters, newest kept; a direct request is kept whole', async t => {
  const f = await fixture(t, [faithful, faithful], { '5000000000000000001': 'turn-mail' });
  f.store.append(f.bot.id, 'turn-mail', { type: 'user', text: '[두레이 메일] 요청', source: 'mail' });
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: `오래된 지시 ${'가'.repeat(3000)}` });
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: `최근 지시 ${'나'.repeat(3000)}` });
  await f.call('goal_set', { ...goal, mailId: '5000000000000000001' }, 'turn-3');
  assert.match(f.prompts[0]!, /최근 지시/);
  assert.doesNotMatch(f.prompts[0]!, /오래된 지시/);
  f.store.append(f.bot.id, 'turn-long', { type: 'user', text: `요청 머리말 ${'다'.repeat(9000)} 요청 꼬리` });
  await f.call('goal_set', goal, 'turn-long');
  assert.match(f.prompts[1]!, /요청 머리말 다+ 요청 꼬리/, 'a request typed in this turn is not cut to the instructions cap');
});

test('a goal lineage shares its budgets: a re-set goal for the same mail keeps the refusal count and spent stages; a new turn starts fresh', async t => {
  const refusal = { verdict: 'needs_fix', missing: ['x'], added: [], misread: [], note: '' };
  const drifting = { ...onTrack(['met', 'partial'], 'drifting'), drift: ['중국'] };
  const f = await fixture(t, [refusal, faithful, drifting, drifting, refusal, refusal, faithful, drifting]);
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '진행해' });
  const mail = { ...goal, mailId: '5000000000000000001' };
  assert.equal((await f.call('goal_set', mail)).isError, true, 'refusal 1 for this mail');
  assert.equal(f.body(await f.call('goal_set', mail)).accepted, true);
  await f.call('goal_check', { stage: 'evidence', work: '근거 1' });
  await f.call('goal_check', { stage: 'evidence', work: '근거 2' });
  assert.equal((await f.call('goal_set', mail, 'turn-2')).isError, true, 'refusal 2 for this mail, in a later turn');
  const accepted = await f.call('goal_set', mail, 'turn-2');
  assert.ok(f.body(accepted).accepted === true && f.body(accepted).auditFindings, 'the refusal count carried over: the 3rd refusal is accepted with findings');
  assert.equal(f.body(await f.call('goal_check', { stage: 'evidence', work: '근거 3' })).exhausted, true, 'the re-set goal inherits the spent evidence stage');
  assert.equal(f.prompts.length, 6);
  await f.call('goal_set', goal, 'turn-2');
  assert.equal(f.body(await f.call('goal_check', { stage: 'evidence', work: '근거 4' })).verdict, 'drifting', 'a turn-keyed goal is a new lineage');
  assert.equal(f.prompts.length, 8);
});

test('a judge that cannot be reached is not counted against the audit budget', async t => {
  const refusal = { verdict: 'needs_fix', missing: ['x'], added: [], misread: [], note: '' };
  const f = await fixture(t, [null, refusal, null, refusal, refusal]);
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await f.call('goal_set', goal)).isError, true);
  assert.equal(f.body(await f.call('goal_set', goal)).accepted, true, 'two real refusals, then accepted');
});

test('incident replay: a mail, two instructions, two refused goals, an accepted one and one check of the finished document cost exactly 4 judge calls', async t => {
  const refusal = { verdict: 'needs_fix', missing: [], added: ['KPI·3년 계획'], misread: [], note: '' };
  const review = { ...onTrack(['met', 'met'], 'drifting'), drift: [], proposed: ['KPI 목표치', '3년 계획', '분류', 'TRL N/A'] };
  const f = await fixture(t, [refusal, refusal, refusal, review], { '4458867741083125436': 'turn-mail' });
  f.store.append(f.bot.id, 'turn-mail', { type: 'user', text: '[두레이 메일] FW: AI Co-Scientist Challenge Korea RFP 초안 작성 요청', source: 'mail' });
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '맡게 된거 맞아, 진행해봐' });
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: '초안이라도 완벽한 형태로 완성시켜놔야지' });
  const rfp = { request: 'RFP 서식 초안 작성', deliverable: 'RFP 서식 HWP 1부', criteria: ['서식 항목 전부 작성'] };
  for (let attempt = 0; attempt < 3; attempt++) await f.call('goal_set', { ...rfp, mailId: '4458867741083125436' }, 'turn-3');
  const result = f.body(await f.call('goal_check', { stage: 'final', work: '과제명: AI Co-Scientist ...' }, 'turn-3'));
  assert.ok(result.verdict === 'drifting' && (result.proposed as string[]).length === 4, 'planning values come back as proposed, for the user to confirm');
  assert.equal(f.prompts.length, 4);
});
test('judge replies are parsed from the first JSON object, with or without a code fence', () => {
  const schema = z.object({ a: z.number() });
  assert.deepEqual(parseJudgeReply('설명\n```json\n{"a":1}\n```', schema), { a: 1 });
  assert.equal(parseJudgeReply('{"a":"x"}', schema), null);
  assert.equal(parseJudgeReply('no json', schema), null);
});

test('an accepted goal files the request in the 서류함: this turn\'s files move there and 요청.md is written', async t => {
  const f = await fixture(t, [faithful, { ...onTrack(['met']), proposed: ['예산 400백만원'] }]);
  const registry = taskRegistry(f.store);
  const upload = await registry.fileReceived(f.bot.id, { turnId: 'turn-1', name: '참고.txt', bytes: Buffer.from('r'), source: '사용자 업로드', tool: 'upload', workspacePath: '참고.txt' });
  const accepted = await f.call('goal_set', { request: '로봇 수입 규제 요약', deliverable: '1쪽 요약', criteria: ['수입 규제 요약'], title: 'RE: 로봇 수입 규제 요약', deadline: '2026-11-12T18:00:00+09:00' });
  const folder = String(f.body(accepted).folder);
  assert.match(folder, /^\d{4}-\d{2}[\\/]\d{2}-\d{2} 로봇 수입 규제 요약$/);
  const task = registry.taskFor(f.bot.id, 'turn-1');
  assert.equal(task.folder, folder);
  assert.equal(task.status, 'in_progress');
  assert.equal(task.deadline, '2026-11-12T09:00:00.000Z');
  assert.equal(registry.file(upload.id)!.taskId, task.id, 'the upload of this turn joined the request');
  assert.match(await readFile(path.join(f.store.cabinetRoot, folder, '요청.md'), 'utf8'), /로봇 수입 규제 요약/);
  await f.call('goal_check', { stage: 'plan', work: '계획' });
  assert.deepEqual(registry.task(task.id)!.proposed, ['예산 400백만원']);
  await assert.rejects(f.call('goal_set', { ...goal, deadline: '금요일' }), /deadline/);
});

test('goal_check persists the facts still to confirm next to the proposed values', async t => {
  const f = await fixture(t, [faithful, { ...onTrack(['met']), proposed: ['예산 400백만원'], confirm: ['담당자 이름', '제출 기한'] }, { ...onTrack(['met']), confirm: ['담당자 이름', '연락처'] }]);
  const registry = taskRegistry(f.store);
  await f.call('goal_set', { request: '로봇 수입 규제 요약', deliverable: '1쪽 요약', criteria: ['수입 규제 요약'], title: '규제 요약' });
  const task = registry.taskFor(f.bot.id, 'turn-1');
  await f.call('goal_check', { stage: 'plan', work: '계획' });
  assert.deepEqual(registry.task(task.id)!.confirm, ['담당자 이름', '제출 기한']);
  await f.call('goal_check', { stage: 'evidence', work: '근거' });
  assert.deepEqual(registry.task(task.id)!.confirm, ['담당자 이름', '제출 기한', '연락처'], 'later checks add to the list without repeating');
  assert.deepEqual(registry.task(task.id)!.proposed, ['예산 400백만원']);
});

test('goal_set files the goal under the named request of this bot; another bot\'s request is refused with 403', async t => {
  const f = await fixture(t, [faithful]);
  const registry = taskRegistry(f.store);
  const other = f.store.create('claude', undefined, 'Other bot').session;
  const mine = registry.ensureTask(f.bot.id, { kind: 'message', key: 'message:mine', title: '이미 있는 요청' });
  const theirs = registry.ensureTask(other.id, { kind: 'message', key: 'message:theirs', title: '남의 요청' });
  await assert.rejects(f.call('goal_set', { ...goal, task: theirs.id }), /이 봇의 요청이 아닙니다/);
  await assert.rejects(f.call('goal_set', { ...goal, task: 'missing' }), /요청을 찾을 수 없습니다/);
  assert.equal(f.prompts.length, 0, 'a refused task id costs no judge call');
  const accepted = await f.call('goal_set', { ...goal, title: '새 제목', task: mine.id });
  assert.equal(f.body(accepted).accepted, true);
  assert.equal(f.body(accepted).folder, mine.folder, 'the named request is used, not a new folder');
  assert.equal(registry.taskFor(f.bot.id, 'turn-1').id, mine.id, 'the turn is bound to it');
  assert.equal(registry.task(mine.id)!.goalId !== null, true);
  assert.equal(registry.task(theirs.id)!.goalId, null);
});

test('chat messages join the open message request of the last 24 hours; newRequest, an older request or a closed one starts a new request', async t => {
  const f = await fixture(t, [faithful, faithful, faithful, faithful, faithful]);
  const registry = taskRegistry(f.store);
  for (const turn of ['turn-2', 'turn-3', 'turn-4', 'turn-5']) f.store.append(f.bot.id, turn, { type: 'user', text: `메시지 ${turn}` });
  await f.call('goal_set', { ...goal, title: '첫 요청' });
  const first = registry.taskByKey(f.bot.id, 'turn:turn-1')!;
  assert.equal(first.kind, 'message');
  assert.equal(first.status, 'in_progress');

  await f.call('goal_set', { ...goal, request: '추가로 표도 넣어 줘' }, 'turn-2');
  assert.equal(registry.taskFor(f.bot.id, 'turn-2').id, first.id, 'the follow-up joins the request');
  assert.equal(registry.task(first.id)!.summary, '추가로 표도 넣어 줘');
  assert.deepEqual(registry.detail(first.id)!.history.map(entry => entry.action), ['created', 'status'], 'joining with an unchanged status adds no history');
  assert.equal(registry.listTasks().filter(task => task.kind === 'message').length, 1);

  await f.call('goal_set', { ...goal, title: '다른 일', newRequest: true }, 'turn-3');
  const second = registry.taskFor(f.bot.id, 'turn-3');
  assert.notEqual(second.id, first.id, 'newRequest starts a new request');
  assert.equal(second.kind, 'message');

  await f.call('goal_set', goal, 'turn-4');
  assert.equal(registry.taskFor(f.bot.id, 'turn-4').id, second.id, 'the most recently updated open request is continued');

  f.store.db.prepare('UPDATE cabinet_tasks SET updated_at = ? WHERE id IN (?, ?)').run(new Date(Date.now() - 25 * 3600_000).toISOString(), first.id, second.id);
  await f.call('goal_set', { ...goal, title: '다음 날' }, 'turn-5');
  const third = registry.taskFor(f.bot.id, 'turn-5');
  assert.ok(![first.id, second.id].includes(third.id), 'a request idle for more than 24 hours is not continued');

  registry.updateTask(third.id, { status: 'done' }, { actor: 'user', reason: '직접 변경' });
  assert.equal(registry.recentMessageTask(f.bot.id, 24 * 3600_000), undefined, 'done requests are not continued');
});
