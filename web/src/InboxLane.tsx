import { useMemo, useState } from 'react';
import { inboxItems, type InboxGroup } from './inbox-lane';
import type { SessionState } from './session-state';
import type { Translate } from './shell-locale';
import './inbox-lane.css';

export function InboxLane({ state, t, onJump }: { state: SessionState; t: Translate; onJump(order: number): void }) {
  const { messages, quietTurns, turnStatuses } = state;
  const groups = useMemo(() => Object.groupBy(inboxItems({ messages, quietTurns, turnStatuses }), item => item.group), [messages, quietTurns, turnStatuses]);
  const [selected, setSelected] = useState<InboxGroup | null>(null);
  const labels = { action: t('처리할 일', 'To do'), review: t('확인 필요', 'Review'), quiet: t('처리 불필요', 'No action') };
  const current = selected ?? (groups.action ? 'action' : groups.review ? 'review' : 'quiet');
  const items = groups[current] ?? [];
  return <aside className="inbox-lane" aria-label={t('받은 요청 분류', 'Inbox triage')}>
    <div className="inbox-groups">
      {(['action', 'review', 'quiet'] as const).map(group => <button type="button" key={group} aria-pressed={current === group} onClick={() => setSelected(group)}>{labels[group]} <strong>{groups[group]?.length ?? 0}</strong></button>)}
    </div>
    <div key={current} className="inbox-items">
      {!items.length && <p>{t('항목 없음', 'No items')}</p>}
      {items.map(({ message, title, context, origin, deadline, hidden }) => {
        const at = new Date(message.at);
        const date = at.toDateString() === new Date().toDateString() ? t('오늘', 'Today') : at.toLocaleDateString();
        const heading = <span className="inbox-heading">
          <strong title={title}>{title}</strong>
          {context && <span title={context}>{context}</span>}
          {deadline && <b>{t('기한', 'Due')} {deadline}</b>}
          <small>{origin && <span title={origin}>{origin}</span>}<time dateTime={message.at}>{date}</time></small>
        </span>;
        return hidden ? <details key={message.key}><summary>{heading}</summary><p>{message.text}</p></details>
          : <button key={message.key} type="button" onClick={() => onJump(message.order)}>{heading}</button>;
      })}
    </div>
  </aside>;
}
