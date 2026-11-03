import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Code2, Compass, FileText, Globe, LoaderCircle, Repeat, UserRound, X } from 'lucide-react';
import type { PanelTarget } from './BotDetailPane';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';

const storageKey = 'my-bot:onboarding';
type RoleId = 'developer' | 'research' | 'automation' | 'computer' | 'personal';
interface Need { target: PanelTarget; ko: string; en: string }
interface SkillSeed { name: string; instructions: string; requirements: string; approvalBoundaries: string }
interface Recommendation { id: string; role: RoleId; ko: string; en: string; detailKo: string; detailEn: string; needs: Need[]; skill?: SkillSeed; prompt?: { ko: string; en: string } }

const roles: { id: RoleId; ko: string; en: string; icon: typeof Code2 }[] = [
  { id: 'developer', ko: '개발 · 코드', en: 'Development', icon: Code2 },
  { id: 'research', ko: '리서치 · 문서', en: 'Research & writing', icon: FileText },
  { id: 'automation', ko: '반복 업무 자동화', en: 'Automation', icon: Repeat },
  { id: 'computer', ko: '웹 · 컴퓨터 작업', en: 'Web & computer tasks', icon: Globe },
  { id: 'personal', ko: '개인 비서', en: 'Personal assistant', icon: UserRound },
];
const approvalDefault = 'Ask for approval before external, destructive or host actions. Never print secrets.';
// Only capabilities My-bot actually ships: workspace files, artifacts, skills, routines, MCP connections, computer use, mail/Slack pages, memory.
const recommendations: Recommendation[] = [
  { id: 'skill-bug-repro', role: 'developer', ko: '/bug-repro 스킬', en: '/bug-repro skill', detailKo: '버그를 재현 → 원인 분석 → 최소 수정 → 검증 순서로 처리합니다. 코드는 대화 작업 공간에 업로드하거나 GitHub 연결로 가져옵니다.', detailEn: 'Reproduce → diagnose → minimal fix → verify. Upload code to the workspace or use a GitHub connection.', needs: [{ target: { surface: 'plugins', page: 'catalog' }, ko: '선택: GitHub MCP 연결', en: 'Optional: GitHub MCP connection' }],
    skill: { name: 'bug-repro', instructions: 'Reproduce the reported bug first with the smallest possible case. Then identify the root cause, apply the minimal fix, and verify it with a test or a re-run. Report the reproduction steps, cause, fix and verification.', requirements: 'Source code in the workspace or an accessible repository connection.', approvalBoundaries: approvalDefault } },
  { id: 'skill-code-review', role: 'developer', ko: '/code-review 스킬', en: '/code-review skill', detailKo: '업로드한 코드나 변경 사항을 정확성, 보안, 유지보수성 기준으로 검토합니다.', detailEn: 'Reviews uploaded code or changes for correctness, security and maintainability.', needs: [],
    skill: { name: 'code-review', instructions: 'Review the provided code or diff. Prioritize correctness bugs, then security issues, then maintainability. Cite file and line for each finding and suggest a concrete fix. Do not rewrite unrelated code.', requirements: 'Code files in the workspace or pasted into the message.', approvalBoundaries: approvalDefault } },
  { id: 'prompt-feature', role: 'developer', ko: '시작 프롬프트: 기능 설계', en: 'Starter: design a feature', detailKo: '요구사항을 질문으로 정리하고 구현 계획을 만듭니다.', detailEn: 'Clarifies requirements and drafts an implementation plan.', needs: [],
    prompt: { ko: '만들고 싶은 기능이 있어요. 먼저 요구사항을 확인하는 질문을 하고, 그다음 구현 계획을 단계별로 정리해 주세요.', en: 'I want to build a feature. Ask clarifying questions about the requirements first, then outline a step-by-step implementation plan.' } },
  { id: 'skill-summarize', role: 'research', ko: '/summarize-doc 스킬', en: '/summarize-doc skill', detailKo: '업로드한 PDF·Word·Excel 문서를 핵심 요약과 다음 할 일로 정리합니다.', detailEn: 'Summarizes uploaded PDF, Word or Excel files into key points and next steps.', needs: [],
    skill: { name: 'summarize-doc', instructions: 'Read the referenced workspace document(s). Produce: 1) a five-bullet summary, 2) key numbers or decisions, 3) open questions, 4) next steps. Quote the source section for each claim.', requirements: 'Document uploaded to the conversation workspace (attach or drop it into the chat).', approvalBoundaries: approvalDefault } },
  { id: 'prompt-report', role: 'research', ko: '시작 프롬프트: 보고서 초안', en: 'Starter: draft a report', detailKo: '주제와 독자를 묻고 Markdown 보고서 파일을 작업 공간에 만듭니다.', detailEn: 'Asks for topic and audience, then writes a Markdown report into the workspace.', needs: [],
    prompt: { ko: '보고서 초안을 함께 쓰고 싶어요. 주제와 독자를 먼저 물어본 뒤, 개요를 확인받고 report.md 파일로 작성해 주세요.', en: 'Help me draft a report. Ask about the topic and audience first, confirm an outline, then write it to report.md.' } },
  { id: 'skill-daily-brief', role: 'automation', ko: '/daily-brief 스킬', en: '/daily-brief skill', detailKo: '루틴에서 매일 실행하기 좋은 브리핑 스킬입니다. 루틴 화면에서 일정을 직접 설정하세요.', detailEn: 'A briefing skill suited to a daily routine. Schedule it yourself in Routines.', needs: [{ target: { surface: 'bot', page: 'routines' }, ko: '루틴에서 일정 설정', en: 'Schedule in Routines' }, { target: { surface: 'plugins', page: 'catalog' }, ko: '선택: 데이터 원본 MCP 연결', en: 'Optional: data-source MCP connection' }],
    skill: { name: 'daily-brief', instructions: 'Prepare a concise daily briefing from the sources available to you in this conversation (workspace files, connected tools). List what changed since the last briefing, what needs a decision, and suggested next actions. Say clearly which sources were unavailable.', requirements: 'Connected data sources or files to brief from.', approvalBoundaries: approvalDefault } },
  { id: 'prompt-routine', role: 'automation', ko: '시작 프롬프트: 자동화 후보 찾기', en: 'Starter: find automation candidates', detailKo: '반복 업무를 묻고 루틴·스킬로 만들 수 있는 후보를 제안합니다.', detailEn: 'Asks about recurring work and proposes routine/skill candidates.', needs: [],
    prompt: { ko: '반복해서 하는 업무를 자동화하고 싶어요. 제 업무를 몇 가지 질문으로 파악한 뒤, My-bot 루틴과 스킬로 만들 수 있는 후보를 우선순위대로 제안해 주세요.', en: 'I want to automate recurring work. Ask a few questions about my tasks, then propose prioritized candidates that could become My-bot routines and skills.' } },
  { id: 'skill-web-qa', role: 'computer', ko: '/web-qa 스킬', en: '/web-qa skill', detailKo: '격리된 컴퓨터(브라우저)로 웹사이트를 점검하고 문제를 스크린샷과 함께 보고합니다.', detailEn: 'Checks a website in the isolated computer (browser) and reports issues with screenshots.', needs: [{ target: { surface: 'bot', page: 'computer' }, ko: '컴퓨터 실행 환경 준비', en: 'Prepare the computer environment' }],
    skill: { name: 'web-qa', instructions: 'Open the given URL in the isolated computer. Check page load, navigation, forms and obvious visual or console errors. Do not submit real purchases or personal data. Report each issue with steps, expected vs actual, and a screenshot.', requirements: 'Computer environment available; target URL.', approvalBoundaries: `${approvalDefault} Never submit payments or real personal data.` } },
  { id: 'skill-weekly-plan', role: 'personal', ko: '/weekly-plan 스킬', en: '/weekly-plan skill', detailKo: '할 일을 받아 우선순위와 주간 계획으로 정리하고, 원하면 선호를 메모리에 저장합니다.', detailEn: 'Turns your to-dos into priorities and a weekly plan, optionally saving preferences to memory.', needs: [],
    skill: { name: 'weekly-plan', instructions: 'Collect the user\'s tasks and constraints for the week. Group and prioritize them, estimate effort, and propose a day-by-day plan. Ask before saving any preference to memory.', requirements: 'A list of tasks or goals from the user.', approvalBoundaries: approvalDefault } },
  { id: 'prompt-inbox', role: 'personal', ko: '시작 프롬프트: 받은 메일 정리', en: 'Starter: triage my inbox', detailKo: '연결된 메일함에서 답장이 필요한 메일을 골라 초안을 제안합니다. 보내기 전에는 항상 승인을 받습니다.', detailEn: 'Finds mail needing replies in connected inboxes and proposes drafts. Sending always needs approval.', needs: [{ target: { surface: 'plugins', page: 'mail' }, ko: '메일함 연결', en: 'Connect an inbox' }],
    prompt: { ko: '연결된 메일함에서 최근 메일 중 답장이 필요한 것을 골라 요약하고, 답장 초안을 제안해 주세요. 보내기 전에는 반드시 확인을 받아 주세요.', en: 'From my connected inbox, pick recent mail that needs a reply, summarize it and propose reply drafts. Always ask before sending.' } },
  { id: 'prompt-slack', role: 'personal', ko: '시작 프롬프트: Slack에서 봇 사용', en: 'Starter: use the bot from Slack', detailKo: 'Slack 봇 화면에서 연결하면 Slack 메시지로 이 봇에게 작업을 맡길 수 있습니다.', detailEn: 'Connect on the Slack bot page to hand this bot work from Slack messages.', needs: [{ target: { surface: 'plugins', page: 'slack' }, ko: 'Slack 봇 연결', en: 'Connect the Slack bot' }],
    prompt: { ko: 'Slack에서 이 봇에게 맡기기 좋은 반복 요청 세 가지를 제안하고, 각 요청을 어떻게 표현하면 좋을지 예시를 보여 주세요.', en: 'Suggest three recurring requests I could hand to this bot from Slack, with example phrasings for each.' } },
];

export function onboardingPending(): boolean {
  try { return localStorage.getItem(storageKey) === null; } catch { return false; }
}

type Outcome = { id: string; ok: boolean; message: string };
export function Onboarding({ onClose, onPrompt, onOpenPage, onAccounts, t }: { onClose: () => void; onPrompt: (text: string) => void; onOpenPage: (target: PanelTarget) => void; onAccounts: () => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<'roles' | 'items' | 'done'>('roles');
  const [selectedRoles, setSelectedRoles] = useState<RoleId[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [prompt, setPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const persist = (status: 'dismissed' | 'completed') => { try { localStorage.setItem(storageKey, JSON.stringify({ status, at: new Date().toISOString() })); } catch { /* Without storage the guide may reappear next launch. */ } };
  const dismiss = () => { persist('dismissed'); onClose(); };
  const visible = recommendations.filter(item => selectedRoles.includes(item.role));
  const needs = [...new Map(visible.filter(item => skills.includes(item.id) || prompt === item.id).flatMap(item => item.needs).map(need => [need.target.page + need.ko, need])).values()];

  async function finish() {
    setBusy(true);
    const results: Outcome[] = [];
    for (const item of recommendations.filter(entry => skills.includes(entry.id) && entry.skill)) {
      try {
        await api('/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...item.skill, sessionIds: null, enabled: true }) });
        results.push({ id: item.id, ok: true, message: t('스킬을 만들었습니다.', 'Skill created.') });
      } catch (cause) { results.push({ id: item.id, ok: false, message: errorMessage(cause) }); }
    }
    const chosen = recommendations.find(entry => entry.id === prompt)?.prompt;
    if (chosen) { onPrompt(t(chosen.ko, chosen.en)); results.push({ id: prompt!, ok: true, message: t('메시지 입력창에 넣었습니다. 확인 후 보내세요.', 'Placed in the composer. Review it, then send.') }); }
    setOutcomes(results); setBusy(false); setStep('done'); persist('completed');
  }

  return <dialog ref={dialog} className="onboarding-dialog" aria-labelledby="onboarding-title" onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header><Compass size={18} /><h2 id="onboarding-title">{t('My-bot 시작 가이드', 'Getting started with My-bot')}</h2><button className="icon-button" onClick={dismiss} aria-label={t('가이드 닫기', 'Close guide')}><X size={18} /></button></header>
    {step === 'roles' && <section>
      <p>{t('주로 어떤 일에 쓰실 건가요? 고른 항목에 맞는 스킬과 시작 프롬프트를 추천합니다. 아무것도 자동으로 만들지 않으며 원하는 것만 선택해 만들 수 있습니다.', 'What will you mainly use it for? You will get matching skills and starter prompts. Nothing is created automatically; only what you select.')}</p>
      <div className="onboarding-roles">{roles.map(({ id, ko, en, icon: Icon }) => <button key={id} type="button" aria-pressed={selectedRoles.includes(id)} onClick={() => setSelectedRoles(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])}><Icon size={18} /><span>{t(ko, en)}</span>{selectedRoles.includes(id) && <Check size={14} />}</button>)}</div>
      <p className="onboarding-note">{t('Claude / Codex 계정과 Docker 실행 환경 설정은 별도의 설정 화면에서 합니다.', 'Claude / Codex accounts and the Docker environment are set up separately.')} <button type="button" className="text-button" onClick={() => { onClose(); onAccounts(); }}>{t('실행 환경 설정 열기', 'Open environment setup')}</button></p>
      <footer><button type="button" className="button secondary" onClick={dismiss}>{t('건너뛰기', 'Skip')}</button><button type="button" className="button primary" disabled={!selectedRoles.length} onClick={() => setStep('items')}>{t('다음', 'Next')}</button></footer>
    </section>}
    {step === 'items' && <section>
      <p>{t('만들 항목을 선택하세요. 스킬은 모든 봇에서 /이름 으로 쓸 수 있고, 시작 프롬프트는 하나만 입력창에 넣습니다.', 'Choose what to create. Skills work as /name in every bot; one starter prompt goes into the composer.')}</p>
      <div className="onboarding-items">{visible.map(item => {
        const isSkill = Boolean(item.skill);
        const checked = isSkill ? skills.includes(item.id) : prompt === item.id;
        return <label key={item.id} className="onboarding-item">
          <input type={isSkill ? 'checkbox' : 'radio'} name={isSkill ? undefined : 'starter-prompt'} checked={checked} onChange={() => isSkill ? setSkills(current => current.includes(item.id) ? current.filter(entry => entry !== item.id) : [...current, item.id]) : setPrompt(current => current === item.id ? null : item.id)} onClick={() => { if (!isSkill && checked) setPrompt(null); }} />
          <span><strong>{t(item.ko, item.en)}</strong><small>{t(item.detailKo, item.detailEn)}</small>{item.needs.length > 0 && <em>{t('필요한 연결', 'Needs')}: {item.needs.map(need => t(need.ko, need.en)).join(' · ')}</em>}</span>
        </label>;
      })}</div>
      {needs.length > 0 && <div className="onboarding-needs"><CircleAlert size={14} /><span>{t('선택한 항목은 다음 연결이 있어야 제대로 동작합니다. 완료 후 해당 화면에서 직접 설정하세요.', 'Selected items need these connections. Set them up yourself afterwards.')}</span><ul>{needs.map(need => <li key={need.target.page + need.ko}>{t(need.ko, need.en)}</li>)}</ul></div>}
      <footer><button type="button" className="button secondary" onClick={() => setStep('roles')}>{t('이전', 'Back')}</button><button type="button" className="button primary" disabled={busy || (!skills.length && !prompt)} onClick={() => void finish()}>{busy ? <LoaderCircle size={14} className="spin" /> : null}{t('선택한 항목 만들기', 'Create selected')}</button></footer>
    </section>}
    {step === 'done' && <section>
      <ul className="onboarding-results">{outcomes.map(outcome => { const item = recommendations.find(entry => entry.id === outcome.id)!; return <li key={outcome.id} className={outcome.ok ? '' : 'failed'}>{outcome.ok ? <Check size={14} /> : <CircleAlert size={14} />}<strong>{t(item.ko, item.en)}</strong><span>{outcome.message}</span></li>; })}</ul>
      {needs.length > 0 && <div className="onboarding-links">{[...new Map(needs.map(need => [need.target.page, need])).values()].map(need => <button key={need.target.page} type="button" className="text-button" onClick={() => { onClose(); onOpenPage(need.target); }}>{t(need.ko, need.en)} →</button>)}</div>}
      <footer><button type="button" className="button primary" onClick={onClose}>{t('완료', 'Done')}</button></footer>
    </section>}
  </dialog>;
}
