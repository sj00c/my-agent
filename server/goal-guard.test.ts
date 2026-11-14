import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, ToolResult } from './feature-context.js';
import { installGoalGuard, parseJudgeReply, type GoalJudgeModel } from './goal-guard.js';
import { Store } from './store.js';
import { taskRegistry } from './tasks.js';
import { z } from 'zod';

const MAIL = '제목: Physical AI 동향 검토 요청\n보낸 사람: 박팀장 <park@example.invalid>\n\n미국 Physical AI 정책 뉴스에 대한 우리 연구단 입장을 금요일까지 2쪽 보고서로 주세요.\n\n> 이전 메일: 지난주 회의에서 휴머노이드 분야는 제외하기로 했습니다.';
const TASK = '제목: [부서평가자료] 발표자료 분담\n업무: AIX-추진/301\n등록: 이제현\n담당: 우예림, 김규리\n\n첨부 pptx의 담당 쪽을 금요일까지 채워 주세요.';
const faithful = { verdict: 'faithful', missing: [], added: [], misread: [], note: '요청과 일치' };
const onTrack = (statuses: ('met' | 'partial' | 'unmet' | 'elsewhere')[], verdict = 'on_track') => ({ verdict, criteria: statuses.map((status, index) => ({ criterion: `c${index + 1}`, status, note: '' })), drift: [], missing: [], next: '다음' });

async function fixture(t: TestContext, replies: unknown[], alertTurns?: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-goal-'));
  const store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, 'Goal bot').session;
  store.append(bot.id, 'turn-1', { type: 'user', text: '이 주제로 1쪽 요약만 해 줘: 로봇 수입 규제' });
  const prompts: string[] = [], mails: string[] = [], tasks: string[] = [];
  const judge: GoalJudgeModel = async (_sessionId, prompt) => { prompts.push(prompt); const next = replies.shift(); return next === null ? null : `\`\`\`json\n${JSON.stringify(next)}\n\`\`\``; };
  const context = { store, tools: new Map(), deletingSessions: new Set<string>() } as unknown as FeatureContext;
  const guard = installGoalGuard(context, { judge, readMail: async (_sessionId, mailId) => { mails.push(mailId); return MAIL; }, readTask: async (_sessionId, postId) => { tasks.push(postId); return TASK; }, ...(alertTurns ? { alertTurns: () => new Map(Object.entries(alertTurns)) } : {}) });
  t.after(() => guard.close());
  const call = (name: string, input: Record<string, unknown>, turnId = 'turn-1'): Promise<ToolResult> => context.tools.get(name)!.execute(input, { sessionId: bot.id, turnId, signal: new AbortController().signal });
  const body = (r: ToolResult) => JSON.parse(r.content[0]?.type === 'text' ? r.content[0].text : '{}') as Record<string, unknown>;
  return { bot, guard, call, body, prompts, mails, tasks, store };
}
const goal = { request: '미국 Physical AI 정책 뉴스에 대한 연구단 입장', deliverable: '2쪽 보고서', criteria: ['미국 정책 뉴스 요약', '연구단 입장(안)'], constraints: ['금요일까지', '휴머노이드 제외'] };

test('goal_set audits the goal against the mail with its quoted thread; a non-faithful goal is refused and not stored', async t => {
  const f = await fixture(t, [{ verdict: 'needs_fix', missing: ['휴머노이드 제외 조건'], added: ['중국 동향'], misread: [], note: '범위 다름' }, faithful]);
  const refused = await f.call('goal_set', { ...goal, constraints: ['금요일까지'], mailId: 'https://acme.dooray.com/mail/mails/5000000000000000001' });
  assert.equal(refused.isError, true);
  assert.deepEqual([f.body(refused).missing, f.body(refused).added], [['휴머노이드 제외 조건'], ['중국 동향']]);
  assert.deepEqual(f.mails, ['5000000000000000001'], 'mail links are reduced to the mail ID');
  assert.match(f.prompts[0]!, /이전 메일: 지난주 회의에서 휴머노이드 분야는 제외/, 'the auditor sees the quoted thread');
  assert.match(f.prompts[0]!, /\[이 요청에 대한 사용자 지시\]\n이 주제로 1쪽 요약만 해 줘/, 'and, without a delivery record, the user\'s own premise in this turn');
  assert.equal((await f.call('goal_check', { stage: 'plan', work: '검색 계획' })).isError, true, 'a refused goal is not stored');

  const accepted = await f.call('goal_set', { ...goal, mailId: '5000000000000000001' });
  assert.equal(f.body(accepted).accepted, true);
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

test('reviewDeliverable is advice on the finished text: it never refuses, keeps proposed values, and says when it could not run', async t => {
  const f = await fixture(t, [faithful, { ...onTrack(['met', 'unmet'], 'drifting'), drift: ['중국 동향'], proposed: ['KPI: 논문 10편'] }, null, { verdict: 'on_track', criteria: [], drift: [], missing: [], next: '' }]);
  const signal = new AbortController().signal;
  assert.deepEqual(await f.guard.reviewDeliverable(f.bot.id, '보고서', signal), { status: 'no_goal' });
  assert.equal(f.prompts.length, 0, 'no goal, no judge call');
  await f.call('goal_set', goal);
  const review = await f.guard.reviewDeliverable(f.bot.id, '1. 미국 정책 요약\n□ 연구단 입장(안)\n○ KPI: 논문 10편', signal);
  assert.equal(review.status, 'reviewed');
  assert.ok(review.status === 'reviewed' && review.verdict === 'drifting' && review.proposed[0] === 'KPI: 논문 10편' && review.criteria[1]!.status === 'unmet');
  assert.match(f.prompts.at(-1)!, /STAGE: file[\s\S]*WORK\n1\. 미국 정책 요약\n□ 연구단 입장\(안\)/, 'the review reads the document text');
  assert.deepEqual(await f.guard.reviewDeliverable(f.bot.id, '보고서', signal), { status: 'unavailable' });
  const missingProposed = await f.guard.reviewDeliverable(f.bot.id, '보고서', signal);
  assert.ok(missingProposed.status === 'reviewed' && Array.isArray(missingProposed.proposed) && missingProposed.proposed.length === 0, 'proposed defaults to an empty list');
});

test('every judge prompt carries the proposed-values rule', async t => {
  const f = await fixture(t, [faithful, ...['plan', 'evidence', 'draft', 'final'].map(() => onTrack(['met', 'met'])), onTrack(['met', 'met'])]);
  await f.call('goal_set', goal);
  for (const stage of ['plan', 'evidence', 'draft', 'final']) await f.call('goal_check', { stage, work: stage });
  await f.guard.reviewDeliverable(f.bot.id, '문서', new AbortController().signal);
  assert.equal(f.prompts.length, 6);
  for (const prompt of f.prompts) assert.match(prompt, /targets\/KPIs[\s\S]*belong in "proposed"[\s\S]*evident inconsistency in the form/);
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
  const deliveries: Record<string, string> = { 'mail:5000000000000000001': 'turn-mail' };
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
  assert.match(source(0), /\[이 요청에 대한 사용자 지시\]\n맡게 된거 맞아, 진행해봐\n\n초안이라도 완벽한 형태로 완성시켜놔야지/, 'an alert with no delivery record does not end the window');
  assert.doesNotMatch(source(0), /로봇 수입 규제/, 'an earlier, unrelated task is not part of the request');
  assert.doesNotMatch(source(0), /\[두레이 (메일|업무)\]|루틴|다른 봇/, 'alerts, routines and handoffs are not the user\'s instructions');

  deliveries["mail:5000000000000000009"] = "turn-next-mail";
  f.store.append(f.bot.id, 'turn-next-mail', { type: 'user', text: '[두레이 메일] 다른 메일', source: 'mail' });
  f.store.append(f.bot.id, 'turn-6', { type: 'user', text: '이건 다른 메일 얘기야' });
  f.store.append(f.bot.id, 'turn-7', { type: 'user', text: '아까 RFP 메일 마저 해' });
  await f.call('goal_set', mail, 'turn-7');
  assert.match(source(1), /맡게 된거 맞아[\s\S]*완성시켜놔야지\n\n아까 RFP 메일 마저 해$/m, 'the window stops at the next Dooray alert, and this turn always counts');
  assert.doesNotMatch(source(1), /이건 다른 메일 얘기야/);

  deliveries["mail:5000000000000000002"] = "turn-alert-now";
  f.store.append(f.bot.id, 'turn-alert-now', { type: 'user', text: '[두레이 메일] 지금 온 메일', source: 'mail' });
  f.store.append(f.bot.id, 'turn-queued', { type: 'user', text: '대기 중인 다음 지시' });
  await f.call('goal_set', { ...goal, mailId: '5000000000000000002' }, 'turn-alert-now');
  assert.ok(!source(2).includes('[이 요청에 대한 사용자 지시]') && !source(2).includes('대기 중인 다음 지시'), 'a goal set in the alert turn itself does not read queued later turns');

  delete deliveries["mail:5000000000000000001"];
  await f.call('goal_set', mail, 'turn-7');
  assert.match(source(3), /\[이 요청에 대한 사용자 지시\]\n아까 RFP 메일 마저 해/, 'without a delivery record: this turn only');
  assert.doesNotMatch(source(3), /맡게 된거/);
});

test('the user\'s instructions about a mail are capped at 4000 characters, newest kept; a direct request is kept whole', async t => {
  const f = await fixture(t, [faithful, faithful], { 'mail:5000000000000000001': 'turn-mail' });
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

test('incident replay: a mail, two instructions, two refused goals, an accepted one and one finished document cost exactly 4 judge calls', async t => {
  const refusal = { verdict: 'needs_fix', missing: [], added: ['KPI·3년 계획'], misread: [], note: '' };
  const review = { ...onTrack(['met', 'met'], 'drifting'), drift: [], proposed: ['KPI 목표치', '3년 계획', '분류', 'TRL N/A'] };
  const f = await fixture(t, [refusal, refusal, refusal, review], { 'mail:4458867741083125436': 'turn-mail' });
  f.store.append(f.bot.id, 'turn-mail', { type: 'user', text: '[두레이 메일] FW: AI Co-Scientist Challenge Korea RFP 초안 작성 요청', source: 'mail' });
  f.store.append(f.bot.id, 'turn-2', { type: 'user', text: '맡게 된거 맞아, 진행해봐' });
  f.store.append(f.bot.id, 'turn-3', { type: 'user', text: '초안이라도 완벽한 형태로 완성시켜놔야지' });
  const rfp = { request: 'RFP 서식 초안 작성', deliverable: 'RFP 서식 HWP 1부', criteria: ['서식 항목 전부 작성'] };
  for (let attempt = 0; attempt < 3; attempt++) await f.call('goal_set', { ...rfp, mailId: '4458867741083125436' }, 'turn-3');
  const result = await f.guard.reviewDeliverable(f.bot.id, '과제명: AI Co-Scientist ...', new AbortController().signal);
  assert.ok(result.status === 'reviewed' && result.proposed.length === 4, 'planning values come back as proposed, for the user to confirm');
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

test('goal_set takes a Dooray task (body and comments) or a messenger alert as the request source', async t => {
  const f = await fixture(t, [faithful, faithful, faithful], { 'task:4464401379882003040': 'turn-task', 'messenger:4100000000000000002': 'turn-room', 'mail:5000000000000000009': 'turn-mail' });
  f.store.append(f.bot.id, 'turn-task', { type: 'user', text: '[두레이 업무 · AIX-추진 AIX-추진/301]', source: 'mail' });
  f.store.append(f.bot.id, 'turn-after', { type: 'user', text: '내 담당은 6·8·9쪽이야' });
  const task = await f.call('goal_set', { ...goal, postId: 'https://kist.gov-dooray.com/project/tasks/4464401379882003040' }, 'turn-after');
  assert.notEqual(task.isError, true, JSON.stringify(f.body(task)));
  assert.deepEqual(f.tasks, ['4464401379882003040'], 'task links are reduced to the task ID');
  assert.equal(f.body(task).source, 'task 4464401379882003040');
  assert.match(f.prompts[0]!, /첨부 pptx의 담당 쪽을 금요일까지/);
  assert.match(f.prompts[0]!, /\[이 요청에 대한 사용자 지시\]\n내 담당은 6·8·9쪽이야/, 'what the user said after the task alert counts');
  await assert.rejects(f.call('goal_set', { ...goal, postId: '1', mailId: '2' }), /하나만/);

  f.store.append(f.bot.id, 'turn-room', { type: 'user', text: '[두레이 메신저 · AIX 전략실]\n── 나를 언급한 메시지 ──\n이제현: 엑셀 업데이트 부탁드립니다', source: 'mail' });
  const room = await f.call('goal_set', goal, 'turn-room');
  assert.notEqual(room.isError, true, JSON.stringify(f.body(room)));
  assert.match(f.prompts[1]!, /엑셀 업데이트 부탁드립니다/, 'a messenger alert is its own request');

  f.store.append(f.bot.id, 'turn-mail', { type: 'user', text: '[두레이 메일] 새 메일 1통', source: 'mail' });
  await assert.rejects(f.call('goal_set', goal, 'turn-mail'), /mailId를 넣으세요/, 'a mail alert is only a preview');
});
