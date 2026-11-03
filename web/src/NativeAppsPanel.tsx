import { openActivity } from './activity';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from './Icon';
import type { NativeAppControl, NativeAppDecision, NativeAppEntry, NativeAppsStatus, NativePermissionKind } from '../../shared/native-apps';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './native-apps-panel.css';

const korean: Translate = ko => ko;
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Re-runs `load` whenever the server announces a native-apps change. */
function useNativeAppsEvents(load: () => void) {
  useEffect(() => {
    const events = openActivity();
    const listener = (event: MessageEvent) => {
      try { if (JSON.parse(event.data).topic === 'native-apps') load(); } catch { /* Ignore unrelated frames. */ }
    };
    events.addEventListener('feature', listener);
    return () => events.close();
  }, [load]);
}

function ControlBanner({ control, onStop, busy, t }: { control: NativeAppControl; onStop(revoke: boolean): void; busy: boolean; t: Translate }) {
  return <div className="native-control" role="status">
    <span className={`native-control-dot${control.busy ? ' active' : ''}`} aria-hidden />
    <span><strong>{control.name}</strong> {t('제어 중', 'under control')} · {control.sessionTitle || t('이름 없는 봇', 'Untitled bot')} · {t('최근 동작', 'last')}: {control.lastAction}</span>
    <button disabled={busy} onClick={() => onStop(false)}><Icon name="debug-stop" size={13} />{t('중지', 'Stop')}</button>
    <button disabled={busy} className="danger" onClick={() => onStop(true)}><Icon name="shield" size={13} />{t('접근 취소', 'Revoke')}</button>
  </div>;
}

/** App-wide active-control indicator with immediate Stop/Revoke; renders nothing while idle. */
export function NativeAppsIndicator({ t = korean }: { t?: Translate }) {
  const [control, setControl] = useState<NativeAppControl | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api<{ control: NativeAppControl | null }>('/api/native-apps/control').then(value => setControl(value.control)).catch(() => undefined); }, []);
  useEffect(load, [load]);
  useNativeAppsEvents(load);
  if (!control) return null;
  const stop = (revoke: boolean) => {
    setBusy(true);
    void api('/api/native-apps/stop', json('POST', { revoke })).catch(() => undefined).finally(() => { setBusy(false); load(); });
  };
  return <div className="gk native-indicator"><ControlBanner control={control} onStop={stop} busy={busy} t={t} /></div>;
}

const decisionLabel = (decision: NativeAppDecision, t: Translate) => decision === 'allow' ? t('허용', 'Allow') : decision === 'refuse' ? t('거부', 'Refuse') : t('매번 묻기', 'Ask');

export function NativeAppsPanel({ sessionId, t = korean }: { sessionId: string | null; t?: Translate }) {
  const [status, setStatus] = useState<NativeAppsStatus | null>(null);
  const [apps, setApps] = useState<NativeAppEntry[] | null>(null);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const query = sessionId ? `sessionId=${encodeURIComponent(sessionId)}` : '';
  const load = useCallback(() => {
    if (!query) return;
    void api<NativeAppsStatus>(`/api/native-apps/status?${query}`).then(value => { setStatus(value); setError(''); }).catch(cause => setError(errorMessage(cause)));
  }, [query]);
  useEffect(() => { setStatus(null); setApps(null); load(); }, [load]);
  useNativeAppsEvents(load);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await work(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); load(); }
  };
  const loadApps = () => run(async () => { setApps((await api<{ apps: NativeAppEntry[] }>(`/api/native-apps/apps?${query}`)).apps); });
  const decide = (bundleId: string, name: string, decision: NativeAppDecision) => run(async () => {
    await api('/api/native-apps/grants', json('PUT', { sessionId, bundleId, name, decision }));
    setApps(current => current?.map(item => item.bundleId.toLowerCase() === bundleId.toLowerCase() ? { ...item, decision } : item) ?? null);
  });
  const permission = (kind: NativePermissionKind, action: 'request' | 'open') => run(() => api(`/api/native-apps/permissions/${action}`, json('POST', { kind })));
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (apps ?? []).filter(item => !needle || item.name.toLowerCase().includes(needle) || item.bundleId.toLowerCase().includes(needle)).slice(0, 200);
  }, [apps, filter]);

  if (!sessionId) return <div className="native-apps-empty"><Icon name="app-window" size={28} /><p>{t('봇을 선택하면 이 Mac의 앱 제어를 설정할 수 있습니다.', 'Select a bot to configure Mac app control.')}</p></div>;
  const helper = status?.helper, granted = status?.permissions;
  const permissionRow = (kind: NativePermissionKind, label: string, purpose: string) => {
    const ok = kind === 'accessibility' ? granted?.accessibility : granted?.screenRecording;
    return <li key={kind}>
      <span className={`native-badge${ok ? ' ok' : ''}`}>{ok ? t('허용됨', 'Granted') : t('필요', 'Required')}</span>
      <span className="native-permission-text"><strong>{label}</strong><small>{purpose}</small></span>
      {!ok && <button disabled={busy || !granted} onClick={() => void permission(kind, 'request')}>{t('권한 요청', 'Request')}</button>}
      <button disabled={busy} onClick={() => void permission(kind, 'open')}><Icon name="settings-gear" size={13} />{t('설정 열기', 'Open Settings')}</button>
    </li>;
  };
  return <section className="native-apps-panel" aria-label={t('이 Mac — 앱', 'This Mac — Apps')}>
    <header className="native-apps-heading"><Icon name="app-window" size={18} /><h2>{t('이 Mac — 앱', 'This Mac — Apps')}</h2>
      <span>{helper?.state === 'running' ? t('도우미 실행 중', 'Helper running') : helper?.state === 'missing' ? t('도우미 없음', 'Helper missing') : helper?.state === 'unsupported' ? t('macOS 전용', 'macOS only') : t('대기', 'Idle')}</span></header>
    <p className="native-hint">{t('봇은 한 번에 하나의 앱만 조작합니다. 전체 화면 제어는 제공하지 않습니다. 모든 조작은 승인 요청을 거치며, 터미널·스크립트 도구·비밀번호 관리자·시스템 설정·My-bot 자체는 항상 차단됩니다.',
      'Bots drive one app at a time; full-screen control is not available. Every action is approval-gated; terminals, script tools, password managers, System Settings and My-bot itself are always blocked.')}</p>
    {error && <div className="native-error" role="alert"><Icon name="warning" size={15} /><span>{error}</span></div>}
    {status?.control && <ControlBanner control={status.control} busy={busy} t={t} onStop={revoke => void run(() => api('/api/native-apps/stop', json('POST', { revoke })))} />}

    {helper?.state === 'missing' && <div className="native-card"><strong>{t('도우미가 빌드되지 않았습니다', 'Helper is not built')}</strong>
      <p className="native-hint">{t('프로젝트 폴더에서 다음 명령을 실행한 뒤 다시 확인하세요:', 'Run this in the project folder, then check again:')}</p><code>{helper.buildCommand}</code></div>}
    {helper?.state === 'failed' && helper.detail && <p className="native-hint">{t('도우미 오류', 'Helper error')}: {helper.detail}</p>}

    {helper && helper.state !== 'missing' && helper.state !== 'unsupported' && <div className="native-card">
      <div className="native-card-title"><Icon name="shield-check" size={15} /><strong>{t('macOS 권한', 'macOS permissions')}</strong>
        <button disabled={busy} onClick={() => void run(() => api('/api/native-apps/helper/restart', json('POST', {})))}><Icon name="refresh" size={13} />{t('다시 확인', 'Re-check')}</button></div>
      <ul className="native-permissions">
        {permissionRow('accessibility', t('손쉬운 사용', 'Accessibility'), t('클릭·입력·앱 요소 읽기', 'Clicks, typing, reading app elements'))}
        {permissionRow('screenRecording', t('화면 기록', 'Screen Recording'), t('대상 앱 창 하나만 캡처', 'Captures only the target app window'))}
      </ul>
      <p className="native-hint">{granted?.attribution === 'inherited'
        ? t('권한이 이 도우미를 실행한 앱(터미널/My-bot)에 귀속됩니다.', 'Permissions are attributed to the app that launched the helper (Terminal/My-bot).')
        : t('권한은 "My-bot Computer Use" 항목에 부여됩니다. 화면 기록을 허용한 뒤에는 "다시 확인"을 누르세요. 도우미를 새로 빌드하면 macOS가 다른 앱으로 인식하므로 다시 허용해야 합니다.',
          'Grant permissions to "My-bot Computer Use". After allowing Screen Recording, press Re-check. A rebuilt helper must be granted again.')}</p>
    </div>}

    <div className="native-card">
      <div className="native-card-title"><Icon name="person" size={15} /><strong>{t('이 봇의 앱 접근', 'App access for this bot')}</strong></div>
      {status?.grants.length ? <ul className="native-grants">{status.grants.map(grant => <li key={grant.bundleId}>
        <span className="native-app-name"><strong>{grant.name}</strong><small>{grant.bundleId}</small></span>
        <select aria-label={`${grant.name} ${t('접근 설정', 'access')}`} disabled={busy} value={grant.decision} onChange={event => void decide(grant.bundleId, grant.name, event.target.value as NativeAppDecision)}>
          {(['allow', 'ask', 'refuse'] as const).map(value => <option key={value} value={value}>{decisionLabel(value, t)}</option>)}
        </select>
      </li>)}</ul> : <p className="native-hint">{t('저장된 앱 권한이 없습니다. 봇이 앱을 처음 사용할 때마다 승인을 요청합니다.', 'No saved app grants. The bot asks each time it starts using an app.')}</p>}
      <label className="native-check"><input type="checkbox" disabled={busy || !status} checked={!!status?.saveScreenshots}
        onChange={event => void run(() => api('/api/native-apps/settings', json('PUT', { sessionId, saveScreenshots: event.target.checked })))} />{t('앱 스크린샷을 작업 공간 파일로 저장', 'Save app screenshots to workspace files')}</label>
    </div>

    <div className="native-card">
      <div className="native-card-title"><Icon name="app-window" size={15} /><strong>{t('앱 목록', 'Apps')}</strong>
        <button disabled={busy || !helper || helper.state === 'missing' || helper.state === 'unsupported'} onClick={() => void loadApps()}><Icon name="refresh" size={13} />{apps ? t('새로고침', 'Refresh') : t('불러오기', 'Load')}</button></div>
      {apps && <>
        <input type="search" value={filter} placeholder={t('앱 이름 또는 번들 ID 검색', 'Search name or bundle ID')} onChange={event => setFilter(event.target.value)} />
        <ul className="native-apps-list">{visible.map(item => <li key={item.bundleId}>
          <span className="native-app-name"><strong>{item.name}</strong><small>{item.bundleId}{item.running ? ` · ${t('실행 중', 'running')}` : ''}</small></span>
          {item.blocked ? <span className="native-badge blocked">{t('차단', 'Blocked')}: {item.blocked}</span>
            : <select aria-label={`${item.name} ${t('접근 설정', 'access')}`} disabled={busy} value={item.decision} onChange={event => void decide(item.bundleId, item.name, event.target.value as NativeAppDecision)}>
              {(['allow', 'ask', 'refuse'] as const).map(value => <option key={value} value={value}>{decisionLabel(value, t)}</option>)}
            </select>}
        </li>)}</ul>
      </>}
    </div>
  </section>;
}
export default NativeAppsPanel;
