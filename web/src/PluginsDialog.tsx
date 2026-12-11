import { useEffect, useRef, useState } from 'react';
import type { ConnectorInfo } from '../../shared/connectors';
import { openActivity } from './activity';
import { ConnectorsPanel, type ConnectorView } from './ConnectorsPanel';
import { CabinetPanel } from './CabinetPanel';
import { DoorayPanel } from './DoorayPanel';
import { GooglePanel } from './GooglePanel';
import { Icon, type IconName } from './Icon';
import { TemplateGallery } from './TemplateGallery';
import type { Translate } from './shell-locale';
import { api } from './use-session';
import { useEscapeLayer } from './escapeStack';
import './grok-panels.css';

export type PluginsPage = ConnectorView | 'google' | 'dooray' | 'templates' | 'cabinet';
export const pluginsPages: { id: PluginsPage; ko: string; en: string; icon: IconName }[] = [
  { id: 'dooray', ko: '두레이', en: 'Dooray', icon: 'inbox' },
  { id: 'cabinet', ko: '서류함', en: 'Cabinet', icon: 'folder' },
  { id: 'google', ko: 'Google', en: 'Google', icon: 'globe' },
  { id: 'catalog', ko: '앱', en: 'Apps', icon: 'extensions' },
  { id: 'installed', ko: '설치됨', en: 'Installed', icon: 'plug' },
  { id: 'templates', ko: '템플릿', en: 'Templates', icon: 'robot' },
  { id: 'advanced', ko: '고급', en: 'Advanced', icon: 'wrench' },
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

/** The Plugins modal: one large sheet holding Dooray, the cabinet, Google, apps, connections, templates and advanced setup. */
export default function PluginsDialog({ open, onClose, initialPage = 'dooray', sessionId, onBotCreated, t }: Props) {
  if (!open) return null;
  return <PluginsSheet key={initialPage} onClose={onClose} initialPage={initialPage} sessionId={sessionId ?? null} onBotCreated={onBotCreated} t={t} />;
}

function PluginsSheet({ onClose, initialPage, sessionId, onBotCreated, t }: { onClose: () => void; initialPage: PluginsPage; sessionId: string | null; onBotCreated: (botId: string) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<PluginsPage>(initialPage);
  useEscapeLayer(true, onClose, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title, as Grok does, rather than ringing the close button.
    element?.querySelector<HTMLElement>('h1')?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const connectorView = page === 'catalog' || page === 'installed' || page === 'advanced' ? page : null;
  return <dialog ref={dialog} className="gk gk-modal plugins-dialog" aria-labelledby="plugins-dialog-title" onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
    <div className="plugins-dialog-scroll">
      <h1 id="plugins-dialog-title" tabIndex={-1}>{t('플러그인', 'Plugins')}</h1>
      <nav className="plugins-sections" aria-label={t('플러그인 영역', 'Plugin sections')}>
        {pluginsPages.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}>{t(item.ko, item.en)}</button>)}
      </nav>
      {connectorView && <ConnectorsPanel sessionId={sessionId ?? undefined} view={connectorView} onView={setPage} />}
      {page === 'google' && <GooglePanel sessionId={sessionId} />}
      {page === 'dooray' && <DoorayPanel sessionId={sessionId} />}
      {page === 'templates' && <TemplateGallery onCreated={botId => { onClose(); onBotCreated(botId); }} />}
      {page === 'cabinet' && <CabinetPanel />}
    </div>
  </dialog>;
}
