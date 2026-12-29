import { useEffect, useMemo, useState } from 'react';
import { watchFeatures } from './activity';
import type { InboxGroup, InboxItem } from './inbox-lane';
import { incomingPlainText } from './incoming-message';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './inbox-lane.css';

interface InboxStatus { done: number[]; autoSave: boolean }
const patch = (body: object) => ({ method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function InboxLane({ sessionId, items, t, onJump, children }: { sessionId: string; items: InboxItem[]; t: Translate; onJump(order: number): void; children: React.ReactNode }) {
  const endpoint = `/api/cabinet/inbox/${encodeURIComponent(sessionId)}`;
  const [status, setStatus] = useState<InboxStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<InboxGroup>();
  const [active, setActive] = useState<number>();
  useEffect(() => {
    let controller: AbortController;
    const load = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void api<InboxStatus>(endpoint, { signal }).then(value => { if (!signal.aborted) setStatus(value); })
        .catch(reason => { if (!signal.aborted) setError(errorMessage(reason)); });
    };
    load();
    const unsubscribe = watchFeatures(topic => {
      if (topic === 'cabinet' || topic === 'cabinet-sweep' || topic === 'inbox') load();
    }, load);
    window.addEventListener('focus', load);
    return () => { controller.abort(); unsubscribe(); window.removeEventListener('focus', load); };
  }, [endpoint, refresh]);
  const update = async (path: string, body: object) => {
    setBusy(true); setError('');
    try { await api(path, patch(body)); setRefresh(value => value + 1); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  const groups = useMemo(() => {
    const done = new Set(status?.done);
    return Object.groupBy(items, item => item.group === 'quiet' ? 'quiet' : done.has(item.message.order) ? 'done' : item.group);
  }, [items, status]);
  const labels = { action: t('할 일', 'To do'), review: t('검토', 'Review'), done: t('완료', 'Done'), quiet: t('참고', 'FYI') };
  const current = selected ?? (groups.action ? 'action' : groups.review ? 'review' : 'action');
  const visible = groups[current] ?? [];
  return <aside className="inbox-lane" aria-label={t('받은 요청 분류', 'Inbox triage')}>
    <header className="inbox-lane-header">
      <h2>{t('받은 요청', 'Inbox')}</h2>
      {children}
    </header>
    <div className="inbox-groups">
      {(['action', 'review', 'done', 'quiet'] as const).map(group => <button type="button" key={group} aria-pressed={current === group} onClick={() => setSelected(group)}>{labels[group]} <strong>{groups[group]?.length ?? 0}</strong></button>)}
    </div>
    {error && <p role="alert">{error} <button onClick={() => { setError(''); setRefresh(value => value + 1); }}>{t('다시 시도', 'Retry')}</button></p>}
    <div key={current} className="inbox-items" data-group={current}>
      {!visible.length && <p>{current === 'action' ? t('남은 할 일이 없어요.', 'Nothing left to do.') : t('항목 없음', 'No items')}</p>}
      {visible.map(({ message, title, context, origin, deadline, group, report }) => {
        const at = new Date(message.at);
        const date = at.toDateString() === new Date().toDateString() ? t('오늘', 'Today') : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        const heading = <span className="inbox-heading">
          <small><span title={origin}>{origin}</span><time dateTime={message.at} title={at.toLocaleString()}>{date}</time></small>
          <strong title={title}>{title}</strong>
          {context && <span title={context}>{context}</span>}
          {deadline && <b>{t('기한', 'Due')} {deadline}</b>}
        </span>;
        const done = current === 'done';
        return <div className="inbox-row" key={message.key} data-active={active === message.order}>
          {group === 'quiet' ? <details><summary>{heading}</summary><p>{incomingPlainText(message.text)}</p>{report && <p>{report}</p>}
            <details><summary>{t('원문 보기', 'Show original')}</summary><p>{message.text}</p></details></details>
            : <button className="inbox-jump" type="button" onClick={() => { setActive(message.order); onJump(message.order); }}>{heading}</button>}
          {current !== 'quiet' && <button type="button" className="inbox-done" disabled={!status || busy}
            aria-label={`${done ? t('다시 열기', 'Reopen') : t('완료 처리', 'Mark done')}: ${title}`}
            onClick={() => void update(endpoint, { eventId: message.order, done: !done })}>{done ? t('다시 열기', 'Reopen') : t('완료', 'Done')}</button>}
        </div>;
      })}
    </div>
    <details className="inbox-storage">
      <summary>{t('첨부파일 자동 저장', 'Save attachments automatically')} · {status ? status.autoSave ? t('켜짐', 'On') : t('꺼짐', 'Off') : '…'}</summary>
      <label><input type="checkbox" checked={!!status?.autoSave} disabled={!status || busy} onChange={e => void update('/api/cabinet/mail-storage', { autoSave: e.target.checked })} />{t('받은 요청 봇이 메일을 읽을 때 첨부파일을 이 컴퓨터에 저장할까요?', 'Save attachments on this computer when the inbox bot reads a message?')}</label>
      <p>{t('두레이 메일·Gmail·기타 메일에 적용돼요. 꺼도 봇이 작업에 필요한 파일을 따로 저장할 수 있어요.', 'Applies to Dooray mail, Gmail and other email. The bot can still save files it needs for a task when off.')}</p>
    </details>
  </aside>;
}
