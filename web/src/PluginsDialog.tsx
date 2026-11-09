import { useEffect, useRef, useState } from 'react';
import type { ConnectorInfo } from '../../shared/connectors';
import { openActivity } from './activity';
import { ConnectorsPanel, type ConnectorView } from './ConnectorsPanel';
import { CabinetPanel } from './CabinetPanel';
import { DaangnPanel } from './DaangnPanel';
import { DoorayPanel } from './DoorayPanel';
import { GooglePanel } from './GooglePanel';
import { Icon, type IconName } from './Icon';
import { MailPanel } from './MailPanel';
import { NaverBookingPanel } from './NaverBookingPanel';
import { SlackPanel } from './SlackPanel';
import { TemplateGallery } from './TemplateGallery';
import type { Translate } from './shell-locale';
import { api } from './use-session';
import './grok-panels.css';

export type PluginsPage = ConnectorView | 'google' | 'dooray' | 'templates' | 'slack' | 'mail' | 'naver-booking' | 'daangn' | 'cabinet';
export const pluginsPages: { id: PluginsPage; ko: string; en: string; icon: IconName }[] = [
  { id: 'catalog', ko: '앱', en: 'Apps', icon: 'extensions' },
  { id: 'installed', ko: '설치됨', en: 'Installed', icon: 'plug' },
  { id: 'google', ko: 'Google', en: 'Google', icon: 'globe' },
  { id: 'dooray', ko: '두레이', en: 'Dooray', icon: 'inbox' },
  { id: 'plugins', ko: '플러그인 패키지', en: 'Plugin packages', icon: 'organization' },
  { id: 'templates', ko: '템플릿', en: 'Templates', icon: 'robot' },
  { id: 'slack', ko: 'Slack 봇', en: 'Slack bot', icon: 'comment' },
  { id: 'mail', ko: '메일함', en: 'Inboxes', icon: 'mail' },
  { id: 'naver-booking', ko: '네이버 예약', en: 'Naver Booking', icon: 'calendar-clock' },
  { id: 'daangn', ko: '당근', en: 'Daangn', icon: 'storefront' },
  { id: 'cabinet', ko: '서류함', en: 'Cabinet', icon: 'folder' },
  { id: 'custom', ko: '직접 추가', en: 'Add manually', icon: 'plus' },
  { id: 'transfer', ko: '가져오기·내보내기', en: 'Import & export', icon: 'sync' },
];

/** Installed connections, kept current from the shared activity stream; shown as the sidebar Plugins count. */
export function usePluginCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => { void api<{ connectors: ConnectorInfo[] }>('/api/connectors').then(result => { if (alive) setCount(result.connectors.length); }).catch(() => undefined); };
    load();
    const events = openActivity();
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'connectors') load(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive = false; events.close(); };
  }, []);
  return count;
}

interface Props { open: boolean; onClose: () => void; initialPage?: PluginsPage; sessionId?: string | null; onBotCreated: (botId: string) => void; t: Translate }

/** Grok's Plugins modal: one large white sheet holding the app catalog, connections, packages, templates, Slack and mail. */
export default function PluginsDialog({ open, onClose, initialPage = 'catalog', sessionId, onBotCreated, t }: Props) {
  if (!open) return null;
  return <PluginsSheet key={initialPage} onClose={onClose} initialPage={initialPage} sessionId={sessionId ?? null} onBotCreated={onBotCreated} t={t} />;
}
export { PluginsDialog };

function PluginsSheet({ onClose, initialPage, sessionId, onBotCreated, t }: { onClose: () => void; initialPage: PluginsPage; sessionId: string | null; onBotCreated: (botId: string) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<PluginsPage>(initialPage);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title, as Grok does, rather than ringing the close button.
    element?.querySelector<HTMLElement>('h1')?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const connectorView = page === 'google' || page === 'dooray' || page === 'templates' || page === 'slack' || page === 'mail' || page === 'naver-booking' || page === 'daangn' || page === 'cabinet' ? null : page;
  return <dialog ref={dialog} className="gk gk-modal plugins-dialog" aria-labelledby="plugins-dialog-title" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
    <div className="plugins-dialog-scroll">
      <h1 id="plugins-dialog-title" tabIndex={-1}>{t('플러그인', 'Plugins')}</h1>
      <nav className="plugins-sections" aria-label={t('플러그인 영역', 'Plugin sections')}>
        {pluginsPages.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}>{t(item.ko, item.en)}</button>)}
      </nav>
      {connectorView && <ConnectorsPanel sessionId={sessionId ?? undefined} view={connectorView} onView={setPage} onGoogle={() => setPage('google')} />}
      {page === 'google' && <GooglePanel sessionId={sessionId} />}
      {page === 'dooray' && <DoorayPanel sessionId={sessionId} />}
      {page === 'templates' && <TemplateGallery onCreated={botId => { onClose(); onBotCreated(botId); }} />}
      {page === 'slack' && <SlackPanel sessionId={sessionId} />}
      {page === 'mail' && <MailPanel sessionId={sessionId ?? undefined} />}
      {page === 'naver-booking' && <NaverBookingPanel sessionId={sessionId} t={t} />}
      {page === 'cabinet' && <CabinetPanel />}
      {page === 'daangn' && <DaangnPanel sessionId={sessionId} t={t} />}
    </div>
  </dialog>;
}
