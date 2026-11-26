import { Fragment, useEffect, useState, type DragEvent } from 'react';
import type { BotSection, ProductBot } from '../../shared/product';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import type { Locale, Translate } from './shell-locale';
import { api } from './use-session';

/** Roster time label: time today, 어제/Yesterday, weekday within a week, otherwise a short date. */
export function rosterTime(iso: string, locale: Locale, t: Translate): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000);
  if (days <= 0) return date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return t('어제', 'Yesterday');
  if (days < 7) return date.toLocaleDateString(locale, { weekday: 'long' });
  return date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
}

interface Group { id: string; name?: string; bots: ProductBot[] }

/** The mail-request bot's mark: an inbox tray instead of a character, so it reads as a fixed place, not one more bot. */
function InboxTile({ size, status, unread }: { size: number; status?: 'working' | 'failed'; unread?: number }) {
  return <span className={`inbox-tile${status ? ` ${status}` : ''}`} style={{ width: size, height: size }} aria-hidden="true">
    <Icon name="inbox" size={Math.round(size * 0.5)} />
    {unread ? <span className="inbox-tile-badge">{unread > 99 ? '99+' : unread}</span> : null}
  </span>;
}

/** The roster's groups top to bottom (the mail-request bot, 고정됨, 봇, then each section), hidden bots left out. */
function rosterGroups(bots: ProductBot[], sections: BotSection[]): Group[] {
  const inbox = bots.filter(bot => bot.profile.inbox);
  const visible = bots.filter(bot => !bot.profile.hidden && !bot.profile.inbox);
  const known = new Set(sections.map(section => section.id));
  // Bots placed by hand keep their position; new ones (no position yet) stay on top in recent-activity order.
  const ordered = (list: ProductBot[]) => list.map((bot, index) => ({ bot, index })).sort((a, b) => (a.bot.profile.position ?? -1) - (b.bot.profile.position ?? -1) || a.index - b.index).map(item => item.bot);
  return [
    { id: 'inbox', bots: inbox },
    { id: 'pinned', bots: ordered(visible.filter(bot => bot.profile.pinned)) },
    { id: 'bots', bots: ordered(visible.filter(bot => !bot.profile.pinned && (!bot.profile.sectionId || !known.has(bot.profile.sectionId)))) },
    ...[...sections].sort((a, b) => a.position - b.position).map(section => ({ id: section.id, name: section.name, bots: ordered(visible.filter(bot => !bot.profile.pinned && bot.profile.sectionId === section.id)) })),
  ];
}

/** Bots in the order the roster shows them; ⌘1…⌘8 (Ctrl on Windows) pick the Nth and ⌘9 the last. */
export const rosterOrder = (bots: ProductBot[], sections: BotSection[]): ProductBot[] => rosterGroups(bots, sections).flatMap(group => group.bots);

export function BotRoster({ bots, sections, selectedId, compact, onSelect, onDetails, t, locale }: { bots: ProductBot[]; sections: BotSection[]; selectedId: string | null; compact: boolean; onSelect: (id: string) => void; onDetails: (id: string) => void; t: Translate; locale: Locale }) {
  const [showHidden, setShowHidden] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ group: string; index: number } | null>(null);
  // Optimistic order after a drop, until the server's refreshed roster arrives.
  const [placed, setPlaced] = useState<{ group: string; ids: string[] } | null>(null);
  useEffect(() => setPlaced(null), [bots]);
  const hidden = bots.filter(bot => bot.profile.hidden && !bot.profile.inbox);
  const groups: Group[] = rosterGroups(bots, sections).map(group => {
    if (!placed) return group;
    const moved = placed.ids.map(id => bots.find(bot => bot.id === id)).filter((bot): bot is ProductBot => !!bot);
    return group.id === placed.group ? { ...group, bots: moved } : { ...group, bots: group.bots.filter(bot => !placed.ids.includes(bot.id)) };
  }).filter(group => group.bots.length || dragId);
  if (showHidden && hidden.length) groups.push({ id: 'hidden', name: t('숨긴 봇', 'Hidden bots'), bots: hidden });

  const fixed = (group: Group) => group.id === 'hidden' || group.id === 'inbox';
  const over = (group: Group, index: number) => (event: DragEvent) => {
    if (!dragId || fixed(group)) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    const box = event.currentTarget.getBoundingClientRect();
    const target = index < 0 ? group.bots.length : index + (event.clientY > box.top + box.height / 2 ? 1 : 0);
    if (drop?.group !== group.id || drop.index !== target) setDrop({ group: group.id, index: target });
  };
  const finish = async (event: DragEvent) => {
    event.preventDefault();
    const id = dragId, target = drop;
    setDragId(null); setDrop(null);
    if (!id || !target) return;
    const group = groups.find(item => item.id === target.group);
    if (!group) return;
    const current = group.bots.map(bot => bot.id);
    const from = current.indexOf(id);
    const ids = current.filter(item => item !== id);
    ids.splice(from >= 0 && from < target.index ? target.index - 1 : target.index, 0, id);
    if (from >= 0 && ids.every((item, index) => item === current[index])) return;
    setPlaced({ group: target.group, ids });
    try { await api('/api/product/bots/order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group: target.group, botIds: ids }) }); }
    catch { setPlaced(null); }
  };
  const dragProps = (group: Group, bot: ProductBot, index: number) => fixed(group) ? {} : {
    draggable: true,
    onDragStart: (event: DragEvent) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', bot.id); setDragId(bot.id); },
    onDragEnd: () => { setDragId(null); setDrop(null); },
    onDragOver: over(group, index),
    onDrop: (event: DragEvent) => void finish(event),
  };
  const marker = (group: Group, index: number) => drop?.group === group.id && drop.index === index ? ' drop-before' : drop?.group === group.id && index === group.bots.length - 1 && drop.index === group.bots.length ? ' drop-after' : '';
  const groupDrop = (group: Group) => fixed(group) ? {} : { onDragOver: over(group, -1), onDrop: (event: DragEvent) => void finish(event) };

  const row = (group: Group) => (bot: ProductBot, index: number) => {
    const name = bot.profile.label || bot.title;
    const selected = bot.id === selectedId;
    const unread = bot.profile.unreadCount > 0 && !selected;
    const status = bot.status === 'running' ? 'working' as const : bot.status === 'failed' ? 'failed' as const : undefined;
    if (compact) return <li key={bot.id} className={`rail-item${bot.profile.inbox ? ' inbox' : ''}${selected ? ' selected' : ''}${bot.id === dragId ? ' dragging' : ''}${marker(group, index)}`} {...dragProps(group, bot, index)}>
      <button className="rail-bot" onClick={() => onSelect(bot.id)} title={name} aria-label={`${name}${unread ? ` · ${t('읽지 않음', 'Unread')} ${bot.profile.unreadCount}` : ''}`} aria-current={selected ? 'page' : undefined}>
        {bot.profile.inbox ? <InboxTile size={44} status={status} unread={unread ? bot.profile.unreadCount : undefined} /> : <BotAvatar profile={bot.profile} id={bot.id} title={bot.title} size={44} status={status} unread={unread ? bot.profile.unreadCount : undefined} decorative />}
      </button>
    </li>;
    return <li key={bot.id} className={`roster-item${bot.profile.inbox ? ' inbox' : ''}${selected ? ' selected' : ''}${unread ? ' unread' : ''}${bot.id === dragId ? ' dragging' : ''}${marker(group, index)}`} {...dragProps(group, bot, index)}>
      <button className="roster-bot" onClick={() => onSelect(bot.id)} aria-current={selected ? 'page' : undefined} aria-label={`${name}${unread ? ` · ${t('읽지 않음', 'Unread')} ${bot.profile.unreadCount}` : ''}${bot.profile.inbox ? ` · ${t('메일 요청', 'Mail requests')}` : bot.profile.pinned ? ` · ${t('고정됨', 'Pinned')}` : ''}`}>
        {bot.profile.inbox ? <InboxTile size={40} status={status} /> : <BotAvatar profile={bot.profile} id={bot.id} title={bot.title} size={40} status={status} decorative />}
        <span className="roster-copy">
          <span className="roster-line"><span className="roster-name">{name}</span><time className="roster-time" dateTime={bot.preview?.at ?? bot.updatedAt}>{rosterTime(bot.preview?.at ?? bot.updatedAt, locale, t)}</time></span>
          <span className="roster-line"><span className="roster-preview">{bot.status === 'running' ? t('응답 중…', 'Responding…') : bot.preview ? `${bot.preview.role === 'user' ? `${t('나', 'You')}: ` : ''}${bot.preview.text}` : t('아직 메시지가 없습니다', 'No messages yet')}</span>{unread && <span className="roster-unread" aria-hidden="true" />}</span>
        </span>
      </button>
      <button className="roster-more" onClick={() => onDetails(bot.id)} title={t('봇 설정', 'Bot settings')} aria-label={`${name}: ${t('봇 설정', 'Bot settings')}`}><Icon name="dots-3-horizontal" size={16} /></button>
    </li>;
  };

  const groupLabel = (group: Group) => group.name ?? (group.id === 'inbox' ? t('메일 요청', 'Mail requests') : group.id === 'pinned' ? t('고정됨', 'Pinned') : t('봇', 'Bots'));
  const fold = hidden.length > 0 && (compact
    ? <button className="rail-fold sand-icon-button" aria-pressed={showHidden} onClick={() => setShowHidden(value => !value)} title={showHidden ? t('숨긴 봇 접기', 'Collapse hidden bots') : `${t('숨긴 봇', 'Hidden bots')} ${hidden.length}`} aria-label={`${t('숨긴 봇', 'Hidden bots')} ${hidden.length}`}><Icon name={showHidden ? 'eye' : 'eye-closed'} size={16} /></button>
    : <button className="roster-fold" aria-expanded={showHidden} onClick={() => setShowHidden(value => !value)}><span>{t('숨긴 봇', 'Hidden bots')}</span><span className="roster-fold-count">{hidden.length}</span><Icon name={showHidden ? 'chevron-up' : 'chevron-down'} size={12} /></button>);

  if (compact) return <>
    {groups.map((group, index) => <Fragment key={group.id}>{index > 0 && <hr className="rail-separator" />}<ul className="rail-group" aria-label={groupLabel(group)} {...groupDrop(group)}>{group.bots.map(row(group))}</ul></Fragment>)}
    {fold}
  </>;
  return <>
    {groups.map(group => <section className={`roster-section${group.id === 'inbox' ? ' roster-inbox' : ''}${drop?.group === group.id && !group.bots.length ? ' drop-empty' : ''}`} key={group.id} aria-label={groupLabel(group)} {...groupDrop(group)}>
      {(group.name || dragId && group.id === 'pinned') && <h3>{group.name ?? t('고정됨', 'Pinned')}</h3>}
      <ul>{group.bots.map(row(group))}</ul>
      {dragId && !group.bots.length && <p className="roster-drop-hint">{t('여기에 놓기', 'Drop here')}</p>}
    </section>)}
    {fold}
  </>;
}
