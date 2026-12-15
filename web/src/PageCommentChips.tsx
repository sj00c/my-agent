import { useState } from 'react';
import { PAGE_COMMENT_TEXT_MAX } from '../../shared/pages';
import { Icon } from './Icon';
import { editPageComment, removePageComment, type PageCommentDraft } from './page-comments';
import type { Translate } from './shell-locale';
import './cabinet.css';

/** Page comments waiting for the next message: click a chip's text to edit it, × to drop it. */
export function PageCommentChips({ sessionId, items, t }: { sessionId: string; items: PageCommentDraft[]; t: Translate }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState('');
  const save = (id: string) => { if (text.trim()) editPageComment(sessionId, id, text.trim()); setEditing(null); };
  return <>{items.map(item => <div key={item.id} className="composer-reference page-comment-chip">
    <Icon name="comment" size={14} />
    {editing === item.id
      ? <input className="text-input" value={text} maxLength={PAGE_COMMENT_TEXT_MAX} autoFocus aria-label={t('의견 고치기', 'Edit comment')} onChange={event => setText(event.target.value)} onBlur={() => save(item.id)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); save(item.id); } else if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); } }} />
      : <button type="button" className="page-comment-chip-text" title={t('눌러서 고치기', 'Click to edit')} onClick={() => { setText(item.text); setEditing(item.id); }}>{item.pageTitle} · [{item.label}] {item.text}</button>}
    <button type="button" className="sand-icon-button" onClick={() => removePageComment(sessionId, item.id)} aria-label={t('의견 빼기', 'Remove comment')}><Icon name="close" size={14} /></button>
  </div>)}</>;
}
