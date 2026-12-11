import { useState } from 'react';
import type { Provider } from '../../shared/types';
import { api, errorMessage } from './use-session';

const NAMES: Record<Provider, string> = { claude: 'Claude', codex: 'Codex' };

/** Moves the mail-request bot to the other provider. Never automatic: the user decides, since the conversation context starts over. */
export function InboxProviderSwitch({ provider, disabled, onDone, onError }: { provider: Provider; disabled?: boolean; onDone(): void; onError?(message: string): void }) {
  const [busy, setBusy] = useState(false);
  const target: Provider = provider === 'claude' ? 'codex' : 'claude';
  const run = async () => {
    if (!window.confirm(`받은 요청 봇을 ${NAMES[target]}로 바꿉니다.\n- 지금까지의 모델 대화 맥락은 이어지지 않습니다 (대화 기록은 남음)\n- 일하는 중이거나 대기 중인 작업이 있으면 바꿀 수 없습니다`)) return;
    setBusy(true);
    try { await api('/api/product/inbox/provider', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: target }) }); onDone(); }
    catch (cause) { onError?.(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  return <button type="button" disabled={busy || disabled} onClick={() => void run()} title={`받은 요청 봇 사용 모델을 ${NAMES[target]}로 전환`}>받은 요청 봇을 {NAMES[target]}로 전환</button>;
}
