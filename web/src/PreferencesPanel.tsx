import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import { defaultPreferences, type Preferences } from '../../shared/preferences';
import type { DesktopNativeStatus, NotificationPermission, ScreenPermission } from '../../shared/desktop';
import { isWindows } from './platform';
import { InitiativeSettings } from './InitiativeCards';
import { api, errorMessage } from './use-session';
import './native-features.css';

const notificationPermissionLabels: Record<NotificationPermission, [string, string]> = {
  granted: ['Allowed', '허용됨'], denied: ['Denied (change in System Settings)', '거부됨 (시스템 설정에서 변경)'], 'not-determined': ['Not asked yet', '아직 묻지 않음'],
  provisional: ['Delivered quietly (provisional)', '조용히 전달 (임시 허용)'], unsupported: ['Not supported on this OS', '이 OS 미지원'],
  unknown: ['Unknown', '확인 불가'],
};
const screenPermissionLabels: Record<ScreenPermission, [string, string]> = {
  granted: ['Allowed', '허용됨'], denied: ['Denied (change in System Settings)', '거부됨 (시스템 설정에서 변경)'], 'not-determined': ['Asked on first capture', '처음 캡처할 때 요청'],
  restricted: ['Restricted by system policy', '시스템 정책으로 제한됨'], unsupported: ['Not supported on this OS', '이 OS 미지원'], unknown: ['Unknown', '확인 불가'],
};

export type PreferencesSection = 'general' | 'notifications';
/** One Settings page worth of preferences; every page saves the whole preference document. */
export function PreferencesPanel({ section }: { section: PreferencesSection }) {
  const [preferences, setPreferences] = useState<Preferences>(structuredClone(defaultPreferences));
  const [loaded, setLoaded] = useState(false);
  const [native, setNative] = useState<DesktopNativeStatus | null>(null);
  const [error, setError] = useState('');
  const [saveState, setSaveState] = useState<'initial' | 'changed' | 'saved'>('initial');
  const [busy, setBusy] = useState(false);
  const label = (en: string, korean: string) => preferences.locale === 'ko' ? korean : en;
  const nativeAction = async (action: () => Promise<DesktopNativeStatus | void>) => {
    setError('');
    try { const status = await action(); if (status) setNative(status); } catch (cause) { setError(errorMessage(cause)); }
  };
  useEffect(() => {
    let live = true;
    void Promise.all([api<Preferences>('/api/preferences'), window.agentDeskDesktop?.nativeStatus()])
      .then(([p, desktop]) => {
        if (!live) return;
        setPreferences(p);
        setNative(desktop ?? null);
        setLoaded(true);
      }).catch(cause => { if (live) setError(errorMessage(cause)); });
    return () => { live = false; };
  }, []);
  const change = (next: Preferences) => { setPreferences(next); setSaveState('changed'); };
  const save = async () => {
    setBusy(true); setError('');
    try {
      const result = await api<Preferences>('/api/preferences', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preferences) });
      setPreferences(result);
      window.dispatchEvent(new CustomEvent('my-bot:preferences', { detail: result }));
      if (window.agentDeskDesktop) setNative(await window.agentDeskDesktop.refreshPreferences());
      setSaveState('saved');
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  return <section className="native-panel" aria-label={label('Preferences', '환경설정')}>
    {error && <p className="native-error" role="alert">{error}</p>}
    {!loaded ? <p>{label('Loading…', '불러오는 중…')}</p> : <form onSubmit={event => { event.preventDefault(); void save(); }}>
      {section === 'general' && <>
      <fieldset disabled={busy}><legend>{label('Appearance & language', '화면·언어')}</legend>
        <label>{label('Theme', '테마')}<select value={preferences.theme} onChange={event => change({ ...preferences, theme: event.target.value as Preferences['theme'] })}><option value="system">{label('System', '시스템')}</option><option value="light">{label('Light', '라이트')}</option><option value="dark">{label('Dark', '다크')}</option></select></label>
        <label>{label('Language', '언어')}<select value={preferences.locale} onChange={event => change({ ...preferences, locale: event.target.value as Preferences['locale'] })}><option value="ko">한국어</option><option value="en">English</option></select></label>
        <label className="native-check"><input type="checkbox" checked={preferences.spellCheck} onChange={event => change({ ...preferences, spellCheck: event.target.checked })} />{label('Spell check while typing', '입력 중 맞춤법 검사')}</label>
      </fieldset>
      <fieldset disabled={busy}><legend>{label('Keyboard', '단축키')}</legend>
        <label>{label('Quick chat (blank = off)', '빠른 대화 (비우면 사용 안 함)')}<input value={preferences.quickChatShortcut} spellCheck={false} onChange={event => change({ ...preferences, quickChatShortcut: event.target.value })} placeholder="CommandOrControl+Shift+Space" /></label>
        <label>{label('Screen capture (blank = off)', '화면 캡처 (비우면 사용 안 함)')}<input value={preferences.captureShortcut} spellCheck={false} onChange={event => change({ ...preferences, captureShortcut: event.target.value })} placeholder="Alt+Shift+Space" /></label>
        <small>{label('Capture works only while a bot is pinned to the desktop', '캡처는 봇을 바탕화면에 고정했을 때만 동작')}</small>
        <details><summary>{label('Built-in shortcuts', '기본 단축키 보기')}</summary><ul>
          <li>{mod}+N · {label('New chat', '새 대화')}</li>
          <li>{mod}+K · {label('Search', '검색')}</li>
          <li>{mod}+, · {label('Preferences', '환경설정')}</li>
          <li>{mod}+1…9 · {label('Go to the Nth bot (9: last)', 'N번째 봇으로 이동 (9: 마지막)')}</li>
          <li>{mod}+ +/−/0 · {label('Zoom in/out/reset', '확대/축소/원래 크기')}</li>
        </ul></details>
        {native?.shortcutError && <p role="alert" className="native-error">{native.shortcutError}</p>}
        {native?.captureShortcutError && <p role="alert" className="native-error">{native.captureShortcutError}</p>}
      </fieldset>
      <fieldset disabled={busy}><legend>{label('Desktop app', '데스크탑 앱')}</legend>
        <label className="native-check"><input type="checkbox" checked={preferences.standby.openAtLogin} onChange={event => change({ ...preferences, standby: { ...preferences.standby, openAtLogin: event.target.checked } })} />{label('Start My-bot at sign-in', '로그인 시 My-bot 자동 실행')}</label>
        <label className="native-check"><input type="checkbox" checked={preferences.standby.keepAwake} onChange={event => change({ ...preferences, standby: { ...preferences.standby, keepAwake: event.target.checked } })} />{label('Keep the computer awake while running (mail keeps being handled)', '실행 중 절전 방지 (메일 계속 처리)')}</label>
        <small>{label('The screen can still turn off · closing a laptop lid still sleeps', '화면은 꺼질 수 있음 · 노트북 덮개를 닫으면 절전됨')}</small>
        {native && !isWindows && <>
          <p role="status">{label('Screen Recording (quick chat capture)', '화면 기록 (빠른 대화 캡처)')}: {label(...screenPermissionLabels[native.screenPermission])}</p>
          {['denied', 'restricted', 'not-determined'].includes(native.screenPermission) && <div className="native-actions"><button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.openSystemSettings('screen-recording'))}>{label('Open Screen Recording settings', '화면 기록 설정 열기')}</button></div>}
          <small>{label('After allowing, restart My-bot', '허용 후 My-bot 재시작 필요')}</small>
        </>}
        {!window.agentDeskDesktop && <p>{label('Spell check and capture work in the desktop app only', '맞춤법 검사·화면 캡처는 데스크탑 앱에서만 적용됨')}</p>}
      </fieldset>
      </>}
      {section === 'notifications' && <>
      <fieldset disabled={busy}><legend>{label('Desktop notifications', '데스크탑 알림')}</legend>
        {(['enabled', 'completed', 'approval', 'badge'] as const).filter(key => key !== 'badge' || !isWindows).map(key => <label className="native-check" key={key}><input type="checkbox" disabled={(key === 'completed' || key === 'approval') && !preferences.notifications.enabled} checked={preferences.notifications[key]} onChange={event => change({ ...preferences, notifications: { ...preferences.notifications, [key]: event.target.checked } })} />{{ enabled: label('Show notifications', '알림 사용'), completed: label('Task completed', '작업 완료'), approval: label('Approval needed', '승인 요청'), badge: label('Unread badge on the Dock icon', '독 아이콘에 읽지 않은 알림 표시') }[key]}</label>)}
        {!preferences.notifications.enabled && <small>{label('Turn on notifications to choose task and approval alerts.', '알림 사용을 켜면 작업 완료와 승인 요청을 선택할 수 있습니다.')}</small>}
        <label className="native-check"><input type="checkbox" checked={preferences.sound.enabled} onChange={event => change({ ...preferences, sound: { enabled: event.target.checked } })} />{label('Play the system notification sound', '시스템 알림음 재생')}</label>
        <small>{label('Shown only while My-bot is not in focus · no conversation content included', 'My-bot이 비활성일 때만 표시 · 대화 내용은 포함하지 않음')}</small>
        {!window.agentDeskDesktop && <p>{label('Notifications work in the desktop app only', '알림은 데스크탑 앱에서만 사용 가능')}</p>}
        {native && <>
          <p role="status">{label('System permission', '시스템 권한')}: {label(...notificationPermissionLabels[native.notificationPermission])}</p>
          <div className="native-actions">
            {native.notificationsSupported && <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.testNotification())}>{label('Send test notification', '테스트 알림 보내기')}</button>}
            {['denied', 'provisional', 'unknown'].includes(native.notificationPermission) && <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.openSystemSettings('notifications'))}>{label('Open notification settings', '알림 설정 열기')}</button>}
            <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.nativeStatus())}><Icon name="refresh" size={14} />{label('Refresh', '새로고침')}</button>
          </div>
          {native.notificationPermission === 'not-determined' && <small>{label('Permission is asked at the first notification · send a test to allow now', '첫 알림 때 권한을 묻습니다 · 테스트 알림으로 지금 허용 가능')}</small>}
        </>}
      </fieldset>
      <InitiativeSettings preferences={preferences} change={change} disabled={busy} label={label} />
      </>}
      <div className="native-actions settings-save" data-state={saveState}>
        <span role="status">{saveState === 'changed' ? label('Unsaved changes', '저장하지 않은 변경사항') : saveState === 'saved' ? label('Saved', '저장됨') : label('Save to apply changes', '저장하면 적용됩니다')}</span>
        <button type="submit" className="gk-primary" disabled={busy || saveState !== 'changed'}>{label('Save changes', '변경사항 저장')}</button>
      </div>
    </form>}
  </section>;
}
