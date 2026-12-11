import { useEffect, useRef, useState } from 'react';
import { blockingItems, fixAllSteps, setupStage, type SetupStage } from '../../shared/setup';
import type { Provider } from '../../shared/types';
import { Icon, type IconName } from './Icon';
import { ProviderIcon } from './Icons';
import { FixAll, lines, type SetupHook } from './SetupPanel';
import { THIS_COMPUTER } from './platform';
import { useEscapeLayer } from './escapeStack';
import type { Translate } from './shell-locale';

/** `server`: the app server did not answer. `bot-login`: the PC and one account are ready, but not the selected bot's. `done`: setup just finished. */
type View = Exclude<SetupStage, 'ready'> | 'server' | 'bot-login' | 'done';
type Tone = 'accent' | 'warn' | 'danger' | 'ok';

const PILL: Record<View, { icon: IconName; ko: string; en: string; tone: Tone }> = {
  server: { icon: 'error', ko: '서버 확인 실패', en: 'Server unavailable', tone: 'danger' },
  working: { icon: 'loading', ko: '준비 중…', en: 'Setting up…', tone: 'accent' },
  restart: { icon: 'refresh', ko: '재시작 필요', en: 'Restart needed', tone: 'warn' },
  failed: { icon: 'warning', ko: '준비 실패', en: 'Setup failed', tone: 'danger' },
  environment: { icon: 'warning', ko: '준비 필요', en: 'Setup needed', tone: 'warn' },
  accounts: { icon: 'key', ko: '로그인 필요', en: 'Sign in', tone: 'warn' },
  'bot-login': { icon: 'key', ko: '로그인 필요', en: 'Sign in', tone: 'warn' },
  done: { icon: 'check-circle', ko: '준비 완료', en: 'Ready', tone: 'ok' },
};
const DISMISSED = 'my-bot:setup-notice';
const DONE_MS = 6000;
const providerLabel = (provider: Provider) => provider === 'claude' ? 'Claude' : 'Codex';

interface Props {
  /** The checklist, shared with the caller so every screen judges readiness from the same items. */
  setup: SetupHook;
  /** Why `/api/health` failed, if it did. */
  serverError: string;
  /** The selected bot's provider when only that sign-in is missing. */
  botLogin: Provider | null;
  /** Increment to open the card (composer blocker, desktop notification click). */
  openSignal: number;
  onDetails: () => void;
  onAccounts: (provider?: Provider) => void;
  onRetry: () => void;
  /** A fix finished or an item changed: the caller refreshes its own health state. */
  onSettled: () => void;
  t: Translate;
}

/**
 * First-run setup as a notification in the chat header: a pill that exists only while something needs attention, and
 * a card under it that opens by itself once per situation. It walks the PC setup first and the Claude/Codex sign-in
 * next, so finishing one step announces the following one.
 */
export function SetupNotice({ setup, serverError, botLogin, openSignal, onDetails, onAccounts, onRetry, onSettled, t }: Props) {
  const { status, running, checking, load } = setup;
  const [open, setOpen] = useState(false);
  const [celebrate, setCelebrate] = useState(false);
  const card = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const stage = status ? setupStage(status) : null;
  const view: View | null = serverError ? 'server' : !stage ? null : stage !== 'ready' ? stage : botLogin ? 'bot-login' : celebrate ? 'done' : null;
  const blocking = status ? blockingItems(status.items) : [];
  // One key per situation: the card opens by itself when it changes and stays closed once dismissed for that key.
  const key = !view || view === 'working' || view === 'done' ? '' : `${view}:${view === 'bot-login' ? botLogin : blocking.map(entry => entry.id).join(',')}`;

  const finished = status?.jobs.filter(job => job.finishedAt).map(job => `${job.id}@${job.finishedAt}`).join(',') ?? '';
  const signature = status ? `${status.items.map(entry => `${entry.id}:${entry.state}`).join(',')}|${status.items.find(entry => entry.id === 'accounts')?.detail ?? ''}|${finished}` : '';
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const seenSignature = useRef('');
  useEffect(() => {
    if (signature && seenSignature.current && signature !== seenSignature.current) settledRef.current();
    seenSignature.current = signature;
  }, [signature]);

  const previousStage = useRef<SetupStage | null>(null);
  useEffect(() => {
    const before = previousStage.current;
    previousStage.current = stage;
    if (stage !== 'ready' || !before || before === 'ready') return;
    setCelebrate(true);
    setOpen(true);
    const timer = window.setTimeout(() => { setCelebrate(false); setOpen(false); }, DONE_MS);
    return () => window.clearTimeout(timer);
  }, [stage]);

  useEffect(() => {
    if (!key) return;
    if (sessionStorage.getItem(DISMISSED) !== key) setOpen(true);
  }, [key]);
  useEffect(() => { if (openSignal) setOpen(true); }, [openSignal]);

  const dismiss = () => { if (key) sessionStorage.setItem(DISMISSED, key); setOpen(false); };
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const shown = open && Boolean(view);
  useEffect(() => {
    if (!shown) return;
    // A modal dialog above the card (sign-in) owns its own clicks.
    const modal = () => Boolean(document.querySelector('dialog[open]'));
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (modal() || !(target instanceof Node) || card.current?.contains(target) || button.current?.contains(target)) return;
      dismissRef.current();
    };
    document.addEventListener('pointerdown', pointer);
    return () => document.removeEventListener('pointerdown', pointer);
  }, [shown]);
  useEscapeLayer(shown, () => { dismissRef.current(); button.current?.focus(); }, 'menu');

  if (!view) return null;
  const pill = PILL[view];
  const steps = status ? fixAllSteps(status.items) : [];
  const required = status?.items.filter(entry => !entry.optional) ?? [];
  const run = status?.run;
  const activeJob = status?.jobs.find(job => job.state === 'running');
  const accounts = (provider?: Provider) => { setOpen(false); onAccounts(provider); };
  const details = () => { setOpen(false); onDetails(); };

  const title = view === 'server' ? t('서버 상태를 확인하지 못했습니다', 'Could not check the server')
    : view === 'working' ? t(`${THIS_COMPUTER}를 준비하고 있습니다`, 'Setting up this computer')
    : view === 'restart' ? t('PC 재시작 필요', 'Restart this PC')
    : view === 'failed' ? t('준비 중 문제가 생겼습니다', 'Setup ran into a problem')
    : view === 'environment' ? t(`${THIS_COMPUTER}에서 봇을 쓰려면 준비가 필요합니다`, 'This computer needs setup before bots can run')
    : view === 'accounts' ? t('계정 로그인 필요', 'Sign in to an account')
    : view === 'bot-login' ? t(`${providerLabel(botLogin!)} 로그인이 필요합니다`, `Sign in to ${providerLabel(botLogin!)}`)
    : t('준비를 마쳤습니다', 'Everything is ready');
  const description = view === 'server' ? serverError
    : view === 'working' ? t('완료되면 알림 · 그동안 다른 작업 가능', 'You will be notified when done · you can keep working')
    : view === 'restart' ? t('재시작 후 My-bot 실행 → 남은 준비 자동 진행', 'Restart, then open My-bot → the remaining setup continues')
    : view === 'failed' ? t('아래 내용 확인 후 다시 시도', 'Check the message below, then try again')
    : view === 'environment' ? (steps.length
      ? t('버튼 1회로 아래 항목을 순서대로 준비', 'One click prepares the items below in order')
      : t('남은 항목은 직접 조치 필요 · [자세히]에서 항목별 안내 확인', 'Remaining items need manual action · see Details for each item'))
    : view === 'accounts' ? t(`${THIS_COMPUTER} 준비 완료 · Claude 또는 Codex 중 하나만 로그인하면 시작`, 'This computer is ready · sign in to Claude or Codex to start')
    : view === 'bot-login' ? t(`이 봇은 ${providerLabel(botLogin!)} 계정으로 실행 · 로그인 후 요청 가능`, `This bot runs on your ${providerLabel(botLogin!)} account · sign in to send requests`)
    : t('봇에게 요청 가능', 'You can send requests to your bots now');

  return <div className="setup-notice">
    <button ref={button} type="button" className="update-button setup-notice-button" data-tone={pill.tone} aria-expanded={shown} aria-haspopup="dialog" title={title}
      onClick={() => { if (shown) dismiss(); else { setOpen(true); window.requestAnimationFrame(() => card.current?.focus()); } }}>
      <Icon name={pill.icon} size={12} />{t(pill.ko, pill.en)}
    </button>
    {shown && <section ref={card} className="gk setup-notice-card" data-tone={pill.tone} role="dialog" aria-label={t('시작 준비 알림', 'Setup notice')} tabIndex={-1}>
      <div className="setup-notice-head">
        <span className="setup-notice-icon"><Icon name={pill.icon} size={16} /></span>
        <h3 role={view === 'failed' || view === 'server' ? 'alert' : 'status'}>{title}</h3>
        <button type="button" className="gk-icon-button" aria-label={t('알림 닫기', 'Dismiss')} title={t('알림 닫기', 'Dismiss')} onClick={dismiss}><Icon name="close" size={14} /></button>
      </div>
      <p className="setup-notice-text">{description}</p>
      {view !== 'server' && view !== 'bot-login' && required.length > 0 && <ol className="setup-notice-steps" aria-label={t('준비 순서', 'Setup steps')}>
        {required.map(entry => {
          const working = running && (run?.current === entry.id || activeJob?.id === entry.id);
          const state = entry.state === 'ok' ? 'ok' : working ? 'working' : 'todo';
          return <li key={entry.id} data-state={state}>
            <Icon name={state === 'ok' ? 'check-circle' : state === 'working' ? 'loading' : 'circle-filled'} size={14} />
            <span>{entry.label}</span>
            <small>{state === 'ok' ? t('준비됨', 'Ready') : state === 'working' ? t('진행 중', 'In progress') : entry.id === 'accounts' ? t('로그인 필요', 'Sign in') : t('필요', 'Needed')}</small>
          </li>;
        })}
      </ol>}
      {(view === 'environment' || view === 'working' || view === 'restart' || view === 'failed') && <>
        {!run && activeJob && <p className="setup-notice-text" role="status">{lines(activeJob.message)}</p>}
        {view === 'failed' && run?.state !== 'failed' && status?.jobs.filter(job => job.state === 'failed').map(job => <p key={job.id} className="setup-panel-error" role="alert">{lines(job.message)}</p>)}
        <FixAll status={status} running={running} onChanged={() => load(false)} onAccounts={() => accounts()} compact t={t} />
      </>}
      <div className="gk-row setup-notice-actions">
        {view === 'server' && <button type="button" className="gk-primary" onClick={onRetry}><Icon name="refresh" size={14} />{t('다시 확인', 'Check again')}</button>}
        {view === 'accounts' && (['claude', 'codex'] as const).map(provider => <button key={provider} type="button" className="setup-notice-provider" onClick={() => accounts(provider)}>
          <ProviderIcon provider={provider} size={20} />{t(`${providerLabel(provider)} 로그인`, `Sign in to ${providerLabel(provider)}`)}
        </button>)}
        {view === 'bot-login' && <button type="button" className="gk-primary" onClick={() => accounts(botLogin!)}><Icon name="key" size={14} />{t(`${providerLabel(botLogin!)} 로그인`, `Sign in to ${providerLabel(botLogin!)}`)}</button>}
        {(view === 'environment' || view === 'failed' || view === 'restart') && <button type="button" className="gk-ghost" disabled={checking} onClick={() => void load(true)}><Icon name={checking ? 'loading' : 'refresh'} size={14} />{t('다시 확인', 'Check again')}</button>}
        {view !== 'server' && view !== 'bot-login' && view !== 'done' && <button type="button" className="gk-ghost" onClick={details}>{t('자세히', 'Details')}<Icon name="arrow-right" size={12} /></button>}
      </div>
    </section>}
  </div>;
}
