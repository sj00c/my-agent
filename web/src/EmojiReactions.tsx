import { useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle, Pin, PinOff, SmilePlus, X } from 'lucide-react';
import type { CompactEmoji } from 'emojibase';
import type { Locale, Translate } from './shell-locale';

/** Mirrors server/product.ts annotation bounds. */
export const reactionLimits = { perMessage: 16, chars: 32 } as const;
const prefsKey = 'my-bot:reactions';
const defaultPinned = ['👍', '❤️', '😂', '🎉', '👀', '✅'];
const legacyLabels: Record<string, [string, string]> = { like: ['좋아요', 'Like'], helpful: ['도움 됨', 'Helpful'], disagree: ['동의 안 함', 'Disagree'] };
const groups: [string, string, string][] = [
  ['😀', '웃는 얼굴과 감정', 'Smileys & emotion'], ['👋', '사람과 몸', 'People & body'], ['', '', ''], ['🐶', '동물과 자연', 'Animals & nature'],
  ['🍎', '음식 및 음료', 'Food & drink'], ['✈️', '여행 및 장소', 'Travel & places'], ['⚽', '활동', 'Activities'], ['💡', '사물', 'Objects'],
  ['❤️', '기호', 'Symbols'], ['🏁', '깃발', 'Flags'],
];

interface ReactionPrefs { recent: string[]; pinned: string[] }
function readPrefs(): ReactionPrefs {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(prefsKey) || 'null');
    if (saved && typeof saved === 'object' && 'recent' in saved && 'pinned' in saved && Array.isArray(saved.recent) && Array.isArray(saved.pinned)) {
      const valid = (list: unknown[]) => list.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= reactionLimits.chars);
      return { recent: valid(saved.recent).slice(0, 24), pinned: valid(saved.pinned).slice(0, 12) };
    }
  } catch { /* Fall back to defaults when storage is unavailable or corrupted. */ }
  return { recent: [], pinned: defaultPinned };
}

export interface ReactionPrefsApi { prefs: ReactionPrefs; used(emoji: string): void; togglePin(emoji: string): void }
/** Recent and pinned choices are local UI preferences shared by every conversation. */
export function useReactionPrefs(): ReactionPrefsApi {
  const [prefs, setPrefs] = useState(readPrefs);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === prefsKey) setPrefs(readPrefs()); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const update = (next: ReactionPrefs) => {
    setPrefs(next);
    try { localStorage.setItem(prefsKey, JSON.stringify(next)); } catch { /* Keep in-memory preferences if storage is unavailable. */ }
  };
  return {
    prefs,
    used: (emoji: string) => update({ ...prefs, recent: [emoji, ...prefs.recent.filter(item => item !== emoji)].slice(0, 24) }),
    togglePin: (emoji: string) => update({ ...prefs, pinned: prefs.pinned.includes(emoji) ? prefs.pinned.filter(item => item !== emoji) : [...prefs.pinned, emoji].slice(-12) }),
  };
}

interface EmojiEntry { unicode: string; label: string; search: string; group: number }
const catalogs: Partial<Record<Locale, Promise<EmojiEntry[]>>> = {};
function loadCatalog(locale: Locale): Promise<EmojiEntry[]> {
  const cached = catalogs[locale];
  if (cached) return cached;
  // Lazy chunks: ~1 MB of emoji data must not load until the picker is first opened. Both languages are searchable.
  const loading = Promise.all([import('emojibase-data/ko/compact.json'), import('emojibase-data/en/compact.json')]).then(([ko, en]) => {
    const english = new Map<string, CompactEmoji>(en.default.map(item => [item.hexcode, item]));
    return ko.default
      .filter(item => item.group !== undefined && item.group !== 2 && item.unicode.length <= reactionLimits.chars)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map(item => {
        const other = english.get(item.hexcode);
        return { unicode: item.unicode, label: locale === 'en' && other ? other.label : item.label, group: item.group ?? 0, search: [item.label, ...(item.tags ?? []), other?.label, ...(other?.tags ?? []), ...(other?.shortcodes ?? [])].filter(Boolean).join(' ').toLowerCase() };
      });
  }).catch(error => { delete catalogs[locale]; throw error; });
  catalogs[locale] = loading;
  return loading;
}

export function EmojiPicker({ locale, reactions, prefs, onPick, onClose, t }: { locale: Locale; reactions: string[]; prefs: ReactionPrefsApi; onPick: (emoji: string) => void; onClose: () => void; t: Translate }) {
  const [entries, setEntries] = useState<EmojiEntry[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState(0);
  const [focused, setFocused] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => { search.current?.focus(); }, []);
  useEffect(() => {
    let active = true;
    setError('');
    loadCatalog(locale).then(value => { if (active) setEntries(value); }).catch(() => { if (active) setError(locale === 'ko' ? '이모지 목록을 불러오지 못했습니다.' : 'Could not load emoji.'); });
    // The parent anchor also holds the toggle button, which handles its own click.
    const outside = (event: MouseEvent) => { const anchor = root.current?.parentElement; if (event.target instanceof Node && anchor && !anchor.contains(event.target)) closeRef.current(); };
    document.addEventListener('mousedown', outside);
    return () => { active = false; document.removeEventListener('mousedown', outside); };
  }, [locale]);
  const labels = useMemo(() => new Map(entries?.map(entry => [entry.unicode, entry.label])), [entries]);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = !entries ? [] : terms.length ? entries.filter(entry => terms.every(term => entry.search.includes(term))).slice(0, 240) : entries.filter(entry => entry.group === group);
  const full = reactions.length >= reactionLimits.perMessage;
  const choice = (emoji: string) => {
    const selected = reactions.includes(emoji);
    return <button key={emoji} type="button" className="emoji-choice" data-emoji-choice aria-pressed={selected} disabled={full && !selected} title={labels.get(emoji) ?? emoji} aria-label={labels.get(emoji) ?? emoji} onFocus={() => setFocused(emoji)} onMouseEnter={() => setFocused(emoji)} onClick={() => onPick(emoji)}>{emoji}</button>;
  };
  return <div className="emoji-picker" ref={root} role="dialog" aria-label={t('이모지 반응 선택', 'Choose emoji reaction')} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
  }}>
    <header><input ref={search} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('이모지 검색 (한국어/영어)', 'Search emoji')} aria-label={t('이모지 검색', 'Search emoji')} /><button type="button" className="icon-button small" onClick={onClose} aria-label={t('닫기', 'Close')}><X size={14} /></button></header>
    {full && <p className="emoji-note">{t(`메시지당 반응은 최대 ${reactionLimits.perMessage}개입니다. 기존 반응을 눌러 제거할 수 있습니다.`, `At most ${reactionLimits.perMessage} reactions per message. Select an existing reaction to remove it.`)}</p>}
    <div className="emoji-scroll">
      {!terms.length && prefs.prefs.pinned.length > 0 && <section><h4>{t('고정', 'Pinned')}</h4><div className="emoji-grid">{prefs.prefs.pinned.map(choice)}</div></section>}
      {!terms.length && prefs.prefs.recent.length > 0 && <section><h4>{t('최근 사용', 'Recent')}</h4><div className="emoji-grid">{prefs.prefs.recent.map(choice)}</div></section>}
      {!entries && !error && <p className="emoji-note" role="status"><LoaderCircle size={13} className="spin" />{t('불러오는 중…', 'Loading…')}</p>}
      {error && <p className="feature-error" role="alert">{error}</p>}
      {entries && <section><h4>{terms.length ? t('검색 결과', 'Results') : t(groups[group][1], groups[group][2])}</h4>{shown.length ? <div className="emoji-grid">{shown.map(entry => choice(entry.unicode))}</div> : <p className="emoji-note">{t('일치하는 이모지가 없습니다.', 'No matching emoji.')}</p>}</section>}
    </div>
    {!terms.length && <nav className="emoji-groups" aria-label={t('이모지 분류', 'Emoji categories')}>{groups.map(([icon, ko, en], index) => icon && <button type="button" key={index} aria-pressed={group === index} title={t(ko, en)} aria-label={t(ko, en)} onClick={() => setGroup(index)}>{icon}</button>)}</nav>}
    <footer>{focused ? <><span className="emoji-preview">{focused}</span><span className="emoji-label">{labels.get(focused) ?? ''}</span><button type="button" onClick={() => prefs.togglePin(focused)}>{prefs.prefs.pinned.includes(focused) ? <><PinOff size={12} />{t('고정 해제', 'Unpin')}</> : <><Pin size={12} />{t('빠른 반응에 고정', 'Pin to quick reactions')}</>}</button></> : <span className="emoji-label">{t('이모지에 마우스를 올리거나 포커스하면 고정할 수 있습니다.', 'Hover or focus an emoji to pin it.')}</span>}</footer>
  </div>;
}

export function ReactionBar({ reactions, busy, locale, prefs, onToggle, t }: { reactions: string[]; busy: boolean; locale: Locale; prefs: ReactionPrefsApi; onToggle: (reaction: string) => void; t: Translate }) {
  const [open, setOpen] = useState(false);
  const full = reactions.length >= reactionLimits.perMessage;
  const pick = (emoji: string) => { if (!reactions.includes(emoji)) prefs.used(emoji); onToggle(emoji); };
  return <div className="reaction-bar">
    {reactions.map(reaction => <button type="button" key={reaction} className="reaction-chip" aria-pressed="true" disabled={busy} title={t('반응 제거', 'Remove reaction')} aria-label={`${legacyLabels[reaction] ? t(...legacyLabels[reaction]) : reaction}: ${t('반응 제거', 'remove reaction')}`} onClick={() => onToggle(reaction)}>{legacyLabels[reaction] ? t(...legacyLabels[reaction]) : reaction}</button>)}
    <span className="reaction-quick">{prefs.prefs.pinned.filter(emoji => !reactions.includes(emoji)).slice(0, 6).map(emoji => <button type="button" key={emoji} disabled={busy || full} title={t('빠른 반응', 'Quick reaction')} aria-label={`${emoji} ${t('반응 추가', 'add reaction')}`} onClick={() => pick(emoji)}>{emoji}</button>)}</span>
    <span className="reaction-picker-anchor"><button type="button" className="reaction-more" disabled={busy} aria-expanded={open} aria-label={t('이모지 반응 추가', 'Add emoji reaction')} title={t('이모지 반응', 'Emoji reaction')} onClick={() => setOpen(value => !value)}><SmilePlus size={14} /></button>
      {open && <EmojiPicker locale={locale} reactions={reactions} prefs={prefs} onPick={emoji => { pick(emoji); setOpen(false); }} onClose={() => setOpen(false)} t={t} />}</span>
  </div>;
}
