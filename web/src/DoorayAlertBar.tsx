import { useCallback, useEffect, useState } from 'react';
import type { DoorayAccountInfo, DoorayStatus } from '../../shared/dooray';
import { openActivity } from './activity';
import { api, errorMessage } from './use-session';

const SWITCHES = [
  { field: 'deliverTasks', label: '업무', hint: '배정·참조된 새 업무와 댓글, 나를 언급한 글' },
  { field: 'deliverMessenger', label: '메신저', hint: '메신저 메시지 (플러그인 → 두레이에서 범위 선택)' },
  { field: 'deliverMail', label: '메일', hint: '새 메일의 보낸 사람·제목·미리보기' },
] as const;

/**
 * Dooray alert switches in the chat header of each bot that receives Dooray work (same settings as Plugins → 두레이).
 * Off only stops pushing new items to the bot; the bot can still read tasks, messenger and mail on request.
 */
export function DoorayAlertBar({ sessionId }: { sessionId: string }) {
  const [account, setAccount] = useState<DoorayAccountInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const status = await api<DoorayStatus>('/api/dooray/status', { signal });
    setAccount(status.account);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => undefined);
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'dooray') void refresh().catch(() => undefined); } catch { /* ignore malformed events */ }
    });
    return () => { controller.abort(); activity.close(); };
  }, [refresh]);
  if (!account) return null;
  // Each bot shows the switches for what it receives: mail may go to its own bot.
  const mailBot = account.mailRouteSessionId ?? account.routeSessionId;
  const switches = SWITCHES.filter(item => (item.field === 'deliverMail' ? mailBot : account.routeSessionId) === sessionId);
  if (!switches.length) return null;
  const toggle = async (field: (typeof SWITCHES)[number]['field']) => {
    setBusy(true); setError('');
    try {
      const status = await api<DoorayStatus>('/api/dooray/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: !account[field] }) });
      setAccount(status.account);
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  return <div className="dooray-alert-bar" role="group" aria-label="두레이 알림">
    <span className="dooray-alert-title">두레이 알림</span>
    {switches.map(item => <button key={item.field} type="button" role="switch" aria-checked={account[item.field]} disabled={busy} onClick={() => void toggle(item.field)}
      title={`${item.hint} · ${account[item.field] ? '끄면 봇에게 보내지 않습니다(봇이 직접 읽는 건 계속 됨)' : '켜면 지금부터 오는 것만 봇에게 보냅니다'}`}>
      <i aria-hidden="true" />{item.label}
    </button>)}
    {error && <small role="alert">{error}</small>}
  </div>;
}
