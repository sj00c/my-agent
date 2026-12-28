import { Fragment, useEffect, useRef, useState } from 'react';
import type { Health } from '../../shared/types';
import type { ProductBot } from '../../shared/product';
import { CredentialsPanel } from './CredentialsPanel';
import { HistoryPanel } from './HistoryPanel';
import { HostPanel } from './HostPanel';
import { Icon, type IconName } from './Icon';
import { PreferencesPanel } from './PreferencesPanel';
import { settingsPages, type PanelTarget, type SettingsPage } from './panel-targets';
import { SetupPanel, type SetupHook } from './SetupPanel';
import type { Translate } from './shell-locale';
import { useEscapeLayer } from './escapeStack';
import './grok-panels.css';
import './settings-layout.css';

/** Pages whose settings belong to one bot; they show a bot picker above the content. */
const perBot: Partial<Record<SettingsPage, true>> = { host: true };
type SettingsGroup = { id: 'general' | 'account' | 'system'; ko: string; en: string; icon: IconName; pages: readonly SettingsPage[] };
const settingsGroups: readonly SettingsGroup[] = [
  { id: 'general', ko: '일반', en: 'General', icon: 'settings-gear', pages: ['general', 'notifications', 'history'] },
  { id: 'account', ko: '계정', en: 'Account', icon: 'key', pages: ['credentials'] },
  { id: 'system', ko: '시스템', en: 'System', icon: 'check-circle', pages: ['setup', 'host'] },
];
const pageHints: Record<SettingsPage, [string, string]> = {
  general: ['화면, 언어, 단축키와 앱 시작 방식을 바꿉니다.', 'Choose appearance, language, shortcuts and startup behavior.'],
  notifications: ['작업 완료와 승인 요청 등 알림을 받을 상황을 선택합니다.', 'Choose when to receive alerts, including task completion and approvals.'],
  credentials: ['로그인한 계정과 봇이 사용할 비밀값을 관리합니다.', 'Manage signed-in accounts and secrets available to bots.'],
  setup: ['실행에 필요한 항목을 확인하고 준비가 안 된 항목을 해결합니다.', 'Check what is required to run tasks and resolve missing prerequisites.'],
  host: ['선택한 봇과 파일을 주고받거나 이 컴퓨터에서 명령 실행을 요청합니다.', 'Transfer files for the selected bot or request a command on this computer.'],
  history: ['이 컴퓨터에 저장된 이전 에이전트 대화를 확인합니다.', 'Review past agent conversations stored on this computer.'],
};

interface Props { onClose: () => void; initialPage?: SettingsPage; sessionId?: string | null; bots: ProductBot[]; health: Health | null; setup: SetupHook; onAccounts: () => void; onOpen: (target: PanelTarget) => void; t: Translate }

/** Global application settings in a left-nav sheet. Per-bot surfaces live in the bot detail pane. */
export default function SettingsDialog({ onClose, initialPage = 'general', sessionId, bots, health, setup, onAccounts, onOpen, t }: Props) {
  return <SettingsSheet key={initialPage} onClose={onClose} initialPage={initialPage} sessionId={sessionId ?? null} bots={bots} health={health} setup={setup} onAccounts={onAccounts} onOpen={onOpen} t={t} />;
}

function SettingsSheet({ onClose, initialPage, sessionId, bots, health, setup, onAccounts, onOpen, t }: { onClose: () => void; initialPage: SettingsPage; sessionId: string | null; bots: ProductBot[]; health: Health | null; setup: SetupHook; onAccounts: () => void; onOpen: (target: PanelTarget) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<SettingsPage>(settingsPages.some(item => item.id === initialPage) ? initialPage : 'general');
  const [pickedBot, setPickedBot] = useState(sessionId ?? '');
  const botId = bots.some(bot => bot.id === pickedBot) ? pickedBot : bots[0]?.id ?? '';
  useEscapeLayer(true, onClose, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title rather than the close button.
    element?.querySelector<HTMLElement>('h1')?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const current = settingsPages.find(item => item.id === page)!;
  return <dialog ref={dialog} className="gk gk-modal settings-dialog" aria-labelledby="settings-dialog-title" onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <nav className="settings-nav" aria-label={t('설정 페이지', 'Settings pages')}>
      <h1 tabIndex={-1}>{t('설정', 'Settings')}</h1>
      <div className="settings-nav-groups">
        {settingsGroups.map(group => {
          const groupPages = settingsPages.filter(item => group.pages.includes(item.id));
          const isActive = group.pages.includes(page);
          const hasSubpages = groupPages.length > 1;
          return <Fragment key={group.id}><button
            type="button"
            className="settings-nav-group"
            aria-current={isActive ? 'page' : undefined}
            onClick={() => setPage(groupPages[0].id)}
          >
            <Icon name={group.icon} size={18} />
            <span className="settings-nav-group-label">{t(group.ko, group.en)}</span>
          </button>
          {hasSubpages && isActive && <div className="settings-nav-pages" role="group" aria-label={t(group.ko, group.en)}>
            {groupPages.map(item => <button key={item.id} type="button" className="settings-nav-page" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}>{t(item.ko, item.en)}</button>)}
          </div>}
          </Fragment>;
        })}
      </div>
    </nav>
    <div className="settings-main">
      <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
      <header className="settings-main-head"><h2 id="settings-dialog-title">{t(current.ko, current.en)}</h2></header>
      <div key={page} className="settings-main-body">
        <p className="settings-hint">{t(...pageHints[page])}</p>
        {perBot[page] && <div className="settings-bot-picker">
          <label>{t('적용할 봇', 'Bot')}<select value={botId} onChange={event => setPickedBot(event.target.value)} disabled={!bots.length}>{!bots.length && <option value="">{t('봇 없음', 'No bots')}</option>}{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}</option>)}</select></label>
        </div>}
        {(page === 'general' || page === 'notifications') && <PreferencesPanel key={page} section={page} />}
        {page === 'credentials' && <CredentialsPanel health={health} sessionId={sessionId ?? undefined} onAccounts={onAccounts} onOpen={onOpen} t={t} />}
        {page === 'setup' && <SetupPanel setup={setup} t={t} onAccounts={onAccounts} />}
        {page === 'history' && <HistoryPanel t={t} />}
        {page === 'host' && (botId ? <HostPanel key={botId} sessionId={botId} /> : <p className="gk-empty">{t('봇을 만들면 사용할 수 있음', 'Create a bot to use this page')}</p>)}
      </div>
    </div>
  </dialog>;
}
