import { openActivity } from './activity';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import type { BotGroup, GroupAttachment, GroupMessage, GroupPendingReply, ProductBot } from '../../shared/product';
import './product-panels.css';

async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Request failed'); return data as T;
}
export function CollaborationPanel({ sessionId }: { sessionId?: string }) {
  const [bots, setBots] = useState<ProductBot[]>([]); const [groups, setGroups] = useState<BotGroup[]>([]);
  const [groupId, setGroupId] = useState(''); const [messages, setMessages] = useState<GroupMessage[]>([]); const [pending, setPending] = useState<GroupPendingReply[]>([]);
  const [name, setName] = useState(''); const [members, setMembers] = useState<string[]>(sessionId ? [sessionId] : []);
  const [content, setContent] = useState(''); const [recipients, setRecipients] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<GroupAttachment[]>([]); const [error, setError] = useState('');
  const [busy, setBusy] = useState(false); const [hasMore, setHasMore] = useState(false); const [attachmentBot, setAttachmentBot] = useState('');
  const [files, setFiles] = useState<{ path: string; size: number }[]>([]);
  const currentGroup = useRef(groupId);
  currentGroup.current = groupId;
  const currentAttachmentBot = useRef('');
  const selected = groups.find(group => group.id === groupId);
  const label = (id: string) => id === 'user' ? '나' : bots.find(bot => bot.id === id)?.profile.label || bots.find(bot => bot.id === id)?.title || id;
  const load = useCallback(async () => {
    const [roster, list] = await Promise.all([api<{ bots: ProductBot[] }>('/api/product/bots'), api<{ groups: BotGroup[] }>('/api/product/groups')]);
    setBots(roster.bots); setGroups(list.groups);
  }, []);
  const loadMessages = useCallback(async () => {
    if (!groupId) return;
    const result = await api<{ messages: GroupMessage[]; hasMore: boolean; pending: GroupPendingReply[] }>(`/api/product/groups/${groupId}/messages`);
    if (currentGroup.current !== groupId) return;
    setMessages(result.messages); setHasMore(result.hasMore); setPending(result.pending);
  }, [groupId]);
  useEffect(() => { void load().catch(reason => setError(reason.message)); }, [load]);
  useEffect(() => { setMessages([]); setPending([]); setRecipients([]); setAttachments([]); setContent(''); setAttachmentBot(''); currentAttachmentBot.current = ''; void loadMessages().catch(reason => setError(reason.message)); }, [loadMessages]);
  useEffect(() => {
    const events = openActivity();
    const listener = () => { void Promise.all([load(), loadMessages()]).catch(reason => setError(reason.message)); };
    events.addEventListener('feature', listener); return () => events.close();
  }, [load, loadMessages]);
  async function act(work: () => Promise<void>) { setBusy(true); setError(''); try { await work(); } catch (reason) { setError(reason instanceof Error ? reason.message : 'Request failed'); } finally { setBusy(false); } }
  async function refreshFiles(id: string) { currentAttachmentBot.current = id; setAttachmentBot(id); setFiles([]); if (id) { const result = await api<{ files: typeof files }>(`/api/artifacts/${id}`); if (currentAttachmentBot.current === id) setFiles(result.files); } }
  return <section className="product-panel collaboration-panel" aria-label="그룹 대화">
    <h2>그룹 대화</h2><p className="product-hint">2–6개 기존 봇과 로컬에서 협업합니다. 명시적으로 선택한 받는 봇만 실행됩니다. 전달은 깊이 4, 한 요청당 최대 12회로 제한됩니다.</p>
    {error && <p className="notice danger" role="alert">{error}</p>}
    <label>그룹<select value={groupId} onChange={event => setGroupId(event.target.value)}><option value="">그룹 선택 / 만들기</option>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
    {!selected ? <form onSubmit={event => { event.preventDefault(); void act(async () => { const result = await api<{ group: BotGroup }>('/api/product/groups', 'POST', { name, members }); await load(); setGroupId(result.group.id); setName(''); }); }}>
      <label>그룹 이름<input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
      <fieldset><legend>참여 봇 ({members.length}/6)</legend>{bots.map(bot => <label key={bot.id}><input type="checkbox" checked={members.includes(bot.id)} disabled={!members.includes(bot.id) && members.length >= 6} onChange={event => setMembers(event.target.checked ? [...members, bot.id] : members.filter(id => id !== bot.id))} />{bot.profile.label || bot.title}{bot.profile.hidden ? ' (숨김)' : ''}</label>)}</fieldset>
      <button disabled={busy || members.length < 2 || members.length > 6}><Icon name="plus" size={14} />그룹 만들기</button>
    </form> : <>
      <header className="product-group-heading"><div><h3>{selected.name}</h3><small>{selected.members.map(label).join(' · ')}</small></div><button disabled={busy} aria-label="그룹 삭제" onClick={() => { if (window.confirm('그룹 대화 기록을 삭제할까요? 참여 봇은 삭제되지 않습니다.')) void act(async () => { await api(`/api/product/groups/${groupId}`, 'DELETE'); setGroupId(''); await load(); }); }}><Icon name="trash" size={15} /></button></header>
      {hasMore && <button disabled={busy} onClick={() => void act(async () => { const result = await api<{ messages: GroupMessage[]; hasMore: boolean }>(`/api/product/groups/${groupId}/messages?before=${messages[0]?.id}`); setMessages([...result.messages, ...messages]); setHasMore(result.hasMore); })}>이전 메시지</button>}
      {pending.length > 0 && <section className="group-waiting-summary" aria-live="polite" aria-label="응답 대기 중인 봇">
        <h4>응답 대기 중 {pending.length}</h4>
        <ul>{pending.map(item => <li key={item.turnId ?? `${item.sessionId}:${item.since}`}>
          <strong>{label(item.sessionId)}</strong> <span className={`group-wait-state ${item.state}`}>{item.state === 'running' ? '작업 중' : item.state === 'queued' ? '대기열에서 순서 대기' : '전달 중'}</span>
          {item.sourceSessionId && <small> · {label(item.sourceSessionId)}의 요청</small>}
          <small> · 응답 위치: {item.placeholderId ? <a href={`#group-message-${item.placeholderId}`}>#{item.placeholderId}</a> : '전달 후 생성'}{item.parentId ? <> (원본 <a href={`#group-message-${item.parentId}`}>#{item.parentId}</a>에 대한 답)</> : null}</small>
          <small> · {new Date(item.since).toLocaleTimeString('ko-KR')}부터</small>
        </li>)}</ul>
      </section>}
      <ol className="product-group-transcript" aria-label="그룹 메시지">{messages.map(message => <li key={message.id} id={`group-message-${message.id}`} className={message.status === 'failed' ? 'group-failed' : pending.some(item => item.placeholderId === message.id) ? 'group-waiting' : ''}><header><strong>{label(message.sender)}</strong><time dateTime={message.at}>{new Date(message.at).toLocaleString('ko-KR')}</time></header>{message.parentId && <a href={`#group-message-${message.parentId}`}>↳ 원본 #{message.parentId}</a>}{message.recipients.length > 0 && <small>받는 봇: {message.recipients.map(label).join(', ')}</small>}<p>{message.text}</p>{message.attachments.map((attachment, index) => <a key={index} href={`/api/sessions/${encodeURIComponent(attachment.sessionId)}/file?path=${encodeURIComponent(attachment.path)}`} download><Icon name="paperclip" size={12} />{attachment.path}</a>)}<small>#{message.id} · {message.status}{message.turnId ? ` · ${message.turnId}` : ''}</small></li>)}</ol>
      <form onSubmit={event => { event.preventDefault(); void act(async () => { const result = await api<{ dispatches: { error?: string }[] }>(`/api/product/groups/${groupId}/messages`, 'POST', { text: content, recipients, attachments }); setContent(''); setAttachments([]); await loadMessages(); const errors = result.dispatches.flatMap(item => item.error ? [item.error] : []); if (errors.length) setError(errors.join('\n')); }); }}>
        <fieldset><legend>명시적 @수신자</legend><label><input type="checkbox" checked={recipients.length === selected.members.length} onChange={event => setRecipients(event.target.checked ? selected.members : [])} />@everyone / @all</label>{selected.members.map(id => <label key={id}><input type="checkbox" checked={recipients.includes(id)} onChange={event => setRecipients(event.target.checked ? [...recipients, id] : recipients.filter(member => member !== id))} />@{label(id)}</label>)}</fieldset>
        <label>메시지<textarea required value={content} maxLength={20000} onChange={event => setContent(event.target.value)} placeholder="받는 봇을 선택하세요. @everyone 또는 @all을 본문에 쓰면 모든 참여 봇에게 전송됩니다." /></label>
        <details><summary><Icon name="paperclip" size={14} />작업 공간 파일 첨부</summary><label>파일을 가져올 봇<select value={attachmentBot} onChange={event => void act(() => refreshFiles(event.target.value))}><option value="">선택</option>{selected.members.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
          {attachmentBot && <><label>새 파일 업로드<input type="file" disabled={busy || attachments.length >= 5} onChange={event => { const file = event.target.files?.[0]; if (!file) return; void act(async () => { if (file.size > 20 * 1024 * 1024) throw new Error('파일은 20 MiB 이하여야 합니다.'); const response = await fetch(`/api/sessions/${attachmentBot}/files?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }); if (!response.ok) { const data = await response.json(); throw new Error(data.error || 'Upload failed'); } setAttachments(current => [...current, { sessionId: attachmentBot, path: file.name }]); await refreshFiles(attachmentBot); }); event.target.value = ''; }} /></label><ul className="product-file-picker">{files.map(file => <li key={file.path}><button type="button" disabled={attachments.length >= 5 || attachments.some(item => item.sessionId === attachmentBot && item.path === file.path)} onClick={() => setAttachments([...attachments, { sessionId: attachmentBot, path: file.path }])}>{file.path}</button></li>)}</ul></>}
          <p className="product-hint">선택한 파일만 각 수신 봇의 작업 공간에 복사됩니다. 최대 5개, 파일당 20 MiB.</p>
        </details>
        <ul className="product-list">{attachments.map((attachment, index) => <li key={`${attachment.sessionId}:${attachment.path}`}><span>{attachment.path}</span><button type="button" aria-label="첨부 제거" onClick={() => setAttachments(attachments.filter((_item, position) => position !== index))}><Icon name="close" size={13} /></button></li>)}</ul>
        <button disabled={busy || (!recipients.length && !/(?:^|\s)@(?:everyone|all)\b/i.test(content)) || !content.trim()}><Icon name="send" size={14} />선택한 봇에게 보내기</button>
      </form>
    </>}
  </section>;
}
export default CollaborationPanel;
