import { useEffect, useRef, useState } from 'react';
import type { Health } from '../../shared/types';
import type { ProductBot } from '../../shared/product';
import type { PanelTarget } from './BotDetailPane';
import { CredentialsPanel } from './CredentialsPanel';
import { HistoryPanel } from './HistoryPanel';
import { HostPanel } from './HostPanel';
import { Icon, type IconName } from './Icon';
import { PreferencesPanel } from './PreferencesPanel';
import { isWindows } from './platform';
import { SetupPanel } from './SetupPanel';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';
import './grok-panels.css';

export type SettingsPage = 'general' | 'setup' | 'credentials' | 'notifications' | 'host' | 'history' | 'usage';
/** Settings pages in nav order; host commands run /bin/sh on macOS only. */
export const settingsPages: { id: SettingsPage; ko: string; en: string; icon: IconName }[] = ([
  { id: 'general', ko: '일반', en: 'General', icon: 'settings-gear' },
  { id: 'setup', ko: '준비 상태', en: 'Readiness', icon: 'check-circle' },
  { id: 'credentials', ko: '계정·비밀값', en: 'Accounts & secrets', icon: 'key' },
  { id: 'notifications', ko: '알림', en: 'Notifications', icon: 'bell' },
  { id: 'host', ko: '로컬 파일과 명령', en: 'Local files & commands', icon: 'terminal-rectangle' },
  { id: 'history', ko: '지난 대화 기록', en: 'Past agent sessions', icon: 'history' },
  { id: 'usage', ko: '사용량·업데이트', en: 'Usage & updates', icon: 'chart-bars' },
] as const).filter(page => page.id !== 'host' || !isWindows);
/** Pages whose settings belong to one bot; they show a bot picker above the content. */
const perBot: Partial<Record<SettingsPage, true>> = { host: true };

interface Props { open: boolean; onClose: () => void; initialPage?: SettingsPage; sessionId?: string | null; health: Health | null; onAccounts: () => void; onOpen: (target: PanelTarget) => void; t: Translate }

/** Global application settings in a left-nav sheet. Per-bot surfaces live in the bot detail pane. */
export default function SettingsDialog({ open, onClose, initialPage = 'general', sessionId, health, onAccounts, onOpen, t }: Props) {
  if (!open) return null;
  return <SettingsSheet key={initialPage} onClose={onClose} initialPage={initialPage} sessionId={sessionId ?? null} health={health} onAccounts={onAccounts} onOpen={onOpen} t={t} />;
}

function SettingsSheet({ onClose, initialPage, sessionId, health, onAccounts, onOpen, t }: { onClose: () => void; initialPage: SettingsPage; sessionId: string | null; health: Health | null; onAccounts: () => void; onOpen: (target: PanelTarget) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<SettingsPage>(settingsPages.some(item => item.id === initialPage) ? initialPage : 'general');
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [botId, setBotId] = useState(sessionId ?? '');
  const [botsError, setBotsError] = useState('');
  useEscapeLayer(true, onClose, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title rather than the close button.
    element?.querySelector<HTMLElement>('h1')?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    let alive = true;
    void api<{ bots: ProductBot[] }>('/api/product/bots').then(result => {
      if (!alive) return;
      setBots(result.bots);
      setBotId(current => current && result.bots.some(bot => bot.id === current) ? current : result.bots[0]?.id ?? '');
    }).catch(cause => { if (alive) setBotsError(errorMessage(cause)); });
    return () => { alive = false; };
  }, []);
  const current = settingsPages.find(item => item.id === page)!;
  return <dialog ref={dialog} className="gk gk-modal settings-dialog" aria-labelledby="settings-dialog-title" onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <nav className="settings-nav" aria-label={t('설정 페이지', 'Settings pages')}>
      <h1 tabIndex={-1}>{t('설정', 'Settings')}</h1>
      {settingsPages.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}><Icon name={item.icon} size={16} />{t(item.ko, item.en)}</button>)}
    </nav>
    <div className="settings-main">
      <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
      <header className="settings-main-head"><h2 id="settings-dialog-title">{t(current.ko, current.en)}</h2></header>
      <div className="settings-main-body">
        {perBot[page] && <div className="settings-bot-picker">
          <label>{t('적용할 봇', 'Bot')}<select value={botId} onChange={event => setBotId(event.target.value)} disabled={!bots.length}>{!bots.length && <option value="">{t('봇 없음', 'No bots')}</option>}{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}</option>)}</select></label>
          {botsError && <span role="alert">{botsError}</span>}
        </div>}
        {(page === 'general' || page === 'notifications' || page === 'usage') && <PreferencesPanel key={page} section={page} />}
        {page === 'credentials' && <CredentialsPanel health={health} sessionId={sessionId ?? undefined} onAccounts={onAccounts} onOpen={onOpen} t={t} />}
        {page === 'setup' && <SetupPanel t={t} onAccounts={onAccounts} />}
        {page === 'history' && <HistoryPanel t={t} />}
        {page === 'host' && (botId ? <HostPanel key={botId} sessionId={botId} /> : <p className="gk-empty">{t('봇을 만들면 사용할 수 있음', 'Create a bot to use this page')}</p>)}
      </div>
    </div>
  </dialog>;
}
