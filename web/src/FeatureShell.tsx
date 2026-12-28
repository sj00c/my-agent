import { useEffect, useRef, useState } from 'react';
import type { ProductBot, SearchResult } from '../../shared/product';
import { BotAvatar } from './BotAvatar';
import { extensionPages, panelTargets, type PanelTarget } from './panel-targets';
import { Icon, type IconName } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';

const resultIcons: Record<SearchResult['kind'], IconName> = { message: 'comment', file: 'file', link: 'link' };

/** Global search and command palette (⌘K): bots, settings pages, plugins, bot-detail tabs, messages and files. */
export function CommandPalette({ bots, onSelect, onOpen, onNew, onAccounts, onToggleSidebar, onArtifact, onClose, t }: { bots: ProductBot[]; onSelect: (id: string, eventId?: number) => void; onOpen: (target: PanelTarget) => void; onNew: () => void; onAccounts: () => void; onToggleSidebar: () => void; onArtifact: (sessionId: string, path: string) => void; onClose: () => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEscapeLayer(true, onClose, 'dialog');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal(); input.current?.focus();
    return () => { element?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setResults([]);
    if (!query.trim()) { setLoading(false); return; }
    setLoading(true);
    const timer = window.setTimeout(() => { void api<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(query)}&limit=40`, { signal: controller.signal }).then(value => setResults(value.results)).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); }); }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const allCommands: { id: string; label: string; icon: IconName; hint?: string; run: () => void }[] = [
    { id: 'new', label: t('새 봇', 'New bot'), icon: 'plus', hint: '⇧⌘N', run: onNew },
    { id: 'sidebar', label: t('사이드바 접기/펼치기', 'Toggle compact sidebar'), icon: 'layout-sidebar-left', hint: '⌘B', run: onToggleSidebar },
    { id: 'accounts', label: t('Claude / Codex 계정 연결', 'Claude / Codex accounts'), icon: 'key', run: onAccounts },
  ];
  const commands = allCommands.filter(command => matches(command.label));
  const surfaceLabel = (target: PanelTarget) => {
    if (target.surface === 'bot') return target.page === 'overview' ? '' : t('봇 설정', 'Bot settings');
    if (target.surface === 'settings') return t('설정', 'Settings');
    if (extensionPages.some(item => item.id === target.page)) return t('확장', 'Extensions');
    if (target.page === 'templates') return t('새 봇', 'New bot');
    return target.page === 'cabinet' ? '' : t('연결', 'Connections');
  };
  const pages = panelTargets.filter(page => matches(`${page.ko} ${page.en} ${page.target.page === 'imap' ? 'IMAP' : page.target.page === 'google' ? 'Google' : ''} ${surfaceLabel(page.target)}`));
  const botMatches = bots.filter(bot => matches(`${bot.title} ${bot.profile.label}`));
  return <dialog className="command-palette" ref={dialog} aria-label={t('검색 및 명령', 'Search and commands')} onCancel={event => event.preventDefault()} onClick={event => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button[data-command]'));
    const position = controls.indexOf(document.activeElement as HTMLElement);
    event.preventDefault(); controls[(position + (event.key === 'ArrowDown' ? 1 : controls.length - 1)) % controls.length]?.focus();
  }}>
    <div className="command-search"><Icon name="search" size={16} /><input ref={input} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('봇, 메시지, 파일, 설정 검색', 'Search bots, messages, files, settings')} aria-label={t('전체 검색 및 명령', 'Global search and commands')} /><kbd>esc</kbd></div>
    <div className="command-results">
      {botMatches.length > 0 && <section><h3>{t('봇', 'Bots')}</h3>{botMatches.slice(0, needle ? 20 : 6).map(bot => <button data-command key={bot.id} onClick={() => { onSelect(bot.id); onClose(); }}><BotAvatar profile={bot.profile} id={bot.id} title={bot.title} size={24} decorative /><span>{bot.profile.label || bot.title}</span>{bot.profile.hidden && <small>{t('숨김', 'Hidden')}</small>}</button>)}</section>}
      {commands.length > 0 && <section><h3>{t('명령', 'Commands')}</h3>{commands.map(command => <button data-command key={command.id} onClick={() => { onClose(); command.run(); }}><Icon name={command.icon} size={16} /><span>{command.label}</span>{command.hint && <kbd>{command.hint}</kbd>}</button>)}</section>}
      {pages.length > 0 && <section><h3>{t('페이지', 'Pages')}</h3>{pages.map(page => <button data-command key={`${page.target.surface}:${page.target.page}`} onClick={() => { onClose(); onOpen(page.target); }}><Icon name={page.icon} size={16} /><span>{t(page.ko, page.en)}</span><small>{surfaceLabel(page.target)}</small></button>)}</section>}
      {needle && <section><h3>{t('메시지와 파일', 'Messages and files')}</h3>
        {loading && <p role="status">{t('검색 중…', 'Searching…')}</p>}{error && <p role="alert">{error}</p>}
        {results.map((result, index) => { const owner = bots.find(bot => bot.id === result.sessionId); return <button data-command key={`${result.sessionId}:${result.eventId ?? index}:${result.kind}`} onClick={() => { onSelect(result.sessionId, result.eventId); if (result.kind === 'file' && result.path) onArtifact(result.sessionId, result.path); onClose(); }}><Icon name={resultIcons[result.kind]} size={16} /><span className="command-result-text"><small>{owner?.profile.label || owner?.title}</small>{result.text}</span></button>; })}
        {!loading && !error && results.length === 0 && <p>{t('일치하는 메시지 또는 파일이 없습니다.', 'No matching messages or files.')}</p>}
      </section>}
    </div>
  </dialog>;
}
