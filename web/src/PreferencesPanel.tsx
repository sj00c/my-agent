import { openActivity } from './activity';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon';
import { defaultPreferences, notificationTones, resolveTimezone, type NotificationTone, type Preferences, type LocalUsage, type LocalUpdateStatus } from '../../shared/preferences';
import type { DesktopNativeStatus, NotificationPermission, ScreenPermission } from '../../shared/desktop';
import { synthesizeTone, toneLabels } from '../../shared/notification-sounds';
import { api, errorMessage } from './use-session';
import './native-features.css';

const notificationPermissionLabels: Record<NotificationPermission, [string, string]> = {
  granted: ['Allowed', '허용됨'], denied: ['Denied in System Settings', '시스템 설정에서 거부됨'], 'not-determined': ['Not asked yet', '아직 요청하지 않음'],
  provisional: ['Delivered quietly (provisional)', '조용히 전달 (임시 허용)'], unsupported: ['Not supported on this OS', '이 OS에서 지원되지 않음'],
  unknown: ['Unknown (permission probe unavailable)', '알 수 없음 (권한 확인 도구 없음)'],
};
const screenPermissionLabels: Record<ScreenPermission, [string, string]> = {
  granted: ['Allowed', '허용됨'], denied: ['Denied in System Settings', '시스템 설정에서 거부됨'], 'not-determined': ['Asked on first capture', '처음 캡처할 때 요청'],
  restricted: ['Restricted by system policy', '시스템 정책으로 제한됨'], unsupported: ['Not supported on this OS', '이 OS에서 지원되지 않음'], unknown: ['Unknown', '알 수 없음'],
};

export type PreferencesSection = 'general' | 'notifications' | 'voice' | 'usage';
/** One Settings page worth of preferences; every page saves the whole preference document. */
export function PreferencesPanel({ section, sessionId }: { section: PreferencesSection; sessionId?: string }) {
  const [preferences, setPreferences] = useState<Preferences>(structuredClone(defaultPreferences));
  const [loaded, setLoaded] = useState(false);
  const [usage, setUsage] = useState<LocalUsage | null>(null);
  const [botNotifications, setBotNotifications] = useState(true);
  const [native, setNative] = useState<DesktopNativeStatus | null>(null);
  const [update, setUpdate] = useState<LocalUpdateStatus | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const ko = preferences.locale === 'ko';
  const label = (en: string, korean: string) => ko ? korean : en;
  const preview = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const timezones = useMemo(() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } }, []);
  const stopPreview = useCallback(() => {
    if (!preview.current) return;
    preview.current.audio.pause();
    URL.revokeObjectURL(preview.current.url);
    preview.current = null;
  }, []);
  useEffect(() => stopPreview, [stopPreview]);
  const playPreview = (tone: Exclude<NotificationTone, 'system'>) => {
    stopPreview();
    const url = URL.createObjectURL(new Blob([synthesizeTone(tone)], { type: 'audio/wav' }));
    const audio = new Audio(url);
    preview.current = { audio, url };
    audio.addEventListener('ended', () => { if (preview.current?.audio === audio) stopPreview(); });
    void audio.play().catch(cause => setError(errorMessage(cause)));
  };
  const nativeAction = async (action: () => Promise<DesktopNativeStatus | void>) => {
    setError('');
    try { const status = await action(); if (status) setNative(status); } catch (cause) { setError(errorMessage(cause)); }
  };
  const loadUsage = useCallback(() => api<LocalUsage>('/api/preferences/usage').then(setUsage), []);
  useEffect(() => {
    let live = true;
    void Promise.all([
      api<Preferences>('/api/preferences'), api<LocalUsage>('/api/preferences/usage'), api<LocalUpdateStatus>('/api/preferences/update/status'),
      sessionId ? api<{ enabled: boolean }>(`/api/preferences/notifications/${encodeURIComponent(sessionId)}`) : Promise.resolve({ enabled: true }),
      window.agentDeskDesktop?.nativeStatus(),
    ]).then(([p, u, status, bot, desktop]) => { if (live) { setPreferences(p); setUsage(u); setUpdate(status); setBotNotifications(bot.enabled); setNative(desktop || null); setLoaded(true); } }).catch(cause => { if (live) setError(errorMessage(cause)); });
    const stream = openActivity();
    const feature = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.topic === 'usage') void loadUsage().catch(() => undefined);
        if (data.topic === 'local-update') void api<LocalUpdateStatus>('/api/preferences/update/status').then(value => { if (live) setUpdate(value); }).catch(() => undefined);
      } catch { /* Ignore unrelated event data. */ }
    };
    stream.addEventListener('feature', feature);
    return () => { live = false; stream.close(); };
  }, [sessionId, loadUsage]);
  useEffect(() => {
    if (update?.state !== 'building') return;
    const timer = window.setInterval(() => { void api<LocalUpdateStatus>('/api/preferences/update/status').then(setUpdate).catch(cause => setError(errorMessage(cause))); }, 2000);
    return () => clearInterval(timer);
  }, [update?.state]);
  const change = (next: Preferences) => { setPreferences(next); setSaved(false); };
  const save = async () => {
    setBusy(true); setError('');
    try {
      const result = await api<Preferences>('/api/preferences', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preferences) });
      if (sessionId) await api(`/api/preferences/notifications/${encodeURIComponent(sessionId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: botNotifications }) });
      setPreferences(result);
      window.dispatchEvent(new CustomEvent('my-bot:preferences', { detail: result }));
      if (window.agentDeskDesktop) setNative(await window.agentDeskDesktop.refreshPreferences());
      setSaved(true);
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const updateAction = async (action: 'check' | 'apply' | 'restart') => {
    if (action === 'apply' && !window.confirm(label('Build the current local source? This executes the project build scripts with installed dependencies. Running tasks must finish first.', '현재 로컬 소스를 빌드할까요? 설치된 의존성으로 프로젝트 빌드 스크립트를 실행합니다. 실행 중인 작업을 먼저 완료해야 합니다.'))) return;
    if (action === 'restart' && !window.confirm(label('Install the staged local build and restart My-bot? Conversations, credentials and mounted bot position are preserved.', '준비된 로컬 빌드를 설치하고 My-bot을 재시작할까요? 대화, 인증 정보, 봇 위치는 유지됩니다.'))) return;
    setBusy(true); setError('');
    try {
      if (action === 'restart') { if (!window.agentDeskDesktop) throw new Error('Open the desktop launcher to install and restart.'); await window.agentDeskDesktop.restartForUpdate(); }
      else setUpdate(await api<LocalUpdateStatus>(`/api/preferences/update/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: action === 'apply' }) }));
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  return <section className="native-panel" aria-label={label('Preferences', '환경설정')}>
    {error && <p className="native-error" role="alert">{error}</p>}
    {!loaded ? <p>{label('Loading preferences…', '환경설정을 불러오는 중…')}</p> : <form onSubmit={event => { event.preventDefault(); void save(); }}>
      {section === 'general' && <>
      <fieldset disabled={busy}><legend>{label('Appearance & language', '화면 및 언어')}</legend>
        <label>{label('Theme', '테마')}<select value={preferences.theme} onChange={event => change({ ...preferences, theme: event.target.value as Preferences['theme'] })}><option value="system">{label('System', '시스템')}</option><option value="light">{label('Light', '라이트')}</option><option value="dark">{label('Dark', '다크')}</option></select></label>
        <label>{label('Language', '언어')}<select value={preferences.locale} onChange={event => change({ ...preferences, locale: event.target.value as Preferences['locale'] })}><option value="ko">한국어</option><option value="en">English</option></select></label>
        <label>{label('Timezone (IANA; blank follows the OS)', '시간대 (IANA, 비우면 OS 설정 사용)')}<input list="native-timezones" value={preferences.timezone} spellCheck={false} autoComplete="off" placeholder={`${label('OS', 'OS')}: ${resolveTimezone({ timezone: '' })}`} onChange={event => change({ ...preferences, timezone: event.target.value.trim() })} /><datalist id="native-timezones">{timezones.map(zone => <option key={zone} value={zone} />)}</datalist></label>
        <p>{label('Used for new routine schedules and timestamps. Existing routines keep their own timezone.', '새 루틴 일정과 시간 표시에 사용합니다. 기존 루틴은 저장된 시간대를 유지합니다.')}</p>
        <label className="native-check"><input type="checkbox" checked={preferences.spellCheck} onChange={event => change({ ...preferences, spellCheck: event.target.checked })} />{label('Check spelling while typing messages', '메시지 입력 중 맞춤법 검사')}</label>
      </fieldset>
      </>}
      {section === 'notifications' && <>
      <fieldset disabled={busy}><legend>{label('Desktop notifications', '데스크탑 알림')}</legend>
        {(['enabled', 'completed', 'approval', 'badge'] as const).map((key, index) => <label className="native-check" key={key}><input type="checkbox" checked={preferences.notifications[key]} onChange={event => change({ ...preferences, notifications: { ...preferences.notifications, [key]: event.target.checked } })} />{[label('Enable OS notifications', 'OS 알림 활성화'), label('Task completion', '작업 완료'), label('Approval required', '승인 요청'), label('Unread Dock badge', '읽지 않은 알림 Dock 배지')][index]}</label>)}
        {sessionId && <label className="native-check"><input type="checkbox" checked={botNotifications} onChange={event => { setBotNotifications(event.target.checked); setSaved(false); }} />{label('Notify for this bot', '이 봇의 알림 받기')}</label>}
        <label className="native-check"><input type="checkbox" checked={preferences.sound.enabled} onChange={event => change({ ...preferences, sound: { ...preferences.sound, enabled: event.target.checked } })} />{label('Play a sound with notifications', '알림음 재생')}</label>
        <div className="native-actions">
          <label>{label('Notification sound', '알림음')}<select value={preferences.sound.tone} disabled={!preferences.sound.enabled} onChange={event => { stopPreview(); change({ ...preferences, sound: { ...preferences.sound, tone: event.target.value as NotificationTone } }); }}>{notificationTones.map(tone => <option key={tone} value={tone}>{ko ? toneLabels[tone].ko : toneLabels[tone].en}</option>)}</select></label>
          {preferences.sound.tone !== 'system' && <button type="button" disabled={!preferences.sound.enabled} onClick={() => { if (preferences.sound.tone !== 'system') playPreview(preferences.sound.tone); }}><Icon name="play" size={14} />{label('Preview', '미리 듣기')}</button>}
        </div>
        <p>{label('Each notification makes one sound: the OS default sound, or a silent notification plus the selected My-bot tone.', '알림마다 소리는 한 번만 납니다. OS 기본음을 쓰거나, 무음 알림과 함께 선택한 My-bot 알림음을 재생합니다.')}</p>
        <p>{label('Only task-complete and approval notifications, only while My-bot is unfocused. No conversation content is sent to notifications.', 'My-bot에 포커스가 없을 때만 완료 및 승인 알림을 표시합니다. 대화 내용은 알림에 포함하지 않습니다.')}</p>
        {!window.agentDeskDesktop && <p>{label('OS notifications and Dock badges require the desktop launcher.', 'OS 알림 및 Dock 배지는 데스크탑 앱에서 사용할 수 있습니다.')}</p>}
        {native && <>
          <p role="status">{label('System permission', '시스템 권한')}: {label(...notificationPermissionLabels[native.notificationPermission])}</p>
          <div className="native-actions">
            {native.notificationsSupported && <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.testNotification())}>{label('Send test notification', '테스트 알림 보내기')}</button>}
            {['denied', 'provisional', 'unknown'].includes(native.notificationPermission) && <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.openSystemSettings('notifications'))}>{label('Open notification settings', '알림 설정 열기')}</button>}
            <button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.nativeStatus())}><Icon name="refresh" size={14} />{label('Refresh status', '상태 새로고침')}</button>
          </div>
          {native.notificationPermission === 'not-determined' && <p>{label('macOS asks for permission when My-bot shows its first notification; send a test notification to answer now.', 'macOS는 첫 알림을 표시할 때 권한을 묻습니다. 테스트 알림을 보내 지금 허용할 수 있습니다.')}</p>}
        </>}
      </fieldset>
      </>}
      {section === 'general' && <>
      <fieldset disabled={busy}><legend>{label('Keyboard', '키보드')}</legend>
        <label>{label('Global quick-chat shortcut (blank disables)', '전역 빠른 대화 단축키 (비우면 사용 안 함)')}<input value={preferences.quickChatShortcut} spellCheck={false} onChange={event => change({ ...preferences, quickChatShortcut: event.target.value })} placeholder="CommandOrControl+Shift+Space" /></label>
        <label>{label('Screen capture shortcut, active while a bot is mounted (blank disables)', '화면 캡처 단축키, 봇을 바탕화면에 고정했을 때만 동작 (비우면 사용 안 함)')}<input value={preferences.captureShortcut} spellCheck={false} onChange={event => change({ ...preferences, captureShortcut: event.target.value })} placeholder="Alt+Shift+Space" /></label>
        <p>⌘/Ctrl+N · {label('New chat', '새 대화')}　⌘/Ctrl+, · {label('Preferences', '환경설정')}　⌘/Ctrl+K · {label('Search', '검색')}　⌘/Ctrl+1…9 · {label('Go to the Nth bot (9: last)', 'N번째 봇으로 이동 (9: 마지막)')}　⌘/Ctrl +/−/0 · {label('Zoom in/out/reset', '확대/축소/원래 크기')}</p>
        {native?.shortcutError && <p role="alert" className="native-error">{native.shortcutError}</p>}
        {native?.captureShortcutError && <p role="alert" className="native-error">{native.captureShortcutError}</p>}
      </fieldset>
      <fieldset disabled={busy}><legend>{label('Desktop app', '데스크탑 앱')}</legend>
        <label className="native-check"><input type="checkbox" checked={preferences.standby.openAtLogin} onChange={event => change({ ...preferences, standby: { ...preferences.standby, openAtLogin: event.target.checked } })} />{label('Start My-bot when you sign in to this computer', '컴퓨터에 로그인하면 My-bot 자동 실행')}</label>
        <label className="native-check"><input type="checkbox" checked={preferences.standby.keepAwake} onChange={event => change({ ...preferences, standby: { ...preferences.standby, keepAwake: event.target.checked } })} />{label('Keep the computer awake while My-bot runs, so mail is handled (the screen can still turn off; closing a laptop lid still sleeps)', '실행 중에는 컴퓨터가 잠들지 않게 해 메일을 계속 처리 (화면은 꺼질 수 있고, 노트북 덮개를 닫으면 잠듭니다)')}</label>
        <label className="native-check"><input type="checkbox" checked={preferences.hardwareAcceleration} onChange={event => change({ ...preferences, hardwareAcceleration: event.target.checked })} />{label('Use hardware acceleration (applies after restart)', '하드웨어 가속 사용 (재시작 후 적용)')}</label>
        {native && <p role="status">{label('Requested', '요청')}: {native.hardwareAcceleration.requested ? label('On', '켜짐') : label('Off', '꺼짐')} · {label('Currently', '현재')}: {native.hardwareAcceleration.effective ? label('On', '켜짐') : label('Off (software rendering)', '꺼짐 (소프트웨어 렌더링)')}</p>}
        {native && native.hardwareAcceleration.requested !== native.hardwareAcceleration.effective && <div className="native-actions"><button type="button" onClick={() => { if (window.confirm(label('Restart My-bot now? Restart is refused while a task is running. Conversations and the mounted bot are preserved.', '지금 My-bot을 재시작할까요? 실행 중인 작업이 있으면 재시작하지 않습니다. 대화와 고정된 봇은 유지됩니다.'))) void nativeAction(() => window.agentDeskDesktop!.relaunch()); }}>{label('Restart to apply', '재시작해서 적용')}</button></div>}
        {native && <>
          <p role="status">{label('Screen Recording (quick-chat capture)', '화면 기록 (빠른 대화 캡처)')}: {label(...screenPermissionLabels[native.screenPermission])}</p>
          {['denied', 'restricted', 'not-determined'].includes(native.screenPermission) && <div className="native-actions"><button type="button" onClick={() => void nativeAction(() => window.agentDeskDesktop!.openSystemSettings('screen-recording'))}>{label('Open Screen Recording settings', '화면 기록 설정 열기')}</button></div>}
          <p>{label('After allowing Screen Recording, restart My-bot. Captures are added to the mounted bot’s draft and are sent only when you send the message.', '화면 기록을 허용한 뒤 My-bot을 재시작하세요. 캡처는 고정된 봇의 초안에 첨부되며 메시지를 보낼 때만 전송됩니다.')}</p>
        </>}
        {!window.agentDeskDesktop && <p>{label('Spell-check engine, hardware acceleration and capture apply in the desktop app.', '맞춤법 엔진, 하드웨어 가속, 캡처는 데스크탑 앱에서 적용됩니다.')}</p>}
      </fieldset>
      </>}
      {section === 'voice' && <>
      <fieldset disabled={busy}><legend>{label('Speech', '음성')}</legend>
        <label className="native-check"><input type="checkbox" checked={preferences.speech.enabled} onChange={event => change({ ...preferences, speech: { ...preferences.speech, enabled: event.target.checked } })} />{label('Enable voice controls', '음성 기능 활성화')}</label>
        <label className="native-check"><input type="checkbox" checked={preferences.speech.autoSpeak} onChange={event => change({ ...preferences, speech: { ...preferences.speech, autoSpeak: event.target.checked } })} />{label('Read completed replies aloud', '완료된 답변 자동 읽기')}</label>
        <label>{label('Speech language (auto, ko, en, or BCP-47 code)', '음성 언어 (auto, ko, en 또는 BCP-47 코드)')}<input list="native-speech-languages" value={preferences.speech.language} onChange={event => change({ ...preferences, speech: { ...preferences.speech, language: event.target.value } })} /><datalist id="native-speech-languages"><option value="auto" /><option value="ko-KR" /><option value="en-US" /><option value="en-GB" /><option value="ja-JP" /><option value="zh-CN" /></datalist></label>
        <label>{label('Voice reference (native:name or browser:voiceURI; blank = default)', '음성 참조 (native:이름 또는 browser:voiceURI; 빈 값 = 기본값)')}<input value={preferences.speech.voice} onChange={event => change({ ...preferences, speech: { ...preferences.speech, voice: event.target.value } })} /></label>
        <label>{label('Reading speed', '읽기 속도')}<input type="number" min="0.5" max="2" step="0.1" value={preferences.speech.rate} onChange={event => change({ ...preferences, speech: { ...preferences.speech, rate: Number(event.target.value) } })} /></label>
      </fieldset>
      </>}
      {section === 'usage' && <>
      <fieldset disabled={busy}><legend>{label('Local monthly limits', '로컬 월간 한도')}</legend>
        <label>{label('Reported cost limit (USD, blank = unlimited)', '보고된 비용 한도 (USD, 빈 값 = 무제한)')}<input type="number" min="0" step="0.01" value={preferences.budget.monthlyUsd ?? ''} onChange={event => change({ ...preferences, budget: { ...preferences.budget, monthlyUsd: event.target.value === '' ? null : Number(event.target.value) } })} /></label>
        <label>{label('Token limit (blank = unlimited)', '토큰 한도 (빈 값 = 무제한)')}<input type="number" min="0" step="1" value={preferences.budget.monthlyTokens ?? ''} onChange={event => change({ ...preferences, budget: { ...preferences.budget, monthlyTokens: event.target.value === '' ? null : Number(event.target.value) } })} /></label>
        <p>{label('Local limits stop new turns once measured usage reaches the limit; an active turn can exceed it. Costs count only when a provider reports them. These are not subscription quotas or provider balances.', '측정된 사용량이 한도에 도달하면 새 요청을 중지합니다. 진행 중인 요청은 한도를 넘을 수 있습니다. 비용은 제공자가 보고한 경우만 집계하며, 구독 한도나 제공자 잔액이 아닙니다.')}</p>
        {usage && <dl><dt>{usage.month} · {label('Input / output tokens', '입력 / 출력 토큰')}</dt><dd>{usage.inputTokens.toLocaleString()} / {usage.outputTokens.toLocaleString()}</dd><dt>{label('Reported cost', '보고된 비용')}</dt><dd>${usage.reportedCostUsd.toFixed(4)} · {usage.costReportedEvents}/{usage.events} {label('events include cost', '이벤트에 비용 포함')}</dd><dt>{label('Counting since', '집계 시작')}</dt><dd>{new Date(usage.since).toLocaleString(preferences.locale, { timeZone: resolveTimezone(preferences) })}</dd></dl>}
      </fieldset>
      </>}
      <div className="native-actions"><button type="submit" disabled={busy}>{saved ? <Icon name="check" size={16} /> : null}{label('Save preferences', '설정 저장')}</button>{saved && <span role="status">{label('Saved', '저장됨')}</span>}</div>
    </form>}
    {section === 'usage' && <fieldset><legend>{label('Local source updates', '로컬 소스 업데이트')}</legend>
      <p>{label('This app has no upstream release service. Check the source/build fingerprint and rebuild locally using installed dependencies. No SDK upgrades or credential migrations are performed.', '이 앱에는 원격 릴리스 서비스가 없습니다. 소스/빌드 지문을 확인하고 설치된 의존성으로 로컬 빌드합니다. SDK 업그레이드나 인증 정보 이전은 수행하지 않습니다.')}</p>
      {update && <><p>{label('Version', '버전')}: {update.version} · {update.state}</p><p role="status">{update.message}</p>{update.sourceFingerprint && <code className="native-fingerprint">{update.sourceFingerprint}</code>}</>}
      <div className="native-actions"><button type="button" disabled={busy || update?.state === 'building'} onClick={() => void updateAction('check')}><Icon name="refresh" size={15} />{label('Check local source', '로컬 소스 확인')}</button><button type="button" disabled={busy || update?.state === 'building'} onClick={() => void updateAction('apply')}>{label('Build local update', '로컬 업데이트 빌드')}</button>{window.agentDeskDesktop && <button type="button" disabled={busy || update?.state !== 'ready' || !native?.canRestart} onClick={() => void updateAction('restart')}>{label('Install & restart when idle', '유휴 상태에서 설치 및 재시작')}</button>}</div>
      {(!window.agentDeskDesktop || (native && !native.canRestart)) && <p>{label('To install a staged update, close the independently running server and launch the My-bot desktop, then build and restart here. The desktop never kills a server it did not start.', '준비된 업데이트를 설치하려면 별도로 실행한 서버를 종료하고 My-bot 데스크탑을 실행한 뒤 여기서 빌드 및 재시작하세요. 앱은 자신이 시작하지 않은 서버를 종료하지 않습니다.')}</p>}
    </fieldset>}
  </section>;
}
