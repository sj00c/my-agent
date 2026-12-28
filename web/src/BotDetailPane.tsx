import { lazy, Suspense, useEffect, useState } from 'react';
import type { ComputerStatus } from '../../shared/computer';
import type { ProductBot } from '../../shared/product';
import { ApprovalPanel } from './ApprovalPanel';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import { botTabs, type BotDetailTab } from './panel-targets';
import type { SessionState } from './session-state';
import type { Translate } from './shell-locale';
import { api } from './use-session';
import type { BotManagementCategory } from './BotDetailsPanel';
import './grok-panels.css';
import './bot-management.css';

// Each tab body loads when its tab opens.
const ArtifactBrowser = lazy(() => import('./ArtifactPanel').then(module => ({ default: module.ArtifactBrowser })));
const AutomationPanel = lazy(() => import('./AutomationPanel').then(module => ({ default: module.AutomationPanel })));
const BotDetailsPanel = lazy(() => import('./BotDetailsPanel').then(module => ({ default: module.BotDetailsPanel })));
const CollaborationPanel = lazy(() => import('./CollaborationPanel').then(module => ({ default: module.CollaborationPanel })));
const ComputerPanel = lazy(() => import('./ComputerPanel').then(module => ({ default: module.ComputerPanel })));
const SkillsPanel = lazy(() => import('./SkillsPanel').then(module => ({ default: module.SkillsPanel })));

export type { BotDetailTab, PanelTarget } from './panel-targets';

interface Props { sessionId: string | null; tab: BotDetailTab; onTab: (tab: BotDetailTab) => void; onClose: () => void; state: SessionState; onChange: () => void; onArtifact: (path: string) => void; t: Translate }

/** Grok's right-hand bot detail pane: overview (shortcuts and settings groups) and one view per bot surface. */
export default function BotDetailPane({ sessionId, tab, onTab, onClose, state, onChange, onArtifact, t }: Props) {
  const [settingsCategory, setSettingsCategory] = useState<BotManagementCategory>('basic');
  const [bot, setBot] = useState<ProductBot | null>(null);
  useEffect(() => {
    setBot(null);
    if (!sessionId) return;
    let alive = true;
    void api<{ bot: ProductBot }>(`/api/product/bots/${encodeURIComponent(sessionId)}`).then(result => { if (alive) setBot(result.bot); }).catch(() => undefined);
    return () => { alive = false; };
  }, [sessionId]);
  useEffect(() => {
    if (tab !== 'settings') setSettingsCategory('basic');
  }, [tab]);
  const name = bot?.profile.label || bot?.title || state.session?.title || '';
  const current = botTabs.find(item => item.id === tab)!;
  const isManagementView = tab === 'overview' || tab === 'settings' || tab === 'memory' || tab === 'references';
  const openSettings = (category: BotManagementCategory = 'basic') => {
    setSettingsCategory(category);
    onTab('settings');
  };
  return <div className={`gk bot-pane${isManagementView ? ' bot-management-pane' : ''}`}>
    <header className="bot-pane-head">
      <div className="gk-row">{tab !== 'overview' && <button type="button" className="gk-icon-button" onClick={() => onTab('overview')} aria-label={t('봇 관리로 돌아가기', 'Back to bot management')} title={t('뒤로', 'Back')}><Icon name="chevron-left" size={18} /></button>}</div>
      <h2>{isManagementView ? t('봇 관리', 'Bot management') : t(current.ko, current.en)}</h2>
      <div className="gk-row">
        {!isManagementView && sessionId && <button type="button" className="gk-icon-button" onClick={() => openSettings()} aria-label={t('봇 관리', 'Bot management')} title={t('봇 관리', 'Bot management')}><Icon name="settings-gear" size={17} /></button>}
        <button type="button" className="gk-icon-button" onClick={onClose} aria-label={t('정보 패널 닫기', 'Close details')} title={t('닫기', 'Close')}><Icon name="chevron-double-right" size={18} /></button>
      </div>
    </header>
    <div className="bot-pane-body">
      {!sessionId ? <div className="gk-empty"><Icon name="robot" size={24} /><p>{t('봇을 선택하면 정보가 표시됩니다.', 'Select a bot to see its details.')}</p></div> : <Suspense fallback={<p className="bot-pane-muted" role="status">{t('불러오는 중…', 'Loading…')}</p>}>
        {tab === 'overview' && <Overview sessionId={sessionId} name={name} bot={bot} state={state} onTab={onTab} onSettings={openSettings} t={t} />}
        {tab === 'computer' && <ComputerPanel sessionId={sessionId} />}
        {tab === 'routines' && <AutomationPanel key={sessionId} sessionId={sessionId} botName={name} t={t} />}
        {tab === 'skills' && <SkillsPanel sessionId={sessionId} t={t} />}
        {(tab === 'settings' || tab === 'memory' || tab === 'references') && <BotDetailsPanel key={sessionId} sessionId={sessionId} view={tab} initialCategory={settingsCategory} onNavigate={onTab} onChange={onChange} />}
        {tab === 'files' && <ArtifactBrowser sessionId={sessionId} onOpen={onArtifact} />}
        {tab === 'group' && <CollaborationPanel key={sessionId} sessionId={sessionId} />}
        {tab === 'approvals' && <ApprovalPanel sessionId={sessionId} />}
      </Suspense>}
    </div>
  </div>;
}

function Overview({ sessionId, name, bot, state, onTab, onSettings, t }: { sessionId: string; name: string; bot: ProductBot | null; state: SessionState; onTab: (tab: BotDetailTab) => void; onSettings: (category?: BotManagementCategory) => void; t: Translate }) {
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const [routineCount, setRoutineCount] = useState<number | null | undefined>(null);
  useEffect(() => {
    let alive = true;
    setComputer(null); setRoutineCount(null);
    void api<ComputerStatus>(`/api/computer/${encodeURIComponent(sessionId)}/status`).then(value => { if (alive) setComputer(value); }).catch(() => undefined);
    void api<{ routines: unknown[] }>(`/api/routines?sessionId=${encodeURIComponent(sessionId)}`).then(value => { if (alive) setRoutineCount(value.routines.length); }).catch(() => { if (alive) setRoutineCount(undefined); });
    return () => { alive = false; };
  }, [sessionId]);
  const usages = Object.values(state.usage);
  const usage = usages.reduce((sum, turn) => ({ input: sum.input + turn.inputTokens, output: sum.output + turn.outputTokens, cost: sum.cost + (turn.costUsd ?? 0) }), { input: 0, output: 0, cost: 0 });
  const latestCost = usages.findLast(turn => turn.costUsd !== undefined)?.costUsd;
  const cost = state.session?.provider === 'claude' ? latestCost : latestCost === undefined ? undefined : usage.cost;
  return <>
    <div className="bot-management-overview">
      <div className="bot-management-intro">
        {bot && <BotAvatar profile={bot.profile} id={bot.id} title={bot.title} size={40} />}
        <strong>{name || t('봇 정보를 불러오는 중…', 'Loading bot details…')}</strong>
      </div>
      <section className="bot-management-shortcuts" aria-label={t('빠른 열기', 'Quick access')}>
        <button type="button" className="bot-management-shortcut" onClick={() => onTab('computer')}>
          <Icon name="display" size={18} /><strong>{t('작업 화면', 'Work screen')}</strong>{computer && <small className={`bot-management-state${computer.running ? ' running' : ''}`}>{computer.running ? t('실행 중', 'Running') : t('중지됨', 'Stopped')}</small>}
        </button>
        <button type="button" className="bot-management-shortcut" onClick={() => onTab('files')}>
          <Icon name="folder" size={18} /><strong>{t('파일', 'Files')}</strong>
        </button>
        <button type="button" className="bot-management-shortcut" onClick={() => onTab('approvals')}>
          <Icon name="shield" size={18} /><strong>{t('승인 요청', 'Approval requests')}</strong>
        </button>
      </section>
      <div className="bot-management-groups">
        <section className="bot-management-group">
          <div className="bot-management-group-heading"><Icon name="settings-gear" size={18} /><h2>{t('기본', 'Basics')}</h2></div>
          <button type="button" className="bot-management-link" onClick={() => onSettings()}><span><strong>{t('기본 정보', 'Basic information')}</strong><small>{t('이름 · 프로필 · 알림', 'Name, profile, notifications')}</small></span><Icon name="chevron-right" size={15} /></button>
        </section>
        <section className="bot-management-group">
          <div className="bot-management-group-heading"><Icon name="brain" size={18} /><h2>{t('지식', 'Knowledge')}</h2></div>
          <button type="button" className="bot-management-link" onClick={() => onTab('memory')}><span><strong>{t('기억', 'Memory')}</strong><small>{t('사실과 지침', 'Facts and instructions')}</small></span><Icon name="chevron-right" size={15} /></button>
          <button type="button" className="bot-management-link" onClick={() => onTab('references')}><span><strong>{t('참고 자료', 'References')}</strong><small>{t('문서와 연결 폴더', 'Documents and folders')}</small></span><Icon name="chevron-right" size={15} /></button>
        </section>
        <section className="bot-management-group">
          <div className="bot-management-group-heading"><Icon name="skills" size={18} /><h2>{t('기능', 'Features')}</h2></div>
          <button type="button" className="bot-management-link" onClick={() => onTab('routines')}><span><strong>{t('자동화', 'Automation')}</strong><small>{routineCount === null ? t('불러오는 중…', 'Loading…') : routineCount === undefined ? t('확인할 수 없음', 'Unavailable') : t(`루틴 ${routineCount}개`, `${routineCount} routine${routineCount === 1 ? '' : 's'}`)}</small></span><Icon name="chevron-right" size={15} /></button>
          <button type="button" className="bot-management-link" onClick={() => onTab('skills')}><span><strong>{t('스킬', 'Skills')}</strong><small>{t('재사용 가능한 지침', 'Reusable instructions')}</small></span><Icon name="chevron-right" size={15} /></button>
          <button type="button" className="bot-management-link" onClick={() => onSettings('features')}><span><strong>{t('도구 및 앱', 'Feature settings')}</strong><small>{t('도구와 연결 서비스', 'Tools and connected services')}</small></span><Icon name="chevron-right" size={15} /></button>
        </section>
        <section className="bot-management-group">
          <div className="bot-management-group-heading"><Icon name="wrench" size={18} /><h2>{t('관리', 'Management')}</h2></div>
          <button type="button" className="bot-management-link" onClick={() => onSettings('management')}><span><strong>{t('공유 및 관리', 'Management settings')}</strong><small>{t('초기화 · 공유 · 삭제', 'Reset · share · delete')}</small></span><Icon name="chevron-right" size={15} /></button>
          <button type="button" className="bot-management-link" onClick={() => onTab('group')}><span><strong>{t('그룹 대화', 'Group conversation')}</strong><small>{t('여러 봇과 함께 작업', 'Work with multiple bots')}</small></span><Icon name="chevron-right" size={15} /></button>
        </section>
      </div>
    </div>
    {usages.length > 0 && <section className="bot-pane-usage gk-card" aria-label={t('사용량', 'Usage')}>
      <h3>{t('사용량', 'Usage')}</h3>
      <dl><dt>{t('입력 토큰', 'Input tokens')}</dt><dd>{usage.input.toLocaleString()}</dd><dt>{t('출력 토큰', 'Output tokens')}</dt><dd>{usage.output.toLocaleString()}</dd>{cost !== undefined && <><dt>{t('보고된 비용 (USD)', 'Reported cost (USD)')}</dt><dd>${cost.toFixed(4)}</dd></>}</dl>
      <small>{t('모델이 보고한 사용량 · Claude 비용은 최근 누적값', 'Usage as reported by the model · Claude cost is the latest cumulative value')}</small>
    </section>}
  </>;
}
