import type { Health } from '../../shared/types';
import type { Translate } from './shell-locale';
import { SecretsPanel } from './SecretsPanel';
import { WebLoginsPanel } from './WebLoginsPanel';

export function CredentialsPanel({ health, sessionId, onAccounts, t }: { health: Health | null; sessionId?: string; onAccounts: () => void; t: Translate }) {
  return <section className="settings-credentials" aria-label={t('계정 및 인증', 'Accounts & authentication')}>
    <h3>{t('AI 계정', 'AI accounts')}</h3>
    <div className="gk-card">
      {!health ? <p role="status">{t('상태 확인 중', 'Checking status')}</p> : health.providers.map(provider =>
        <div key={provider.id} className="settings-account-row">
          <div><strong>{provider.id === 'claude' ? 'Claude' : 'ChatGPT (Codex)'}</strong></div>
          <span className={`gk-badge ${provider.configured ? 'ok' : 'warn'}`}>{provider.configured ? t('로그인됨', 'Signed in') : t('로그인 필요', 'Sign-in needed')}</span>
          <button type="button" onClick={onAccounts}>{provider.configured ? t('관리', 'Manage') : t('로그인', 'Sign in')}</button>
        </div>)}
    </div>
    <h3>{t('웹 로그인', 'Web logins')}</h3>
    <WebLoginsPanel t={t} />
    <h3>{t('비밀값', 'Secret values')}</h3>
    <SecretsPanel sessionId={sessionId} t={t} />
  </section>;
}
