import { useEffect, useRef, useState } from 'react';
import { api } from './use-session';
import type { DoorayStatus } from '../../shared/dooray';
import type { GoogleStatus } from '../../shared/google';
import type { ImapStatus } from '../../shared/imap';
import { ConnectorsPanel } from './ConnectorsPanel';
import { CabinetPanel } from './CabinetPanel';
import { DoorayPanel } from './DoorayPanel';
import { GooglePanel } from './GooglePanel';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { ImapPanel } from './ImapPanel';
import { TemplateGallery } from './TemplateGallery';
import type { Translate } from './shell-locale';
import type { PluginsPage } from './panel-targets';
import { useEscapeLayer } from './escapeStack';
import { watchFeatures } from './activity';
import './grok-panels.css';
import './connections-layout.css';

interface Props { onClose: () => void; initialPage?: PluginsPage; sessionId?: string | null; onBotCreated: (botId: string) => void; t: Translate }

type Page = PluginsPage | 'connections';
type Overview = { dooray: DoorayStatus | null; google: GoogleStatus | null; imap: ImapStatus | null };

/** The connection sheet keeps the existing deep links while opening on a service-status overview. */
export default function PluginsDialog({ onClose, initialPage, sessionId, onBotCreated, t }: Props) {
  const firstPage: Page = initialPage ?? 'connections';
  return <PluginsSheet key={firstPage} onClose={onClose} initialPage={firstPage} sessionId={sessionId ?? null} onBotCreated={onBotCreated} t={t} />;
}

function ConnectionStatusRow({ icon, name, detail, status, tone, onClick }: { icon: IconName; name: string; detail: string; status: string; tone: string; onClick(): void }) {
  return <button type="button" className="connection-status-row" onClick={onClick}>
    <span className="connection-status-icon" aria-hidden><Icon name={icon} size={18} /></span>
    <span className="connection-status-copy"><strong>{name}</strong><small>{detail}</small></span>
    <span className={`connection-status-badge ${tone}`}>{status}</span>
    <Icon name="chevron-right" size={16} />
  </button>;
}

function ConnectionsOverview({ onOpen, t }: { onOpen(page: Page): void; t: Translate }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  useEffect(() => {
    let controller: AbortController | undefined;
    const load = async () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const [dooray, google, imap] = await Promise.all([
        api<DoorayStatus>('/api/dooray/status', { signal }).catch(() => null),
        api<GoogleStatus>('/api/google/status', { signal }).catch(() => null),
        api<ImapStatus>('/api/imap/accounts', { signal }).catch(() => null),
      ]);
      if (!signal.aborted) setOverview({ dooray, google, imap });
    };
    void load();
    const stop = watchFeatures(topic => {
      if (topic === 'dooray' || topic === 'google' || topic === 'imap') void load();
    }, load);
    return () => { controller?.abort(); stop(); };
  }, []);

  const status = (service: unknown, accounts: { status: string }[]) => {
    if (!overview) return { status: t('확인 중', 'Checking'), tone: '' };
    if (!service) return { status: t('확인 실패', 'Unavailable'), tone: 'danger' };
    if (!accounts.length) return { status: t('연결 안 됨', 'Not connected'), tone: '' };
    if (accounts.some(account => account.status !== 'connected')) return { status: t('확인 필요', 'Needs attention'), tone: 'warn' };
    return { status: t('연결됨', 'Connected'), tone: 'ok' };
  };
  const dooray = overview?.dooray?.account;
  const google = overview?.google?.accounts ?? [];
  const imap = overview?.imap?.accounts ?? [];
  return <section className="connection-status-section" aria-labelledby="connection-services-title">
    <h2 id="connection-services-title">{t('서비스 연결', 'Services')}</h2>
    <div className="connection-status-list">
      <ConnectionStatusRow icon="app-window" name={t('두레이', 'Dooray')} detail={dooray ? [dooray.name, dooray.email].filter(Boolean).join(' · ') : t('업무와 메일', 'Tasks and mail')} {...status(overview?.dooray, dooray ? [dooray] : [])} onClick={() => onOpen('dooray')} />
      <ConnectionStatusRow icon="mail" name="Google" detail={google.map(account => account.email).join(', ') || 'Gmail'} {...status(overview?.google, google)} onClick={() => onOpen('google')} />
      <ConnectionStatusRow icon="inbox" name={t('IMAP 메일', 'IMAP mail')} detail={imap.map(account => account.label).join(', ') || t('기타 메일 계정', 'Other mail accounts')} {...status(overview?.imap, imap)} onClick={() => onOpen('imap')} />
    </div>
  </section>;
}

function PluginsSheet({ onClose, initialPage, sessionId, onBotCreated, t }: { onClose: () => void; initialPage: Page; sessionId: string | null; onBotCreated: (botId: string) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<Page>(initialPage);
  useEscapeLayer(true, onClose, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Start focus on the title, as Grok does, rather than ringing the close button.
    element?.querySelector<HTMLElement>('h1')?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const connectorView = page === 'connections' ? 'installed' : page === 'catalog' || page === 'installed' || page === 'advanced' ? page : null;
  const standalone = page === 'cabinet' || page === 'templates';
  const activeSection = page === 'catalog' ? 'catalog' : page === 'advanced' ? 'advanced' : 'connections';
  return <dialog ref={dialog} className="gk gk-modal plugins-dialog" aria-labelledby="plugins-dialog-title" onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
    <div key={page} className={`plugins-dialog-scroll${standalone ? ' is-standalone' : ''}`}>
      <h1 id="plugins-dialog-title" tabIndex={-1}>{standalone ? (page === 'cabinet' ? t('서류함', 'Cabinet') : t('템플릿', 'Templates')) : t('연결', 'Connections')}</h1>
      {!standalone && <nav className="plugins-sections connections-sections" aria-label={t('연결 영역', 'Connection sections')}>
        <button type="button" aria-current={activeSection === 'connections' ? 'page' : undefined} onClick={() => setPage('connections')}>{t('내 연결', 'My connections')}</button>
        <button type="button" aria-current={activeSection === 'catalog' ? 'page' : undefined} onClick={() => setPage('catalog')}>{t('앱 탐색', 'Browse apps')}</button>
        <button type="button" aria-current={activeSection === 'advanced' ? 'page' : undefined} onClick={() => setPage('advanced')}>{t('직접 연결', 'Direct connection')}</button>
      </nav>}
      {page === 'connections' && <ConnectionsOverview t={t} onOpen={setPage} />}
      {activeSection === 'connections' && !standalone && page !== 'connections' && <button className="connector-back" onClick={() => setPage('connections')}><Icon name="chevron-left" size={14} />{t('내 연결', 'My connections')}</button>}
      {connectorView && <ConnectorsPanel sessionId={sessionId ?? undefined} view={connectorView} onView={setPage} />}
      {page === 'google' && <GooglePanel sessionId={sessionId} />}
      {page === 'imap' && <ImapPanel sessionId={sessionId} t={t} />}
      {page === 'dooray' && <DoorayPanel sessionId={sessionId} />}
      {page === 'templates' && <TemplateGallery onCreated={botId => { onClose(); onBotCreated(botId); }} />}
      {page === 'cabinet' && <CabinetPanel />}
    </div>
  </dialog>;
}
