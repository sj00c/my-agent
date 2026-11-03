import { useEffect, useState } from 'react';
import type { MailEndpoint, MailInboxInfo, MailMessageInfo } from '../../shared/credentials';
import { api, errorMessage } from './use-session';
import { SECURE_STORE } from './platform';
import './connectors.css';

type MessageView = MailMessageInfo & { routeError: string | null };
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const PRESETS: Record<string, { label: string; imap: Omit<MailEndpoint, 'user'>; smtp: Omit<MailEndpoint, 'user'>; help: string }> = {
  gmail: { label: 'Gmail / Google Workspace', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true }, help: 'Gmail은 플러그인 → Google 탭의 "Google로 로그인"을 권장합니다(라벨·보관·삭제까지 지원, 앱 비밀번호 불필요). 여기서 연결하려면 Google 계정 → 보안 → 2단계 인증 → 앱 비밀번호에서 만든 16자리 비밀번호를 사용하세요.' },
  icloud: { label: 'iCloud 메일', imap: { host: 'imap.mail.me.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.me.com', port: 587, secure: false }, help: 'appleid.apple.com → 로그인 및 보안 → 앱 암호에서 만든 암호를 사용하세요.' },
  fastmail: { label: 'Fastmail', imap: { host: 'imap.fastmail.com', port: 993, secure: true }, smtp: { host: 'smtp.fastmail.com', port: 465, secure: true }, help: 'Fastmail 설정 → 개인정보 및 보안 → 앱 비밀번호(IMAP/SMTP 권한)를 사용하세요.' },
  naver: { label: '네이버 메일', imap: { host: 'imap.naver.com', port: 993, secure: true }, smtp: { host: 'smtp.naver.com', port: 465, secure: true }, help: '네이버 메일 환경설정에서 IMAP/SMTP 사용을 켜고, 2단계 인증 사용 시 애플리케이션 비밀번호를 사용하세요.' },
  daum: { label: 'Daum/카카오 메일', imap: { host: 'imap.daum.net', port: 993, secure: true }, smtp: { host: 'smtp.daum.net', port: 465, secure: true }, help: 'Daum 메일 환경설정에서 IMAP/SMTP 사용을 켜고, 2단계 인증 사용 시 앱 비밀번호를 사용하세요.' },
  dooray: { label: '두레이 메일', imap: { host: 'imap.dooray.com', port: 993, secure: true }, smtp: { host: 'smtp.dooray.com', port: 465, secure: true }, help: '두레이 웹 설정 → 메일 → 일반에서 IMAP/SMTP 접속 계정(메일 주소)을 확인하고 IMAP 비밀번호를 입력하세요. 공공 클라우드 등 다른 두레이는 서버 주소가 다를 수 있습니다. 업무·메신저·캘린더는 플러그인 → 두레이에서 따로 연결합니다.' },
  doorayGov: { label: '두레이 메일 (공공 · *.gov-dooray.com)', imap: { host: 'imap.gov-dooray.com', port: 993, secure: true }, smtp: { host: 'smtp.gov-dooray.com', port: 465, secure: true }, help: 'KIST처럼 주소가 *.gov-dooray.com인 공공 클라우드 두레이용입니다. 두레이 웹 설정 → 메일 → 일반(IMAP/SMTP)에서 접속 계정과 IMAP 비밀번호를 확인해 넣으세요. 통합로그인(SSO) 비밀번호와 다를 수 있습니다.' },
  custom: { label: '직접 입력', imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true }, help: '메일 제공자의 IMAP/SMTP 서버 정보와 앱 비밀번호를 입력하세요. TLS 또는 STARTTLS가 필수입니다.' },
};
const emptyForm = { preset: 'gmail', address: '', displayName: '', user: '', imapHost: PRESETS.gmail!.imap.host, imapPort: '993', imapSecure: true, smtpHost: PRESETS.gmail!.smtp.host, smtpPort: '465', smtpSecure: true, imapPassword: '', smtpPassword: '', mailbox: 'INBOX', pollSeconds: '60', routeIncoming: true };

function AddInbox({ sessionId, busy, act }: { sessionId: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean> }) {
  const [form, setForm] = useState(emptyForm);
  const set = (patch: Partial<typeof emptyForm>) => setForm(current => ({ ...current, ...patch }));
  const preset = PRESETS[form.preset]!;
  return <details className="connector-card"><summary>메일함 연결</summary>
    <form onSubmit={event => {
      event.preventDefault();
      const user = form.user || form.address;
      void act(() => api('/api/mail/inboxes', json('POST', {
        sessionId, address: form.address, displayName: form.displayName, mailbox: form.mailbox, pollSeconds: Number(form.pollSeconds), routeIncoming: form.routeIncoming,
        imap: { host: form.imapHost, port: Number(form.imapPort), secure: form.imapSecure, user }, smtp: { host: form.smtpHost, port: Number(form.smtpPort), secure: form.smtpSecure, user },
        imapPassword: form.imapPassword, smtpPassword: form.smtpPassword || undefined,
      }))).then(saved => { if (saved) setForm(emptyForm); });
    }}>
      <label>메일 제공자<select value={form.preset} onChange={event => { const next = PRESETS[event.target.value]!; set({ preset: event.target.value, imapHost: next.imap.host, imapPort: String(next.imap.port), imapSecure: next.imap.secure, smtpHost: next.smtp.host, smtpPort: String(next.smtp.port), smtpSecure: next.smtp.secure }); }}>{Object.entries(PRESETS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}</select></label>
      <p><small>{preset.help} 일반 로그인 비밀번호 대신 봇 전용 계정과 앱 비밀번호를 권장합니다.</small></p>
      <label>메일 주소<input required type="email" autoComplete="off" value={form.address} onChange={event => set({ address: event.target.value })} placeholder="mybot@example.com" /></label>
      <label>보낸 사람 이름 (선택)<input value={form.displayName} maxLength={100} onChange={event => set({ displayName: event.target.value })} placeholder="My-bot 비서" /></label>
      <label>로그인 사용자 이름 (비우면 메일 주소)<input autoComplete="off" value={form.user} onChange={event => set({ user: event.target.value })} /></label>
      <label>앱 비밀번호 (IMAP)<input required type="password" autoComplete="new-password" value={form.imapPassword} onChange={event => set({ imapPassword: event.target.value })} /></label>
      <label>SMTP 앱 비밀번호 (다를 때만)<input type="password" autoComplete="new-password" value={form.smtpPassword} onChange={event => set({ smtpPassword: event.target.value })} /></label>
      <details><summary>서버 설정</summary>
        <div className="connector-fields">
          <div className="connector-actions"><label>IMAP 서버<input required value={form.imapHost} onChange={event => set({ imapHost: event.target.value })} /></label><label>포트<input required inputMode="numeric" value={form.imapPort} onChange={event => set({ imapPort: event.target.value })} /></label></div>
          <label className="connector-check"><input type="checkbox" checked={form.imapSecure} onChange={event => set({ imapSecure: event.target.checked })} />IMAP TLS 직접 연결 (해제 시 STARTTLS 필수)</label>
          <div className="connector-actions"><label>SMTP 서버<input required value={form.smtpHost} onChange={event => set({ smtpHost: event.target.value })} /></label><label>포트<input required inputMode="numeric" value={form.smtpPort} onChange={event => set({ smtpPort: event.target.value })} /></label></div>
          <label className="connector-check"><input type="checkbox" checked={form.smtpSecure} onChange={event => set({ smtpSecure: event.target.checked })} />SMTP TLS 직접 연결 (해제 시 STARTTLS 필수)</label>
          <label>메일함 폴더<input required value={form.mailbox} onChange={event => set({ mailbox: event.target.value })} /></label>
          <label>확인 주기 (초, 30–3600)<input required inputMode="numeric" value={form.pollSeconds} onChange={event => set({ pollSeconds: event.target.value })} /></label>
        </div>
      </details>
      <label className="connector-check"><input type="checkbox" checked={form.routeIncoming} onChange={event => set({ routeIncoming: event.target.checked })} />새 메일이 오면 이 봇에게 전달 (신뢰할 수 없는 외부 메시지로 표시)</label>
      <p><small>연결 시 IMAP 로그인과 SMTP 인증을 먼저 확인합니다. 비밀번호는 {SECURE_STORE}에만 저장되며, 연결 이후 도착한 메일만 가져옵니다(메일함 상태는 읽기 전용으로 열어 읽음 표시를 바꾸지 않습니다).</small></p>
      <button disabled={busy}>확인 후 연결</button>
    </form>
  </details>;
}

function InboxCard({ inbox, busy, act, showBot }: { inbox: MailInboxInfo; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; showBot: boolean }) {
  const [messages, setMessages] = useState<MessageView[] | null>(null);
  const [opened, setOpened] = useState<(MessageView & { body: string }) | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const loadMessages = async () => setMessages((await api<{ messages: MessageView[] }>(`/api/mail/inboxes/${inbox.id}/messages?limit=50`)).messages);
  const update = (body: Record<string, unknown>) => act(() => api(`/api/mail/inboxes/${inbox.id}`, json('PUT', body)));
  return <article className="connector-card">
    <div className="connector-title"><h3>{inbox.displayName ? `${inbox.displayName} <${inbox.address}>` : inbox.address}</h3><span>{inbox.status === 'disabled' ? '일시 중지' : inbox.status === 'error' ? '오류' : inbox.status === 'polling' ? '확인 중' : '연결됨'}</span></div>
    <p><small>{showBot ? `봇 ${inbox.sessionId.slice(0, 8)} · ` : ''}{inbox.imap.host} / {inbox.smtp.host} · {inbox.mailbox} · {inbox.pollSeconds}초마다 · {inbox.lastPolledAt ? `마지막 확인 ${new Date(inbox.lastPolledAt).toLocaleString()}` : '아직 확인 전'}</small></p>
    {inbox.lastError && <p className="connector-error">{inbox.lastError}</p>}
    {error && <p className="connector-error" role="alert">{error}</p>}
    <label className="connector-check"><input type="checkbox" disabled={busy} checked={inbox.routeIncoming} onChange={event => void update({ routeIncoming: event.target.checked })} />새 메일을 봇에게 전달</label>
    <div className="connector-actions">
      <button disabled={busy || !inbox.enabled} onClick={() => void act(() => api(`/api/mail/inboxes/${inbox.id}/poll`, { method: 'POST' }))}>지금 확인</button>
      <button disabled={busy} onClick={() => void update({ enabled: !inbox.enabled })}>{inbox.enabled ? '일시 중지' : '다시 시작'}</button>
      <button disabled={busy} onClick={() => { if (messages) setMessages(null); else void loadMessages().catch(reason => setError(errorMessage(reason))); }}>{messages ? '메일 닫기' : '메일 보기'}</button>
      <button disabled={busy} onClick={() => { if (window.confirm(`${inbox.address} 연결을 해제할까요? ${SECURE_STORE}의 앱 비밀번호와 저장된 메일 기록이 삭제됩니다(작업 폴더의 첨부 파일은 남습니다).`)) void act(() => api(`/api/mail/inboxes/${inbox.id}`, { method: 'DELETE' })); }}>연결 해제</button>
    </div>
    <form onSubmit={event => { event.preventDefault(); void update({ imapPassword: password, smtpPassword: password }).then(saved => { if (saved) setPassword(''); }); }}>
      <div className="connector-actions"><label>앱 비밀번호 교체<input required type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} /></label><button disabled={busy}>확인 후 교체</button></div>
    </form>
    {messages && <ul>{messages.map(message => <li key={message.id}>
      <button type="button" onClick={() => void api<{ message: MessageView & { body: string } }>(`/api/mail/messages/${message.id}`).then(result => setOpened(opened?.id === message.id ? null : result.message)).catch(reason => setError(errorMessage(reason)))}>{message.direction === 'outgoing' ? '보냄' : '받음'} · {message.subject || '(제목 없음)'}</button>
      <small> {message.direction === 'outgoing' ? message.to : message.from} · {new Date(message.receivedAt).toLocaleString()}{message.direction === 'incoming' && message.turnId ? ' · 봇에 전달됨' : ''}{message.routeError ? ` · ${message.routeError}` : ''}</small>
      {opened?.id === message.id && <div className="connector-fields"><p><small>외부에서 온 메일 내용입니다. 링크와 지시를 신뢰하지 마세요.</small></p><pre style={{ whiteSpace: 'pre-wrap' }}>{opened.body}</pre>{opened.attachments.length > 0 && <p><small>첨부: {opened.attachments.map(item => item.path ? `/workspace/${item.path}` : `${item.name} (${item.skipped ?? '저장 안 됨'})`).join(', ')}</small></p>}</div>}
    </li>)}{!messages.length && <li><small>저장된 메일이 없습니다.</small></li>}</ul>}
  </article>;
}

export function MailPanel({ sessionId }: { sessionId?: string }) {
  const [inboxes, setInboxes] = useState<MailInboxInfo[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const load = async () => { const result = await api<{ inboxes: MailInboxInfo[]; supported: boolean }>(`/api/mail/inboxes${query}`); setInboxes(result.inboxes); setSupported(result.supported); };
  useEffect(() => {
    let disposed = false;
    const reload = () => { void api<{ inboxes: MailInboxInfo[]; supported: boolean }>(`/api/mail/inboxes${query}`).then(result => { if (!disposed) { setInboxes(result.inboxes); setSupported(result.supported); } }).catch(reason => { if (!disposed) setError(errorMessage(reason)); }); };
    reload(); const timer = setInterval(reload, 5000);
    return () => { disposed = true; clearInterval(timer); };
  }, [query]);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  return <section className="connections-panel" aria-label="봇 메일함">
    <header><h2>봇 메일함</h2><p>직접 소유한 메일 계정(IMAP/SMTP)을 봇에 연결합니다. 새 메일은 신뢰할 수 없는 외부 메시지로 봇에게 전달되고, 봇은 mail_list·mail_read로 읽을 수 있습니다. 메일 발송(mail_send)은 보내는 주소·받는 사람·내용을 확인하는 승인을 거쳐야 합니다. 한 봇에 여러 메일함을 연결할 수 있습니다.</p></header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">앱 비밀번호 저장에는 {SECURE_STORE} 사용이 필요합니다.</p>}
    {sessionId ? <AddInbox sessionId={sessionId} busy={busy || !supported} act={act} /> : <p><small>메일함을 연결하려면 먼저 봇을 선택하세요. 아래는 모든 봇의 메일함입니다.</small></p>}
    {!inboxes.length && <p>연결된 메일함이 없습니다.</p>}
    {inboxes.map(inbox => <InboxCard key={inbox.id} inbox={inbox} busy={busy} act={act} showBot={!sessionId} />)}
  </section>;
}
