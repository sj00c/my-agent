import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeatureContext, ToolResult } from './feature-context.js';
import { installGoalGuard, parseJudgeReply, type GoalJudgeModel } from './goal-guard.js';
import { Store } from './store.js';
import { z } from 'zod';

const MAIL = '제목: Physical AI 동향 검토 요청\n보낸 사람: 박팀장 <park@example.invalid>\n\n미국 Physical AI 정책 뉴스에 대한 우리 연구단 입장을 금요일까지 2쪽 보고서로 주세요.\n\n> 이전 메일: 지난주 회의에서 휴머노이드 분야는 제외하기로 했습니다.';
const faithful = { verdict: 'faithful', missing: [], added: [], misread: [], note: '요청과 일치' };
const onTrack = (statuses: ('met' | 'partial' | 'unmet' | 'elsewhere')[], verdict = 'on_track') => ({ verdict, criteria: statuses.map((status, index) => ({ criterion: `c${index + 1}`, status, note: '' })), drift: [], missing: [], next: '다음' });

async function fixture(t: TestContext, replies: unknown[]) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-goal-'));
  const store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const bot = store.create('claude', undefined, 'Goal bot').session;
  store.append(bot.id, 'turn-1', { type: 'user', text: '이 주제로 1쪽 요약만 해 줘: 로봇 수입 규제' });
  const prompts: string[] = [], mails: string[] = [];
  const judge: GoalJudgeModel = async (_sessionId, prompt) => { prompts.push(prompt); const next = replies.shift(); return next === null ? null : `\`\`\`json\n${JSON.stringify(next)}\n\`\`\``; };
  const context = { store, tools: new Map(), deletingSessions: new Set<string>() } as unknown as FeatureContext;
  const guard = installGoalGuard(context, { judge, readMail: async (_sessionId, mailId) => { mails.push(mailId); return MAIL; } });
  t.after(() => guard.close());
  const call = (name: string, input: Record<string, unknown>, turnId = 'turn-1'): Promise<ToolResult> => context.tools.get(name)!.execute(input, { sessionId: bot.id, turnId, signal: new AbortController().signal });
  const body = (r: ToolResult) => JSON.parse(r.content[0]?.type === 'text' ? r.content[0].text : '{}') as Record<string, unknown>;
  return { bot, guard, call, body, prompts, mails, store };
}
const goal = { request: '미국 Physical AI 정책 뉴스에 대한 연구단 입장', deliverable: '2쪽 보고서', criteria: ['미국 정책 뉴스 요약', '연구단 입장(안)'], constraints: ['금요일까지', '휴머노이드 제외'] };

test('goal_set audits the goal against the mail with its quoted thread; a non-faithful goal is refused and not stored', async t => {
  const f = await fixture(t, [{ verdict: 'needs_fix', missing: ['휴머노이드 제외 조건'], added: ['중국 동향'], misread: [], note: '범위 다름' }, faithful]);
  const refused = await f.call('goal_set', { ...goal, constraints: ['금요일까지'], mailId: 'https://acme.dooray.com/mail/mails/5000000000000000001' });
  assert.equal(refused.isError, true);
  assert.deepEqual([f.body(refused).missing, f.body(refused).added], [['휴머노이드 제외 조건'], ['중국 동향']]);
  assert.deepEqual(f.mails, ['5000000000000000001'], 'mail links are reduced to the mail ID');
  assert.match(f.prompts[0]!, /이전 메일: 지난주 회의에서 휴머노이드 분야는 제외/, 'the auditor sees the quoted thread');
  assert.match(f.prompts[0]!, /\[이번 턴 사용자 지시[^\]]*\]\n이 주제로 1쪽 요약만 해 줘/, 'and the user\'s own premise for handling the mail');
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

test('finalCheck passes only an on-track file with no unmet criterion of its own, and fails closed without a goal or a judge', async t => {
  const f = await fixture(t, [faithful, onTrack(['met', 'unmet']), onTrack(['met', 'met'], 'drifting'), onTrack(['met', 'partial']), onTrack(['met', 'elsewhere']), null]);
  const signal = new AbortController().signal;
  assert.equal((await f.guard.finalCheck(f.bot.id, '보고서', signal)).ok, false, 'no goal yet');
  await f.call('goal_set', goal);
  const unmet = await f.guard.finalCheck(f.bot.id, '보고서', signal);
  assert.equal(unmet.ok, false);
  assert.match(unmet.error!, /1 criterion\(s\) unmet/);
  assert.match(f.prompts.at(-1)!, /STAGE: file/, 'the gate judges one file, not the whole answer');
  assert.equal((await f.guard.finalCheck(f.bot.id, '보고서', signal)).ok, false, 'drifting is refused even when criteria are met');
  assert.equal((await f.guard.finalCheck(f.bot.id, '보고서', signal)).ok, true, 'partial criteria pass');
  assert.equal((await f.guard.finalCheck(f.bot.id, '양식 1부', signal)).ok, true, 'a criterion another part delivers (the reply, other files) does not block this file');
  assert.equal((await f.guard.finalCheck(f.bot.id, '보고서', signal)).ok, false, 'judge unavailable');
});

test('judge replies are parsed from the first JSON object, with or without a code fence', () => {
  const schema = z.object({ a: z.number() });
  assert.deepEqual(parseJudgeReply('설명\n```json\n{"a":1}\n```', schema), { a: 1 });
  assert.equal(parseJudgeReply('{"a":"x"}', schema), null);
  assert.equal(parseJudgeReply('no json', schema), null);
});
