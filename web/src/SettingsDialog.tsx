import { useEffect, useRef, useState } from 'react';
import type { Health } from '../../shared/types';
import type { ProductBot } from '../../shared/product';
import { ApprovalPanel } from './ApprovalPanel';
import { HistoryPanel } from './HistoryPanel';
import { HostPanel } from './HostPanel';
import { Icon, type IconName } from './Icon';
import { NativeAppsPanel } from './NativeAppsPanel';
import { PreferencesPanel } from './PreferencesPanel';
import { isWindows } from './platform';
import { SecretsPanel } from './SecretsPanel';
import { SetupPanel } from './SetupPanel';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './grok-panels.css';

export type SettingsPage = 'general' | 'setup' | 'notifications' | 'approvals' | 'vault' | 'apps' | 'voice' | 'host' | 'history' | 'usage' | 'accounts';
export const settingsPages: { id: SettingsPage; ko: string; en: string; icon: IconName }[] = [
  { id: 'general', ko: '일반', en: 'General', icon: 'settings-gear' },
  { id: 'setup', ko: '준비 상태', en: 'Readiness', icon: 'check-circle' },
  { id: 'notifications', ko: '알림 및 소리', en: 'Notifications & sounds', icon: 'bell' },
  { id: 'approvals', ko: '승인 및 권한', en: 'Approvals & permissions', icon: 'shield' },
  { id: 'vault', ko: '비밀 저장소', en: 'Vault', icon: 'vault' },
  { id: 'apps', ko: '이 Mac의 앱', en: 'This Mac — Apps', icon: 'display' },
  { id: 'voice', ko: '음성', en: 'Voice', icon: 'mic' },
  { id: 'host', ko: '로컬 파일과 명령', en: 'Local files & commands', icon: 'terminal-rectangle' },
  { id: 'history', ko: '지난 대화 기록', en: 'Past agent sessions', icon: 'history' },
  { id: 'usage', ko: '사용량 및 업데이트', en: 'Usage & updates', icon: 'chart-bars' },
  { id: 'accounts', ko: '계정', en: 'Accounts', icon: 'account' },
];
/** Pages whose settings belong to one bot; they show a bot picker above the content. */
const perBot: Partial<Record<SettingsPage, true>> = { approvals: true, apps: true, host: true };

interface Props { open: boolean; onClose: () => void; initialPage?: SettingsPage; sessionId?: string | null; health: Health | null; onAccounts: () => void; t: Translate }

/** Global application settings: Grok's left-nav settings sheet. Per-bot surfaces live in the bot detail pane. */
export default function SettingsDialog({ open, onClose, initialPage = 'general', sessionId, health, onAccounts, t }: Props) {
  if (!open) return null;
  return <SettingsSheet key={initialPage} onClose={onClose} initialPage={initialPage} sessionId={sessionId ?? null} health={health} onAccounts={onAccounts} t={t} />;
}
export { SettingsDialog };

function SettingsSheet({ onClose, initialPage, sessionId, health, onAccounts, t }: { onClose: () => void; initialPage: SettingsPage; sessionId: string | null; health: Health | null; onAccounts: () => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<SettingsPage>(initialPage);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [botId, setBotId] = useState(sessionId ?? '');
  const [botsError, setBotsError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title, as Grok does, rather than ringing the close button.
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
  return <dialog ref={dialog} className="gk gk-modal settings-dialog" aria-labelledby="settings-dialog-title" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <nav className="settings-nav" aria-label={t('설정 페이지', 'Settings pages')}>
      <h1 tabIndex={-1}>{t('설정', 'Settings')}</h1>
      {settingsPages.filter(item => item.id !== 'apps' || !isWindows).map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}><Icon name={item.icon} size={16} />{t(item.ko, item.en)}</button>)}
    </nav>
    <div className="settings-main">
      <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
      <header className="settings-main-head"><h2 id="settings-dialog-title">{t(current.ko, current.en)}</h2></header>
      <div className="settings-main-body">
        {perBot[page] && <div className="settings-bot-picker">
          <label>{t('적용할 봇', 'Bot')}<select value={botId} onChange={event => setBotId(event.target.value)} disabled={!bots.length}>{!bots.length && <option value="">{t('봇 없음', 'No bots')}</option>}{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}</option>)}</select></label>
          {botsError && <span role="alert">{botsError}</span>}
        </div>}
        {(page === 'general' || page === 'notifications' || page === 'voice' || page === 'usage') && <PreferencesPanel key={page} section={page} sessionId={sessionId ?? undefined} />}
        {page === 'approvals' && (botId ? <ApprovalPanel key={botId} sessionId={botId} /> : <p className="gk-empty">{t('봇을 만들면 승인 정책을 설정할 수 있습니다.', 'Create a bot to configure approval policies.')}</p>)}
        {page === 'vault' && <SecretsPanel sessionId={sessionId ?? undefined} />}
        {page === 'setup' && <SetupPanel t={t} onAccounts={onAccounts} />}
        {page === 'history' && <HistoryPanel t={t} />}
        {page === 'apps' && <NativeAppsPanel key={botId} sessionId={botId || null} t={t} />}
        {page === 'host' && (botId ? <HostPanel key={botId} sessionId={botId} /> : <p className="gk-empty">{t('봇을 만들면 호스트 접근을 요청할 수 있습니다.', 'Create a bot to request host access.')}</p>)}
        {page === 'accounts' && <section className="settings-accounts" aria-label={t('계정', 'Accounts')}>
          <div className="gk-card">
            {!health ? <p role="status">{t('실행 환경 확인 중…', 'Checking environment…')}</p> : <>
              {health.providers.map(provider => <div key={provider.id} className="settings-account-row">
                <span className="gk-tile small">{provider.id === 'claude' ? 'C' : 'X'}</span>
                <div><strong>{provider.id === 'claude' ? 'Claude' : 'Codex'}</strong><small>{provider.detail}</small></div>
                <span className={`gk-badge${provider.configured ? ' ok' : ' warn'}`}>{provider.configured ? t('인증됨', 'Authenticated') : t('인증 필요', 'Sign-in required')}</span>
              </div>)}
              <div className="settings-account-row">
                <span className="gk-tile small"><Icon name="vm" size={16} /></span>
                <div><strong>Docker</strong><small>{health.docker.detail}</small></div>
                <span className={`gk-badge${health.docker.available && health.docker.imageReady ? ' ok' : ' warn'}`}>{health.docker.available && health.docker.imageReady ? t('준비됨', 'Ready') : t('설정 필요', 'Setup needed')}</span>
              </div>
            </>}
          </div>
          <div className="gk-row settings-accounts-actions"><button type="button" className="gk-primary" onClick={onAccounts}>{t('환경 및 계정 설정', 'Environment & accounts')}</button></div>
        </section>}
      </div>
    </div>
  </dialog>;
}
