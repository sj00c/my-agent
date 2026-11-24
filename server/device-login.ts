// OAuth 2.0 device authorization grant (RFC 8628) for catalog recipes with a `device` client, e.g. GitHub: the user
// types a short code on the provider's own page, this server polls for the token in the background, and the token
// goes straight into the connector's stored headers. A public client (no secret, no callback), so nothing has to be
// registered by the user. The token never leaves the server; the browser only sees the code and the status.
import { randomBytes } from 'node:crypto';
import type { ConnectorDeviceClient, DeviceLoginStart, DeviceLoginStatus } from '../shared/connectors.js';
import { FeatureError } from './feature-context.js';

interface Flow {
  key: string;
  deviceCode: string;
  interval: number;
  expires: number;
  status: DeviceLoginStatus['status'];
  token?: string;
  message?: string;
  timer?: ReturnType<typeof setTimeout>;
}

export interface DeviceLogins {
  /** Asks the provider for a user code and starts polling; `key` binds the flow to one catalog recipe. */
  start(client: ConnectorDeviceClient, key: string): Promise<DeviceLoginStart>;
  status(flowId: string): DeviceLoginStatus;
  /** The token of an approved flow for the same recipe, consumed once. */
  take(flowId: string, key: string): string;
  cancel(flowId: string): void;
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const headers = { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'My-bot' };
/** Plain-language results for RFC 8628 error codes; anything else is shown as the provider sent it. */
const finalErrors: Record<string, [DeviceLoginStatus['status'], string]> = {
  expired_token: ['expired', '코드가 만료되었습니다. 다시 시작하세요.'],
  access_denied: ['denied', '로그인 화면에서 취소했습니다.'],
  incorrect_client_credentials: ['error', 'My-bot의 로그인 설정이 잘못되었습니다.'],
  device_flow_disabled: ['error', '이 로그인 방식이 꺼져 있습니다.'],
};

export function deviceLogins(fetchImpl: typeof fetch = fetch): DeviceLogins {
  const flows = new Map<string, Flow>();
  const finish = (flowId: string, flow: Flow, status: DeviceLoginStatus['status'], message?: string) => {
    clearTimeout(flow.timer);
    flow.status = status; flow.message = message;
    // Finished flows are kept briefly so the UI can read the outcome, then dropped with any unclaimed token.
    flow.timer = setTimeout(() => flows.delete(flowId), 5 * 60_000);
    flow.timer.unref?.();
  };
  const poll = (flowId: string, client: ConnectorDeviceClient) => {
    const flow = flows.get(flowId);
    if (!flow || flow.status !== 'pending') return;
    if (Date.now() >= flow.expires) { finish(flowId, flow, 'expired', finalErrors.expired_token[1]); return; }
    flow.timer = setTimeout(() => void (async () => {
      let body: Record<string, unknown>;
      try {
        const response = await fetchImpl(client.tokenUrl, { method: 'POST', headers, body: form({ client_id: client.clientId, device_code: flow.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
        body = await response.json() as Record<string, unknown>;
      } catch { poll(flowId, client); return; } // Network hiccup: keep waiting until the code expires.
      if (flows.get(flowId) !== flow || flow.status !== 'pending') return;
      if (typeof body.access_token === 'string' && body.access_token) { flow.token = body.access_token; finish(flowId, flow, 'authorized'); return; }
      const error = typeof body.error === 'string' ? body.error : 'unknown';
      // RFC 8628 §3.5: slow down by 5 s; GitHub also sends the new minimum interval.
      if (error === 'slow_down') flow.interval = typeof body.interval === 'number' && body.interval > 0 ? body.interval : flow.interval + 5;
      if (error === 'authorization_pending' || error === 'slow_down') { poll(flowId, client); return; }
      const [status, message] = finalErrors[error] ?? ['error', typeof body.error_description === 'string' ? body.error_description.slice(0, 300) : `로그인에 실패했습니다 (${error.slice(0, 60)}).`];
      finish(flowId, flow, status, message);
    })(), flow.interval * 1000);
    flow.timer.unref?.();
  };
  return {
    async start(client, key) {
      let body: Record<string, unknown>;
      try {
        const response = await fetchImpl(client.codeUrl, { method: 'POST', headers, body: form({ client_id: client.clientId, scope: client.scope }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
        body = await response.json() as Record<string, unknown>;
      } catch { throw new FeatureError(502, '로그인 서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.'); }
      const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, expires_in: expiresIn, interval } = body;
      if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verificationUri !== 'string' || !/^https:\/\//.test(verificationUri)) {
        const error = typeof body.error === 'string' ? body.error : '';
        throw new FeatureError(502, finalErrors[error]?.[1] ?? '로그인 코드를 받지 못했습니다. 잠시 후 다시 시도하세요.');
      }
      const flowId = randomBytes(24).toString('base64url');
      const expires = Date.now() + (typeof expiresIn === 'number' ? expiresIn : 900) * 1000;
      flows.set(flowId, { key, deviceCode, interval: typeof interval === 'number' && interval > 0 ? interval : 5, expires, status: 'pending' });
      poll(flowId, client);
      return { flowId, userCode, verificationUri, expiresAt: new Date(expires).toISOString() };
    },
    status(flowId) {
      const flow = flows.get(flowId);
      if (!flow) return { status: 'expired', message: '로그인 시도가 끝났습니다. 다시 시작하세요.' };
      return { status: flow.status, ...(flow.message ? { message: flow.message } : {}) };
    },
    take(flowId, key) {
      const flow = flows.get(flowId);
      if (!flow || flow.key !== key || flow.status !== 'authorized' || !flow.token) throw new FeatureError(409, '로그인이 아직 끝나지 않았거나 만료되었습니다. 다시 시작하세요.');
      const token = flow.token;
      clearTimeout(flow.timer);
      flows.delete(flowId);
      return token;
    },
    cancel(flowId) {
      const flow = flows.get(flowId);
      if (flow) { clearTimeout(flow.timer); flows.delete(flowId); }
    },
  };
}
