import { useEffect, useRef, useState } from 'react';
import { blockingItems, fixAllSteps, setupStage, type SetupStage } from '../../shared/setup';
import type { Provider } from '../../shared/types';
import { Icon, type IconName } from './Icon';
import { ProviderIcon } from './Icons';
import { FixAll, useSetupStatus } from './SetupPanel';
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
export function SetupNotice({ serverError, botLogin, openSignal, onDetails, onAccounts, onRetry, onSettled, t }: Props) {
  const { status, running, load } = useSetupStatus(false);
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
    // A modal dialog above the card (onboarding, sign-in) owns its own clicks and Escape.
    const modal = () => Boolean(document.querySelector('dialog[open]'));
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (modal() || !(target instanceof Node) || card.current?.contains(target) || button.current?.contains(target)) return;
      dismissRef.current();
    };
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !modal()) { dismissRef.current(); button.current?.focus(); } };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', keydown); };
  }, [shown]);

  if (!view) return null;
  const pill = PILL[view];
  const steps = status ? fixAllSteps(status.items) : [];
  const required = status?.items.filter(entry => !entry.optional) ?? [];
  const run = status?.run;
  const activeJob = status?.jobs.find(job => job.state === 'running');
  const accounts = (provider?: Provider) => { setOpen(false); onAccounts(provider); };
  const details = () => { setOpen(false); onDetails(); };

  const title = view === 'server' ? t('서버 상태를 확인하지 못했습니다', 'Could not check the server')
    : view === 'working' ? t('이 PC를 준비하고 있습니다', 'Setting up this PC')
    : view === 'restart' ? t('PC를 다시 시작해 주세요', 'Restart this PC')
    : view === 'failed' ? t('준비 중 문제가 생겼습니다', 'Setup ran into a problem')
    : view === 'environment' ? t('이 PC에서 봇을 쓰려면 준비가 필요합니다', 'This PC needs setup before bots can run')
    : view === 'accounts' ? t('이제 계정에 로그인하세요', 'Now sign in to an account')
    : view === 'bot-login' ? t(`${providerLabel(botLogin!)} 로그인이 필요합니다`, `Sign in to ${providerLabel(botLogin!)}`)
    : t('준비를 마쳤습니다', 'Everything is ready');
  const description = view === 'server' ? serverError
    : view === 'working' ? t('끝나면 알려 드립니다. 그동안 다른 일을 하셔도 됩니다.', 'You will be notified when it finishes. You can keep working meanwhile.')
    : view === 'restart' ? t('재시작한 뒤 My-bot을 열면 남은 준비를 자동으로 이어서 진행합니다.', 'After restarting, open My-bot and it continues the remaining setup by itself.')
    : view === 'failed' ? t('아래 내용을 확인한 뒤 다시 시도하세요.', 'Check the message below, then try again.')
    : view === 'environment' ? (steps.length
      ? t('버튼 한 번으로 순서대로 준비합니다. 설치나 변경은 확인을 받은 뒤에만 진행합니다.', 'One click prepares everything in order. Nothing is installed or changed before you confirm.')
      : t('남은 항목은 직접 설치해야 합니다. 자세히에서 항목별 안내를 확인하세요.', 'The remaining items need a manual install. Open Details for guidance on each item.'))
    : view === 'accounts' ? t('이 PC 준비는 끝났습니다. Claude 또는 Codex 중 하나에만 로그인하면 바로 시작할 수 있습니다.', 'This PC is ready. Sign in to either Claude or Codex to start.')
    : view === 'bot-login' ? t(`이 봇은 ${providerLabel(botLogin!)} 계정으로 실행됩니다. 로그인하면 바로 요청할 수 있습니다.`, `This bot runs on your ${providerLabel(botLogin!)} account. Sign in and it can take requests.`)
    : t('이제 봇에게 요청할 수 있습니다.', 'You can send requests to your bots now.');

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
        {!run && activeJob && <p className="setup-notice-text" role="status">{activeJob.message}</p>}
        {view === 'failed' && run?.state !== 'failed' && status?.jobs.filter(job => job.state === 'failed').map(job => <p key={job.id} className="setup-panel-error" role="alert">{job.message}</p>)}
        <FixAll status={status} running={running} onChanged={() => load(false)} onAccounts={() => accounts()} compact t={t} />
      </>}
      <div className="gk-row setup-notice-actions">
        {view === 'server' && <button type="button" className="gk-primary" onClick={onRetry}><Icon name="refresh" size={14} />{t('다시 확인', 'Check again')}</button>}
        {view === 'accounts' && (['claude', 'codex'] as const).map(provider => <button key={provider} type="button" className="setup-notice-provider" onClick={() => accounts(provider)}>
          <ProviderIcon provider={provider} size={20} />{t(`${providerLabel(provider)} 로그인`, `Sign in to ${providerLabel(provider)}`)}
        </button>)}
        {view === 'bot-login' && <button type="button" className="gk-primary" onClick={() => accounts(botLogin!)}><Icon name="key" size={14} />{t(`${providerLabel(botLogin!)} 로그인`, `Sign in to ${providerLabel(botLogin!)}`)}</button>}
        {view !== 'server' && view !== 'bot-login' && view !== 'done' && <button type="button" className="gk-ghost" onClick={details}>{t('자세히', 'Details')}<Icon name="arrow-right" size={12} /></button>}
      </div>
    </section>}
  </div>;
}
