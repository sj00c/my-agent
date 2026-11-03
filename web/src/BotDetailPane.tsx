import { useEffect, useState } from 'react';
import type { Routine } from '../../shared/automation';
import type { ComputerStatus } from '../../shared/computer';
import type { ProductBot } from '../../shared/product';
import { ApprovalPanel } from './ApprovalPanel';
import { ArtifactBrowser } from './ArtifactPanel';
import { AutomationPanel } from './AutomationPanel';
import { BotAvatar } from './BotAvatar';
import { BotDetailsPanel } from './BotDetailsPanel';
import { CollaborationPanel } from './CollaborationPanel';
import { ComputerPanel } from './ComputerPanel';
import { Icon, type IconName } from './Icon';
import { pluginsPages, type PluginsPage } from './PluginsDialog';
import type { SessionState } from './session-state';
import { settingsPages, type SettingsPage } from './SettingsDialog';
import { SkillsPanel } from './SkillsPanel';
import type { Translate } from './shell-locale';
import { api } from './use-session';
import './grok-panels.css';

export type BotDetailTab = 'overview' | 'computer' | 'routines' | 'skills' | 'memory' | 'references' | 'files' | 'settings' | 'group' | 'approvals';
export type PanelTarget = { surface: 'plugins'; page: PluginsPage } | { surface: 'settings'; page: SettingsPage } | { surface: 'bot'; page: BotDetailTab };

const botTabs: { id: BotDetailTab; ko: string; en: string; icon: IconName; hintKo: string; hintEn: string }[] = [
  { id: 'overview', ko: '개요', en: 'Overview', icon: 'robot', hintKo: '', hintEn: '' },
  { id: 'computer', ko: '컴퓨터', en: 'Computer', icon: 'display', hintKo: '이 봇 전용 브라우저 실시간 화면', hintEn: 'Live view of this bot’s browser' },
  { id: 'routines', ko: '루틴', en: 'Routines', icon: 'calendar-clock', hintKo: '일정·이벤트로 실행되는 작업', hintEn: 'Scheduled and event-triggered work' },
  { id: 'skills', ko: '스킬', en: 'Skills', icon: 'skills', hintKo: '/명령으로 쓰는 재사용 지침', hintEn: 'Reusable /command instructions' },
  { id: 'memory', ko: '메모리와 지식', en: 'Memory & knowledge', icon: 'brain', hintKo: '이 봇이 기억하는 사실과 지침', hintEn: 'Facts and instructions this bot keeps' },
  { id: 'references', ko: '참고 자료', en: 'Reference files', icon: 'library', hintKo: '봇이 읽기만 하는 원본 자료', hintEn: 'Read-only source material' },
  { id: 'files', ko: '파일', en: 'Files', icon: 'folder', hintKo: '대화 작업 공간의 파일', hintEn: 'Files in the conversation workspace' },
  { id: 'group', ko: '그룹', en: 'Group', icon: 'people', hintKo: '여러 봇이 함께하는 그룹 대화', hintEn: 'Group conversations with other bots' },
  { id: 'approvals', ko: '승인', en: 'Approvals', icon: 'shield', hintKo: '대기 중인 승인과 이 봇의 정책', hintEn: 'Pending approvals and this bot’s policy' },
  { id: 'settings', ko: '설정', en: 'Settings', icon: 'settings-gear', hintKo: '이름·아바타·알림·템플릿 공유', hintEn: 'Name, avatar, notifications, sharing' },
];

/** Every Plugins page, Settings page and bot tab; the command palette indexes this list. */
export const panelTargets: { target: PanelTarget; ko: string; en: string; icon: IconName }[] = [
  ...botTabs.filter(tab => tab.id !== 'overview').map(({ id, ko, en, icon }) => ({ target: { surface: 'bot' as const, page: id }, ko, en, icon })),
  ...pluginsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'plugins' as const, page: id }, ko: `플러그인 · ${ko}`, en: `Plugins · ${en}`, icon })),
  ...settingsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'settings' as const, page: id }, ko: `설정 · ${ko}`, en: `Settings · ${en}`, icon })),
];

interface Props { sessionId: string | null; tab: BotDetailTab; onTab: (tab: BotDetailTab) => void; onClose: () => void; state: SessionState; onChange: () => void; onArtifact: (path: string) => void; t: Translate }

/** Grok's right-hand bot detail pane: overview (computer preview + routines) and one view per bot surface. */
export default function BotDetailPane({ sessionId, tab, onTab, onClose, state, onChange, onArtifact, t }: Props) {
  const [routineId, setRoutineId] = useState<string | null>(null);
  const [bot, setBot] = useState<ProductBot | null>(null);
  useEffect(() => {
    setRoutineId(null); setBot(null);
    if (!sessionId) return;
    let alive = true;
    void api<{ bot: ProductBot }>(`/api/product/bots/${encodeURIComponent(sessionId)}`).then(result => { if (alive) setBot(result.bot); }).catch(() => undefined);
    return () => { alive = false; };
  }, [sessionId]);
  const name = bot?.profile.label || bot?.title || state.session?.title || '';
  const current = botTabs.find(item => item.id === tab)!;
  const openRoutine = (id: string | null) => { setRoutineId(id); onTab('routines'); };
  return <div className="gk bot-pane">
    <header className="bot-pane-head">
      <div className="gk-row">{tab !== 'overview' && <button type="button" className="gk-icon-button" onClick={() => { setRoutineId(null); onTab('overview'); }} aria-label={t('개요로 돌아가기', 'Back to overview')} title={t('뒤로', 'Back')}><Icon name="chevron-left" size={18} /></button>}</div>
      <h2>{tab === 'overview' ? name || t('봇 정보', 'Bot details') : t(current.ko, current.en)}</h2>
      <div className="gk-row">
        {tab !== 'settings' && sessionId && <button type="button" className="gk-icon-button" onClick={() => onTab('settings')} aria-label={t('봇 설정', 'Bot settings')} title={t('봇 설정', 'Bot settings')}><Icon name="settings-gear" size={17} /></button>}
        <button type="button" className="gk-icon-button" onClick={onClose} aria-label={t('정보 패널 닫기', 'Close details')} title={t('닫기', 'Close')}><Icon name="chevron-double-right" size={18} /></button>
      </div>
    </header>
    <div className="bot-pane-body">
      {!sessionId ? <div className="gk-empty"><Icon name="robot" size={24} /><p>{t('봇을 선택하면 정보가 표시됩니다.', 'Select a bot to see its details.')}</p></div> : <>
        {tab === 'overview' && <Overview sessionId={sessionId} name={name} bot={bot} state={state} onTab={onTab} onRoutine={openRoutine} t={t} />}
        {tab === 'computer' && <ComputerPanel sessionId={sessionId} />}
        {tab === 'routines' && <AutomationPanel key={`${sessionId}:${routineId ?? ''}`} sessionId={sessionId} initialRoutineId={routineId} />}
        {tab === 'skills' && <SkillsPanel sessionId={sessionId} />}
        {(tab === 'settings' || tab === 'memory' || tab === 'references') && <BotDetailsPanel key={sessionId} sessionId={sessionId} view={tab} onChange={onChange} />}
        {tab === 'files' && <ArtifactBrowser sessionId={sessionId} onOpen={onArtifact} />}
        {tab === 'group' && <CollaborationPanel key={sessionId} sessionId={sessionId} />}
        {tab === 'approvals' && <ApprovalPanel sessionId={sessionId} />}
      </>}
    </div>
  </div>;
}
export { BotDetailPane };

function Overview({ sessionId, name, bot, state, onTab, onRoutine, t }: { sessionId: string; name: string; bot: ProductBot | null; state: SessionState; onTab: (tab: BotDetailTab) => void; onRoutine: (id: string | null) => void; t: Translate }) {
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  useEffect(() => {
    let alive = true;
    setComputer(null); setRoutines(null);
    void api<ComputerStatus>(`/api/computer/${encodeURIComponent(sessionId)}/status`).then(value => { if (alive) setComputer(value); }).catch(() => undefined);
    void api<{ routines: Routine[] }>(`/api/routines?sessionId=${encodeURIComponent(sessionId)}`).then(value => { if (alive) setRoutines(value.routines); }).catch(() => { if (alive) setRoutines([]); });
    return () => { alive = false; };
  }, [sessionId]);
  const usages = Object.values(state.usage);
  const usage = usages.reduce((sum, turn) => ({ input: sum.input + turn.inputTokens, output: sum.output + turn.outputTokens, cost: sum.cost + (turn.costUsd ?? 0) }), { input: 0, output: 0, cost: 0 });
  const latestCost = usages.findLast(turn => turn.costUsd !== undefined)?.costUsd;
  const cost = state.session?.provider === 'claude' ? latestCost : latestCost === undefined ? undefined : usage.cost;
  const when = (routine: Routine) => {
    const schedule = routine.schedule;
    if (schedule.kind === 'provider') return t(`${schedule.provider} · ${schedule.event} 이벤트 시`, `On ${schedule.provider} · ${schedule.event}`);
    if (schedule.kind === 'webhook') return t('웹훅 이벤트 시', 'On webhook events');
    const next = routine.nextRunAt ? new Date(routine.nextRunAt).toLocaleString(t('ko-KR', 'en-US'), { timeZone: schedule.timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : t('예정 없음', 'Not scheduled');
    return schedule.kind === 'interval' ? t(`${schedule.minutes}분마다 · 다음 ${next}`, `Every ${schedule.minutes} min · next ${next}`) : t(`다음 실행 ${next}`, `Next ${next}`);
  };
  return <>
    <section aria-label={t('컴퓨터', 'Computer')}>
      <button type="button" className="bot-screen" onClick={() => onTab('computer')} aria-label={t(`${name}의 화면 열기`, `Open ${name}’s screen`)}><Icon name="display" size={22} /></button>
      <p className="bot-screen-caption">{t(`${name}의 화면`, `${name}’s screen`)}{computer && <span className={`gk-badge${computer.running ? ' ok' : ''}`}>{computer.running ? t('실행 중', 'Running') : t('중지됨', 'Stopped')}</span>}</p>
    </section>
    <section aria-label={t('루틴', 'Routines')}>
      <div className="bot-pane-section-head"><h3>{t('루틴', 'Routines')}</h3><button type="button" className="gk-icon-button" onClick={() => onRoutine('new')} aria-label={t('새 루틴', 'New routine')} title={t('새 루틴', 'New routine')}><Icon name="plus" size={16} /></button></div>
      {routines === null ? <p className="bot-pane-muted">{t('불러오는 중…', 'Loading…')}</p> : !routines.length ? <button type="button" className="bot-pane-item" onClick={() => onRoutine('new')}><Icon name="calendar-clock" size={16} className="bot-pane-item-icon" /><span><strong>{t('루틴 추가', 'Add a routine')}</strong><small>{t('정해진 시간에 이 봇이 할 일을 맡기세요', 'Give this bot scheduled work')}</small></span><span /></button>
        : <ul className="bot-pane-list">{routines.map(routine => <li key={routine.id}><button type="button" className="bot-pane-item" onClick={() => onRoutine(routine.id)}>
          <Icon name="clock" size={16} className={`routine-dot ${routine.enabled ? 'on' : 'off'}`} />
          <span><strong>{routine.name}</strong><small>{routine.enabled ? when(routine) : t('일시정지', 'Paused')}</small></span><span />
        </button></li>)}</ul>}
    </section>
    <section aria-label={t('봇 정보', 'Bot details')}>
      <div className="bot-pane-section-head"><h3>{t('이 봇', 'This bot')}</h3></div>
      <ul className="bot-pane-list">{botTabs.filter(item => item.id !== 'overview' && item.id !== 'computer' && item.id !== 'routines').map(item => <li key={item.id}><button type="button" className="bot-pane-item" onClick={() => onTab(item.id)}>
        {item.id === 'settings' && bot ? <BotAvatar profile={bot.profile} id={bot.id} title={bot.title} size={20} /> : <Icon name={item.icon} size={16} className="bot-pane-item-icon" />}
        <span><strong>{t(item.ko, item.en)}</strong><small>{t(item.hintKo, item.hintEn)}</small></span>
        <span className="bot-pane-item-end"><Icon name="chevron-right" size={14} /></span>
      </button></li>)}</ul>
    </section>
    {usages.length > 0 && <section className="bot-pane-usage gk-card" aria-label={t('사용량', 'Usage')}>
      <h3>{t('사용량', 'Usage')}</h3>
      <dl><dt>{t('입력 토큰', 'Input tokens')}</dt><dd>{usage.input.toLocaleString()}</dd><dt>{t('출력 토큰', 'Output tokens')}</dt><dd>{usage.output.toLocaleString()}</dd>{cost !== undefined && <><dt>{t('보고된 비용 (USD)', 'Reported cost (USD)')}</dt><dd>${cost.toFixed(4)}</dd></>}</dl>
      <small>{t('SDK에서 보고한 사용량입니다. Claude 비용은 최근 누적 보고값입니다.', 'Usage reported by the SDK. Claude cost is the latest cumulative report.')}</small>
    </section>}
  </>;
}
