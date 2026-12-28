import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api } from './use-session';
import { connectorPage, type ConnectorInfo } from '../../shared/connectors';
import type { DoorayStatus } from '../../shared/dooray';
import type { GoogleStatus } from '../../shared/google';
import type { ImapStatus } from '../../shared/imap';
import { ConnectorsPanel, connectionSummary } from './ConnectorsPanel';
import { CabinetPanel } from './CabinetPanel';
import { DoorayPanel } from './DoorayPanel';
import { GooglePanel } from './GooglePanel';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { ImapPanel } from './ImapPanel';
import { TemplateGallery } from './TemplateGallery';
import type { Translate } from './shell-locale';
import { extensionPages, pluginsPages, type PluginsPage } from './panel-targets';
import { useEscapeLayer } from './escapeStack';
import { watchFeatures } from './activity';
import './grok-panels.css';
import './connections-layout.css';

const SkillsPanel = lazy(() => import('./SkillsPanel').then(module => ({ default: module.SkillsPanel })));

interface Props { botName: string; onClose: () => void; initialPage?: PluginsPage; sessionId?: string | null; onBotCreated: (botId: string) => void; t: Translate }

type Page = PluginsPage | 'connections';
type Overview = { dooray: DoorayStatus | null; google: GoogleStatus | null; imap: ImapStatus | null; apps: ConnectorInfo[] | null };

/** The connection sheet keeps the existing deep links while opening on a service-status overview. */
export default function PluginsDialog({ botName, onClose, initialPage, sessionId, onBotCreated, t }: Props) {
  const firstPage: Page = initialPage ?? 'connections';
  return <PluginsSheet botName={botName} key={firstPage} onClose={onClose} initialPage={firstPage} sessionId={sessionId ?? null} onBotCreated={onBotCreated} t={t} />;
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
      const [dooray, google, imap, apps] = await Promise.all([
        api<DoorayStatus>('/api/dooray/status', { signal }).catch(() => null),
        api<GoogleStatus>('/api/google/status', { signal }).catch(() => null),
        api<ImapStatus>('/api/imap/accounts', { signal }).catch(() => null),
        api<{ connectors: ConnectorInfo[] }>('/api/connectors', { signal }).catch(() => null),
      ]);
      if (!signal.aborted) setOverview({ dooray, google, imap, apps: apps?.connectors ?? null });
    };
    void load();
    const stop = watchFeatures(topic => {
      if (topic === 'dooray' || topic === 'google' || topic === 'imap' || topic === 'connectors') void load();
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
  return <>
  <section className="connection-status-section" aria-labelledby="connection-services-title">
    <h2 id="connection-services-title">{t('업무 서비스', 'Work services')}</h2>
    <div className="connection-status-list">
      <ConnectionStatusRow icon="app-window" name={t('두레이', 'Dooray')} detail={dooray ? [dooray.name, dooray.email].filter(Boolean).join(' · ') : t('업무와 메일', 'Tasks and mail')} {...status(overview?.dooray, dooray ? [dooray] : [])} onClick={() => onOpen('dooray')} />
      {pluginsPages.map(item => {
        if (item.id !== 'github' && item.id !== 'notion') return null;
        const apps = overview?.apps?.filter(app => connectorPage(app) === item.id).map(app => connectionSummary(app, false)) ?? [];
        const disabled = apps.length > 0 && apps.every(app => app.status === 'off');
        const detail = item.id === 'github' ? t('저장소와 이슈', 'Repositories and issues') : t('페이지와 데이터베이스', 'Pages and databases');
        return <ConnectionStatusRow key={item.id} icon={item.icon} name={item.ko} detail={detail}
          {...(disabled ? { status: t('사용 안 함', 'Disabled'), tone: '' } : status(overview?.apps, apps.filter(app => app.status !== 'off')))} onClick={() => onOpen(item.id)} />;
      })}
    </div>
  </section>
  <section className="connection-status-section" aria-labelledby="connection-mail-title">
    <h2 id="connection-mail-title">{t('이메일', 'Email')}</h2>
    <div className="connection-status-list">
      <ConnectionStatusRow icon="mail" name="Gmail" detail={google.map(account => account.email).join(', ') || t('Google 계정으로 연결', 'Sign in with Google')} {...status(overview?.google, google)} onClick={() => onOpen('google')} />
      <ConnectionStatusRow icon="inbox" name={t('기타 메일', 'Other mail')} detail={imap.map(account => account.label).join(', ') || t('회사 또는 개인 메일함', 'Work or personal mailbox')} {...status(overview?.imap, imap)} onClick={() => onOpen('imap')} />
    </div>
  </section>
  </>;
}

function PluginsSheet({ botName, onClose, initialPage, sessionId, onBotCreated, t }: { botName: string; onClose: () => void; initialPage: Page; sessionId: string | null; onBotCreated: (botId: string) => void; t: Translate }) {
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
  const connectorView = page === 'catalog' || page === 'installed' || page === 'advanced' ? page : null;
  const standalone = page === 'cabinet' || page === 'templates';
  const extension = extensionPages.some(item => item.id === page);
  const current = pluginsPages.find(item => item.id === page);
  const title = extension ? t('확장', 'Extensions') : current ? t(current.ko, current.en) : t('연결', 'Connections');
  return <dialog ref={dialog} className="gk gk-modal plugins-dialog" aria-labelledby="plugins-dialog-title" onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button type="button" className="gk-icon-button gk-modal-close" onClick={onClose} aria-label={t('닫기', 'Close')} title={t('닫기', 'Close')}><Icon name="close" size={18} /></button>
    <div key={page} className={`plugins-dialog-scroll${standalone ? ' is-standalone' : ''}`}>
      {!extension && !standalone && current && <button className="connector-back" onClick={() => setPage('connections')}><Icon name="chevron-left" size={14} />{t('연결', 'Connections')}</button>}
      <h1 id="plugins-dialog-title" tabIndex={-1}>{title}</h1>
      {extension && <nav className="plugins-sections connections-sections" aria-label={title}>
        {extensionPages.map(item => <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}>{t(item.ko, item.en)}</button>)}
      </nav>}
      {page === 'connections' && <ConnectionsOverview t={t} onOpen={setPage} />}
      {(page === 'github' || page === 'notion') && <ConnectorsPanel service={page} sessionId={sessionId ?? undefined} view="installed" onView={setPage} />}
      {page === 'skills' && sessionId && <p>{t('현재 봇', 'Current bot')}: <strong>{botName}</strong></p>}
      {page === 'skills' && (sessionId ? <Suspense fallback={<p role="status">{t('불러오는 중…', 'Loading…')}</p>}><SkillsPanel sessionId={sessionId} t={t} /></Suspense> : <p>{t('스킬을 사용하려면 먼저 봇을 만드세요.', 'Create a bot to use skills.')}</p>)}
      {connectorView && <ConnectorsPanel sessionId={sessionId ?? undefined} view={connectorView} onView={setPage} />}
      {page === 'google' && <GooglePanel sessionId={sessionId} />}
      {page === 'imap' && <ImapPanel sessionId={sessionId} t={t} />}
      {page === 'dooray' && <DoorayPanel sessionId={sessionId} />}
      {page === 'templates' && <TemplateGallery onCreated={botId => { onClose(); onBotCreated(botId); }} />}
      {page === 'cabinet' && <CabinetPanel />}
    </div>
  </dialog>;
}
