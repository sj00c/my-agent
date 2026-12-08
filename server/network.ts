import { lookup } from 'node:dns/promises';
import type { Session } from '../shared/types.js';

/**
 * Connection failures that mean "this computer is offline or just woke up", not a problem with the request: DNS
 * (EAI_AGAIN/ENOTFOUND), dropped or refused connections, unreachable networks, and the SDKs' own wording for them.
 */
const OFFLINE = /\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT\w*)\b|fetch failed|Can't reach the API server/i;
const NOTICE = '인터넷에 연결되지 않아(잠자기에서 막 깨어났거나 네트워크 없음) AI 서버에 닿지 못했습니다.';

export function isOfflineError(message: string | null | undefined): boolean {
  return !!message && OFFLINE.test(message);
}

/**
 * A plain-language version of an offline failure for the chat and run history; the matched code stays in parentheses so
 * the text is still recognized as offline. Other messages are returned unchanged.
 */
export function offlineNotice(message: string): string {
  if (message.startsWith(NOTICE)) return message;
  const code = /\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT\w*)\b/.exec(message)?.[0] ?? OFFLINE.exec(message)?.[0];
  return code ? `${NOTICE} (${code}) 연결이 돌아오면 다시 시도하세요.` : message;
}

/** The API host a provider's runner must reach; resolving it is the same DNS step that fails with EAI_AGAIN after sleep. */
const PROVIDER_HOST: Record<Session['provider'], string> = { claude: 'api.anthropic.com', codex: 'chatgpt.com' };

/** True when the provider's API host resolves within a few seconds. */
export async function providerReachable(provider: Session['provider'], timeoutMs = 5000): Promise<boolean> {
  const timer = new Promise<false>(resolve => setTimeout(resolve, timeoutMs, false).unref());
  return Promise.race([lookup(PROVIDER_HOST[provider]).then(() => true, () => false), timer]);
}
