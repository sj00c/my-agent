import { useEffect, useRef, useState } from 'react';
import type { Health } from '../../shared/types';
import type { ProductBot } from '../../shared/product';
import { CredentialsPanel } from './CredentialsPanel';
import { HistoryPanel } from './HistoryPanel';
import { HostPanel } from './HostPanel';
import { Icon } from './Icon';
import { PreferencesPanel } from './PreferencesPanel';
import { settingsPages, type PanelTarget, type SettingsPage } from './panel-targets';
import { SetupPanel, type SetupHook } from './SetupPanel';
import type { Translate } from './shell-locale';
import { useEscapeLayer } from './escapeStack';
import './grok-panels.css';

/** Pages whose settings belong to one bot; they show a bot picker above the content. */
const perBot: Partial<Record<SettingsPage, true>> = { host: true };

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
      {settingsPages.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}><Icon name={item.icon} size={16} />{t(item.ko, item.en)}</button>)}
    </nav>
    <div className="settings-main">
      <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
      <header className="settings-main-head"><h2 id="settings-dialog-title">{t(current.ko, current.en)}</h2></header>
      <div className="settings-main-body">
        {perBot[page] && <div className="settings-bot-picker">
          <label>{t('적용할 봇', 'Bot')}<select value={botId} onChange={event => setPickedBot(event.target.value)} disabled={!bots.length}>{!bots.length && <option value="">{t('봇 없음', 'No bots')}</option>}{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}</option>)}</select></label>
        </div>}
        {(page === 'general' || page === 'notifications' || page === 'usage') && <PreferencesPanel key={page} section={page} />}
        {page === 'credentials' && <CredentialsPanel health={health} sessionId={sessionId ?? undefined} onAccounts={onAccounts} onOpen={onOpen} t={t} />}
        {page === 'setup' && <SetupPanel setup={setup} t={t} onAccounts={onAccounts} />}
        {page === 'history' && <HistoryPanel t={t} />}
        {page === 'host' && (botId ? <HostPanel key={botId} sessionId={botId} /> : <p className="gk-empty">{t('봇을 만들면 사용할 수 있음', 'Create a bot to use this page')}</p>)}
      </div>
    </div>
  </dialog>;
}
