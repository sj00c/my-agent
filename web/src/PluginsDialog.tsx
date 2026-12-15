import { useEffect, useRef, useState } from 'react';
import { ConnectorsPanel } from './ConnectorsPanel';
import { CabinetPanel } from './CabinetPanel';
import { DoorayPanel } from './DoorayPanel';
import { GooglePanel } from './GooglePanel';
import { Icon } from './Icon';
import { ImapPanel } from './ImapPanel';
import { TemplateGallery } from './TemplateGallery';
import type { Translate } from './shell-locale';
import { pluginsPages, type PluginsPage } from './panel-targets';
import { useEscapeLayer } from './escapeStack';
import './grok-panels.css';

interface Props { onClose: () => void; initialPage?: PluginsPage; sessionId?: string | null; onBotCreated: (botId: string) => void; t: Translate }

/** The Plugins modal: one large sheet holding Dooray, the cabinet, Google, apps, connections, templates and advanced setup. */
export default function PluginsDialog({ onClose, initialPage = 'dooray', sessionId, onBotCreated, t }: Props) {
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
      {page === 'imap' && <ImapPanel sessionId={sessionId} t={t} />}
      {page === 'dooray' && <DoorayPanel sessionId={sessionId} />}
      {page === 'templates' && <TemplateGallery onCreated={botId => { onClose(); onBotCreated(botId); }} />}
      {page === 'cabinet' && <CabinetPanel />}
    </div>
  </dialog>;
}
