import { watchFeatures } from './activity';
import { useEffect, useState } from 'react';
import type { Health } from '../../shared/types';
import type { ConnectorInfo } from '../../shared/connectors';
import type { WebLoginInfo } from '../../shared/credentials';
import type { DoorayStatus } from '../../shared/dooray';
import type { GoogleStatus } from '../../shared/google';
import type { PanelTarget } from './BotDetailPane';
import type { Translate } from './shell-locale';
import { SecretsPanel } from './SecretsPanel';
import { WebLoginsPanel } from './WebLoginsPanel';
import { api } from './use-session';

type Tone = 'ok' | 'warn' | '';
interface Row { id: string; name: string; badge: string; tone: Tone; note?: string; action: string; run: () => void }
interface Services { dooray: DoorayStatus; google: GoogleStatus; connectors: ConnectorInfo[]; logins: WebLoginInfo[] }

const hostOf = (value: string) => { try { return new URL(value).hostname; } catch { return ''; } };

/** One page for every credential: AI sign-ins, work services, saved web logins and secret values. Statuses only, never values. */
export function CredentialsPanel({ health, sessionId, onAccounts, onOpen, t }: { health: Health | null; sessionId?: string; onAccounts: () => void; onOpen: (target: PanelTarget) => void; t: Translate }) {
  const [services, setServices] = useState<Services | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => {
      void Promise.all([
        api<DoorayStatus>('/api/dooray/status'), api<GoogleStatus>('/api/google/status'),
        api<{ connectors: ConnectorInfo[] }>('/api/connectors'), api<{ logins: WebLoginInfo[] }>('/api/web-logins'),
      ]).then(([dooray, google, connectors, logins]) => { if (alive) { setServices({ dooray, google, connectors: connectors.connectors, logins: logins.logins }); setError(''); } })
        .catch(cause => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    };
    load();
    const stop = watchFeatures(topic => { if (topic === 'dooray' || topic === 'google' || topic === 'connectors' || topic === 'web-logins') load(); }, load);
    return () => { alive = false; stop(); };
  }, []);

  const aiRows: Row[] = (health?.providers ?? []).map(provider => ({
    id: provider.id, name: provider.id === 'claude' ? 'Claude' : 'ChatGPT (Codex)',
    badge: provider.configured ? t('로그인됨', 'Signed in') : t('로그인 필요', 'Sign-in needed'), tone: provider.configured ? 'ok' : 'warn',
    action: provider.configured ? t('관리', 'Manage') : t('로그인', 'Sign in'), run: onAccounts,
  }));

  const serviceRows: Row[] = [];
  if (services) {
    const { dooray, google, connectors, logins } = services;
    const account = dooray.account;
    const webHost = account?.webUrl ? hostOf(account.webUrl) : '';
    const doorayLogin = logins.some(login => login.origins.some(origin => { const host = hostOf(origin); return host.endsWith('dooray.com') || (webHost !== '' && host === webHost); }));
    serviceRows.push({
      id: 'dooray', name: t('두레이', 'Dooray'),
      badge: !account ? t('API 토큰 없음', 'No API token') : account.status === 'connected' ? t('API 토큰 연결됨', 'API token connected') : t('API 토큰 확인 필요', 'API token needs a check'),
      tone: account?.status === 'connected' ? 'ok' : 'warn',
      note: doorayLogin ? t('웹 로그인 저장됨', 'Web login saved') : t('웹 로그인 없음', 'No web login'),
      action: account ? t('관리', 'Manage') : t('연결', 'Connect'), run: () => onOpen({ surface: 'plugins', page: 'dooray' }),
    });
    const connected = google.accounts.filter(item => item.status === 'connected');
    const gmail = google.accounts.length === 0
      ? { badge: google.configured ? t('로그인 필요', 'Sign-in needed') : t('미연결', 'Not connected'), tone: 'warn' as Tone }
      : connected.length === google.accounts.length ? { badge: t('연결됨', 'Connected'), tone: 'ok' as Tone } : { badge: t('다시 로그인 필요', 'Sign-in needed again'), tone: 'warn' as Tone };
    serviceRows.push({
      id: 'gmail', name: 'Gmail', ...gmail, note: google.accounts.map(item => item.email).join(', ') || undefined,
      action: google.accounts.length ? t('관리', 'Manage') : t('연결', 'Connect'), run: () => onOpen({ surface: 'plugins', page: 'google' }),
    });
    for (const connector of connectors.filter(item => item.auth !== 'none' || item.secretEnv.length > 0)) {
      const state = {
        connected: [t('연결됨', 'Connected'), 'ok'], 'authorization-required': [t('로그인 필요', 'Sign-in needed'), 'warn'], error: [t('오류', 'Error'), 'warn'],
        connecting: [t('연결 중', 'Connecting'), ''], disconnected: [t('연결 안 됨', 'Not connected'), 'warn'],
      }[connector.status] as [string, Tone];
      serviceRows.push({ id: `connector:${connector.id}`, name: connector.name, badge: state[0], tone: state[1], action: t('열기', 'Open'), run: () => onOpen({ surface: 'plugins', page: 'installed' }) });
    }
  }

  const list = (rows: Row[]) => rows.map(row => <div key={row.id} className="settings-account-row">
    <div><strong>{row.name}</strong>{row.note && <small>{row.note}</small>}</div>
    <span className={`gk-badge${row.tone ? ` ${row.tone}` : ''}`}>{row.badge}</span>
    <button type="button" onClick={row.run}>{row.action}</button>
  </div>);

  return <section className="settings-credentials" aria-label={t('계정 및 인증', 'Accounts & authentication')}>
    <h3>{t('AI 계정', 'AI accounts')}</h3>
    <div className="gk-card">{!health ? <p role="status">{t('상태 확인 중', 'Checking status')}</p> : list(aiRows)}</div>
    <h3>{t('업무 서비스', 'Work services')}</h3>
    <div className="gk-card">
      {!services ? <p role="status">{error || t('상태 확인 중', 'Checking status')}</p> : list(serviceRows)}
    </div>
    {services && error && <p role="alert">{error}</p>}
    <h3>{t('웹 로그인', 'Web logins')}</h3>
    <WebLoginsPanel t={t} />
    <h3>{t('비밀값', 'Secret values')}</h3>
    <SecretsPanel sessionId={sessionId} t={t} />
  </section>;
}
