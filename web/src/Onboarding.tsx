import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Compass, FilePen, FileText, Mail, Repeat, X } from 'lucide-react';
import type { PanelTarget } from './BotDetailPane';
import type { Translate } from './shell-locale';
import { api } from './use-session';

const storageKey = 'my-bot:onboarding';
type RoleId = 'mail' | 'forms' | 'report' | 'automation';
interface Need { target: PanelTarget; ko: string; en: string }
interface Role { id: RoleId; ko: string; en: string; icon: typeof Mail; skills: string[]; prompts: Starter[]; needs: Need[] }
interface Starter { id: string; ko: string; en: string; detailKo: string; detailEn: string }

const dooray: Need = { target: { surface: 'plugins', page: 'dooray' }, ko: '두레이 연결', en: 'Connect Dooray' };
// Only the work the app is built for. Skills are the bundled ones (server/builtin-skills.ts): nothing is created here.
const roles: Role[] = [
  { id: 'mail', ko: '메일로 온 요청 처리', en: 'Requests that arrive by mail', icon: Mail, skills: ['mail', 'dooray'], needs: [dooray], prompts: [
    { id: 'mail-pick', ko: '최근 두레이 메일 중 처리할 요청을 골라서 /mail 순서대로 결과물과 회신 초안까지 만들어 주세요. 보내기 전에는 확인을 받아 주세요.', en: 'Pick a request from my recent Dooray mail and follow /mail through to the deliverable and a reply draft. Ask before sending.', detailKo: '메일 선택 → 결과물 → 회신 초안(임시 보관함)', detailEn: 'Pick a mail → deliverable → reply draft' },
  ] },
  { id: 'forms', ko: '양식 · 한글 문서', en: 'Forms and Hangul documents', icon: FilePen, skills: ['form', 'hwp'], needs: [], prompts: [
    { id: 'form-fill', ko: '양식 파일을 첨부할게요. /form 으로 구조를 먼저 파악하고, 무엇을 채울지 확인받은 뒤 작성본을 만들어 주세요.', en: 'I will attach a form. Use /form to read its structure first, confirm what to fill in, then make the filled copy.', detailKo: '받은 양식(hwp·hwpx·xlsx·pptx) 작성 · 보낼 때 양식 파일 첨부', detailEn: 'Fills a received form (hwp, hwpx, xlsx, pptx) · attach the form when you send' },
  ] },
  { id: 'report', ko: '보고서 · 조사', en: 'Reports and research', icon: FileText, skills: ['research', 'report', 'verify'], needs: [], prompts: [
    { id: 'report-draft', ko: '/report 로 보고서를 쓰고 싶어요. 주제와 독자를 먼저 물어보고, 개요를 확인받은 뒤 한글 문서로 작성해 주세요.', en: 'I want a report with /report. Ask about the topic and audience first, confirm an outline, then write it as a Hangul document.', detailKo: '주제·독자 확인 → 개요 → 한글 보고서.', detailEn: 'Topic and audience → outline → Hangul report.' },
  ] },
  { id: 'automation', ko: '반복 업무', en: 'Recurring work', icon: Repeat, skills: [], needs: [dooray], prompts: [
    { id: 'routine-brief', ko: '평일 아침 9시에 새로 온 두레이 메일을 요약해 처리할 것부터 알려 주는 루틴을 이 봇에 만들어 주세요.', en: 'Create a routine on this bot that summarizes new Dooray mail every weekday at 9:00, most urgent first.', detailKo: '봇 루틴으로 등록 (정해진 시각에 자동 실행) · 시각 변경·끄기는 루틴 화면', detailEn: 'Registered as a bot routine (runs on schedule) · change or pause it in Routines' },
    { id: 'routine-find', ko: '반복해서 하는 업무를 자동화하고 싶어요. 제 업무를 몇 가지 질문으로 파악한 뒤, My-bot 루틴과 스킬로 만들 수 있는 후보를 우선순위대로 제안해 주세요.', en: 'I want to automate recurring work. Ask a few questions about my tasks, then propose prioritized candidates for My-bot routines and skills.', detailKo: '업무 질문 → 루틴·스킬 후보 제안', detailEn: 'Questions about your work → routine and skill candidates' },
  ] },
];

export function onboardingPending(): boolean {
  try { return localStorage.getItem(storageKey) === null; } catch { return false; }
}

type SkillState = Map<string, boolean>;
export function Onboarding({ onClose, onPrompt, onOpenPage, onAccounts, t }: { onClose: () => void; onPrompt: (text: string) => void; onOpenPage: (target: PanelTarget) => void; onAccounts: () => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<'roles' | 'items'>('roles');
  const [selectedRoles, setSelectedRoles] = useState<RoleId[]>([]);
  const [prompt, setPrompt] = useState<string | null>(null);
  // Bundled skills can be turned off or deleted; only list them as they are.
  const [installed, setInstalled] = useState<SkillState | null>(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    void api<{ skills: { name: string; enabled: boolean }[] }>('/api/skills').then(result => setInstalled(new Map(result.skills.map(skill => [skill.name, skill.enabled])))).catch(() => setInstalled(new Map()));
  }, []);
  const persist = (status: 'dismissed' | 'completed') => { try { localStorage.setItem(storageKey, JSON.stringify({ status, at: new Date().toISOString() })); } catch { /* Without storage the guide may reappear next launch. */ } };
  const dismiss = () => { persist('dismissed'); onClose(); };
  const visible = roles.filter(role => selectedRoles.includes(role.id));
  const skills = [...new Set(visible.flatMap(role => role.skills))];
  const needs = [...new Map(visible.flatMap(role => role.needs).map(need => [need.target.page, need])).values()];
  const starters = visible.flatMap(role => role.prompts);

  function finish() {
    const chosen = starters.find(item => item.id === prompt);
    if (chosen) onPrompt(t(chosen.ko, chosen.en));
    persist('completed');
    onClose();
  }

  return <dialog ref={dialog} className="onboarding-dialog" aria-labelledby="onboarding-title" onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header><Compass size={18} /><h2 id="onboarding-title">{t('My-bot 시작 가이드', 'Getting started with My-bot')}</h2><button className="icon-button" onClick={dismiss} aria-label={t('가이드 닫기', 'Close guide')}><X size={18} /></button></header>
    {step === 'roles' && <section>
      <p>{t('맡길 일 선택 → 관련 스킬과 시작 메시지 표시\n※ 자동으로 만들거나 보내는 것은 없음', 'Choose your work → see its skills and a starter message\n※ Nothing is created or sent automatically').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
      <div className="onboarding-roles">{roles.map(({ id, ko, en, icon: Icon }) => <button key={id} type="button" aria-pressed={selectedRoles.includes(id)} onClick={() => setSelectedRoles(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])}><Icon size={18} /><span>{t(ko, en)}</span>{selectedRoles.includes(id) && <Check size={14} />}</button>)}</div>
      <p className="onboarding-note">{t('Claude / ChatGPT 로그인·Docker 환경: 준비 상태에서 설정', 'Claude / ChatGPT sign-in and Docker environment: set up in Readiness')} <button type="button" className="text-button" onClick={() => { onClose(); onAccounts(); }}>{t('준비 상태 열기', 'Open readiness')}</button></p>
      <footer><button type="button" className="button secondary" onClick={dismiss}>{t('건너뛰기', 'Skip')}</button><button type="button" className="button primary" disabled={!selectedRoles.length} onClick={() => setStep('items')}>{t('다음', 'Next')}</button></footer>
    </section>}
    {step === 'items' && <section>
      {skills.length > 0 && <>
        <p>{t('기본 제공 스킬\n사용: 메시지 앞에 /이름 입력 (요청에 맞으면 봇이 자동 사용)', 'Built-in skills\nUse: start a message with /name (the bot also picks one when the request fits)').split('\n').flatMap((line, index) => index ? [<br key={index} />, line] : [line])}</p>
        <ul className="onboarding-results">{skills.map(name => {
          const enabled = installed?.get(name);
          return <li key={name} className={installed && enabled !== true ? 'failed' : ''}>{installed && enabled !== true ? <CircleAlert size={14} /> : <Check size={14} />}<strong>/{name}</strong>
            {installed && enabled === false && <span>{t('꺼짐 · 봇 › 스킬에서 켜기', 'Off · turn it on in the bot’s Skills')}</span>}
            {installed && enabled === undefined && <span>{t('삭제됨', 'Deleted')}</span>}</li>;
        })}</ul>
      </>}
      <p>{t('시작 메시지 선택 → 입력창에 입력됨 → 확인 후 직접 전송', 'Pick a starter message → it goes into the composer → review and send it yourself')}</p>
      <div className="onboarding-items">{starters.map(item => {
        const checked = prompt === item.id;
        return <label key={item.id} className="onboarding-item">
          <input type="radio" name="starter-prompt" checked={checked} onChange={() => setPrompt(item.id)} onClick={() => { if (checked) setPrompt(null); }} />
          <span><strong>{t(item.ko, item.en)}</strong><small>{t(item.detailKo, item.detailEn)}</small></span>
        </label>;
      })}</div>
      {needs.length > 0 && <div className="onboarding-needs"><CircleAlert size={14} /><span>{t('필요한 연결', 'Connections needed')}</span><ul>{needs.map(need => <li key={need.target.page}><button type="button" className="text-button" onClick={() => { persist('completed'); onClose(); onOpenPage(need.target); }}>{t(need.ko, need.en)} →</button></li>)}</ul></div>}
      <footer><button type="button" className="button secondary" onClick={() => setStep('roles')}>{t('이전', 'Back')}</button><button type="button" className="button primary" onClick={finish}>{prompt ? t('입력창에 넣기', 'Put in composer') : t('완료', 'Done')}</button></footer>
    </section>}
  </dialog>;
}
