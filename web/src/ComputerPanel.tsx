import { openActivity } from './activity';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from './Icon';
import { THIS_COMPUTER, isWindows } from './platform';
import type { ComputerInputEvent, ComputerStatus, WebAuthnStatus } from '../../shared/computer';
import type { Translate } from './shell-locale';
import './computer-panel.css';

interface Props { sessionId: string | null; t: Translate }
interface BrowserFile { name: string; size: number }
type KeyFields = Extract<ComputerInputEvent, { action: 'keyboard' }>;
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
/** CDP modifier bits: Alt=1, Control=2, Meta=4, Shift=8. On macOS ⌘ maps to Control because the remote browser runs on Linux. */
const modifierBits = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (event.altKey ? 1 : 0) | (event.ctrlKey || (mac && event.metaKey) ? 2 : 0) | (!mac && event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);

export function ComputerPanel({ sessionId, t }: Props) {
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [owner, setOwner] = useState('');
  const [frame, setFrame] = useState('');
  const [liveState, setLiveState] = useState<'off' | 'connecting' | 'live'>('off');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [address, setAddress] = useState('https://');
  const [input, setInput] = useState('');
  const [selector, setSelector] = useState('');
  const [showInput, setShowInput] = useState(false);
  const [files, setFiles] = useState<BrowserFile[]>([]);
  const [sourcePath, setSourcePath] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileSelector, setFileSelector] = useState('input[type=file]');
  const [notice, setNotice] = useState('');
  const [keyStatus, setKeyStatus] = useState<WebAuthnStatus | null>(null);
  const generation = useRef(0);
  const screenRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const queue = useRef<ComputerInputEvent[]>([]);
  const sending = useRef(false);
  const pressed = useRef(new Map<string, KeyFields>());
  const lastDown = useRef({ at: 0, x: 0, y: 0, count: 0 });
  const lastMove = useRef(0);
  const api = useCallback(async <T,>(endpoint: string, body?: unknown): Promise<T> => {
    if (!sessionId) throw new Error('대화를 먼저 선택');
    const response = await fetch(`/api/computer/${encodeURIComponent(sessionId)}/${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'x-computer-csrf': status?.csrfToken ?? '', 'x-computer-owner': owner },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '브라우저 요청 실패');
    return result as T;
  }, [sessionId, status?.csrfToken, owner]);
  const apiRef = useRef(api);
  apiRef.current = api;
  const refresh = useCallback(async () => {
    const version = generation.current;
    const next = await api<ComputerStatus>('status');
    if (version !== generation.current) return;
    setStatus(next);
    const active = next.tabs.find(tab => tab.id === next.activeTabId);
    if (active) setAddress(previous => document.activeElement?.id === 'computer-address' ? previous : active.url);
  }, [api]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const loadKeyStatus = useCallback(async () => {
    const response = await fetch('/api/computer-webauthn');
    if (response.ok) setKeyStatus(await response.json() as WebAuthnStatus);
  }, []);
  useEffect(() => {
    generation.current++;
    setStatus(null); setFrame(''); setError(''); setInput(''); setFiles([]); setNotice(''); setPending(false);
    queue.current = []; pressed.current.clear();
    setOwner(sessionId ? sessionStorage.getItem(`computer-owner:${sessionId}`) || '' : '');
  }, [sessionId]);
  // Status (tabs, ownership) refreshes on live-stream state events, on feature activity, and a slow fallback timer.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const update = () => { void refreshRef.current().catch(failure => { if (!cancelled) setError(failure instanceof Error ? failure.message : '상태 갱신 실패'); }); };
    update();
    const timer = window.setInterval(update, 10000);
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try {
        const data: unknown = JSON.parse(event.data);
        if (!data || typeof data !== 'object' || !('topic' in data)) return;
        if (data.topic === 'computer-webauthn') void loadKeyStatus();
        else if (data.topic === 'computer' && 'sessionId' in data && data.sessionId === sessionId) update();
      } catch { /* Ignore malformed activity frames. */ }
    });
    void loadKeyStatus();
    return () => { cancelled = true; clearInterval(timer); activity.close(); };
  }, [sessionId, loadKeyStatus]);

  const csrf = status?.csrfToken ?? '';
  const viewable = !!status?.running && (!status.humanOwned || status.ownerMatches);
  // Live view: CDP screencast frames over a same-origin streaming fetch (custom headers carry CSRF and owner tokens).
  useEffect(() => {
    if (!sessionId || !csrf || !viewable) { setFrame(''); setLiveState('off'); return; }
    const controller = new AbortController();
    let retry = 0;
    const open = async () => {
      setLiveState('connecting');
      let reconnect = true;
      try {
        const response = await fetch(`/api/computer/${encodeURIComponent(sessionId)}/live`, { headers: { 'x-computer-csrf': csrf, 'x-computer-owner': owner }, signal: controller.signal });
        if (!response.ok || !response.body) {
          const result = await response.json().catch(() => ({}));
          throw new Error(result.error || '실시간 화면에 연결하지 못했습니다.');
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          buffer += chunk.value;
          for (let split = buffer.indexOf('\n\n'); split >= 0; split = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, split); buffer = buffer.slice(split + 2);
            const kind = /^event: (\w+)/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
            if (kind === 'frame' && data) { setFrame(`data:image/jpeg;base64,${(JSON.parse(data) as { data: string }).data}`); setLiveState('live'); retry = 0; }
            else if (kind === 'state') void refreshRef.current().catch(() => {});
            else if (kind === 'end') {
              const reason = data ? (JSON.parse(data) as { reason: string }).reason : '';
              // Ownership changed: the status refresh re-keys this effect with the new owner token.
              if (reason === 'takeover' || reason === 'private' || reason === 'deleted') { reconnect = false; setFrame(''); void refreshRef.current().catch(() => {}); }
            }
          }
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : '실시간 화면 연결 실패');
      }
      if (controller.signal.aborted || !reconnect) return;
      setLiveState('connecting');
      retry = Math.min(retry + 1, 5);
      window.setTimeout(() => { if (!controller.signal.aborted) void open(); }, 500 * 2 ** retry);
    };
    void open();
    return () => { controller.abort(); };
  }, [sessionId, csrf, owner, viewable]);

  const run = async (work: () => Promise<unknown>) => {
    if (pending) return;
    const version = generation.current;
    setPending(true); setError(''); setNotice('');
    try { await work(); if (version === generation.current) await refresh(); }
    catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : '작업 실패'); }
    finally { if (version === generation.current) setPending(false); }
  };
  const send = (action: Record<string, unknown>) => run(() => api('input', action));
  // Live input pump: one request in flight, consecutive moves/compositions coalesced, order otherwise preserved.
  const flush = useCallback(async () => {
    if (sending.current || !queue.current.length) return;
    sending.current = true;
    const events = queue.current.splice(0, 100);
    try { await apiRef.current('input', { events }); }
    catch (failure) { queue.current = []; setError(failure instanceof Error ? failure.message : '입력 전송 실패'); }
    finally { sending.current = false; if (queue.current.length) void flush(); }
  }, []);
  const enqueue = useCallback((event: ComputerInputEvent) => {
    const last = queue.current.at(-1);
    const replaceable = last && ((event.action === 'pointer' && event.type === 'move' && last.action === 'pointer' && last.type === 'move')
      || (event.action === 'ime' && event.type === 'composition' && last.action === 'ime' && last.type === 'composition'));
    if (replaceable) queue.current[queue.current.length - 1] = event; else queue.current.push(event);
    void flush();
  }, [flush]);
  const takeover = () => run(async () => {
    const reclaim = !!status?.humanOwned && !status.ownerMatches;
    if (reclaim && !window.confirm('다른 화면의 직접 제어권을 회수합니까?\n기존 화면의 입력은 차단됨')) return;
    const result = await api<{ ownerToken: string }>('takeover', { reclaim });
    sessionStorage.setItem(`computer-owner:${sessionId}`, result.ownerToken); setOwner(result.ownerToken);
  });
  const mine = !!status?.humanOwned && status.ownerMatches;
  const canInput = mine && status?.running && !pending;
  const live = !!(mine && status?.running);
  const recording = status?.recording && !status.recording.stoppedAt;
  const loadFiles = async () => { const result = await api<{ files: BrowserFile[] }>('files'); setFiles(result.files); };
  const width = status?.viewport.width ?? 1280, height = status?.viewport.height ?? 800;
  const point = (event: { clientX: number; clientY: number }) => {
    const bounds = imageRef.current?.getBoundingClientRect();
    if (!bounds || !bounds.width) return null;
    return { x: Math.max(0, Math.min(width, (event.clientX - bounds.left) * width / bounds.width)), y: Math.max(0, Math.min(height, (event.clientY - bounds.top) * height / bounds.height)) };
  };
  const pointer = (event: ReactPointerEvent<HTMLDivElement>, type: 'down' | 'up' | 'move') => {
    if (!live) return;
    const at = point(event);
    if (!at) return;
    const button = type === 'move' ? 'none' : event.button === 1 ? 'middle' : event.button === 2 ? 'right' : 'left';
    let clickCount = 0;
    if (type === 'down') {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      keyboardRef.current?.focus({ preventScroll: true });
      const previous = lastDown.current, now = performance.now();
      clickCount = now - previous.at < 450 && Math.hypot(previous.x - at.x, previous.y - at.y) < 6 ? Math.min(3, previous.count + 1) : 1;
      lastDown.current = { at: now, ...at, count: clickCount };
    } else if (type === 'up') clickCount = lastDown.current.count || 1;
    else {
      // Hover moves are throttled; drags (any button held) stream every coalesced move.
      const now = performance.now();
      if (!event.buttons && now - lastMove.current < 50) return;
      lastMove.current = now;
    }
    enqueue({ action: 'pointer', type, ...at, button, buttons: event.buttons & 7, clickCount, modifiers: modifierBits(event) });
  };
  const keyFields = (event: ReactKeyboardEvent<HTMLTextAreaElement>, type: 'down' | 'up'): KeyFields => {
    const command = mac && event.key === 'Meta';
    return {
      action: 'keyboard', type, key: command ? 'Control' : event.key.slice(0, 32), code: (command ? event.code.replace('Meta', 'Control') : event.code).replace(/[^A-Za-z0-9]/g, '').slice(0, 32),
      keyCode: command ? 17 : event.keyCode & 255, location: event.location, modifiers: modifierBits(event.nativeEvent), autoRepeat: event.repeat,
    };
  };
  const pasteShortcut = (event: ReactKeyboardEvent) => (mac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === 'v';
  const releaseKeys = () => { for (const fields of pressed.current.values()) enqueue({ ...fields, type: 'up', autoRepeat: false }); pressed.current.clear(); };
  useEffect(() => {
    const element = screenRef.current;
    if (!element || !live) return;
    const wheel = (event: WheelEvent) => {
      const at = point(event);
      if (!at) return;
      event.preventDefault();
      enqueue({ action: 'wheel', ...at, deltaX: Math.max(-4000, Math.min(4000, event.deltaX)), deltaY: Math.max(-4000, Math.min(4000, event.deltaY)), modifiers: modifierBits(event) });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [live, enqueue, width, height]);
  const toggleKeys = (enabled: boolean) => run(async () => {
    const response = await fetch('/api/computer-webauthn/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-computer-csrf': keyStatus?.csrfToken ?? '' }, body: JSON.stringify({ enabled }) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '보안 키 설정을 바꾸지 못했습니다.');
    await loadKeyStatus();
  });
  const setupKeys = (cancel = false) => run(async () => {
    const response = await fetch(cancel ? '/api/computer-webauthn/setup/cancel' : '/api/computer-webauthn/setup', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-computer-csrf': keyStatus?.csrfToken ?? '' }, body: '{}' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '보안 키 도구 설치를 시작하지 못했습니다.');
    await loadKeyStatus();
  });

  if (!sessionId) return <div className="computer-empty"><Icon name="display" size={28} /><p>대화를 선택하면 전용 브라우저 사용 가능</p></div>;
  return <section className="computer-panel" aria-label="로컬 브라우저 컴퓨터">
    <header className="computer-heading"><Icon name="display" size={18} /><h2>컴퓨터</h2><span>{status?.running ? liveState === 'live' ? `실시간 · 최대 ${status.live.maxFps}fps` : '브라우저 실행 중' : '중지됨'}</span></header>
    <p className="computer-hint">이 대화 전용 브라우저 · 로그인·쿠키·열린 탭은 재시작 후에도 유지 · 화면은 이 기기 밖으로 나가지 않음</p>
    {(error || status?.error) && <div className="computer-error" role="alert"><Icon name="warning" size={16} /><span>{error || status?.error}</span></div>}
    {notice && <p role="status" className="computer-hint">{notice}</p>}
    <div className="computer-toolbar">
      <button disabled={pending || !status} onClick={() => void run(() => api('start', {}))}><Icon name="play" size={14} />시작</button>
      <button disabled={pending || !status || (status.humanOwned && !mine)} onClick={() => void run(() => api('restart', {}))}><Icon name="refresh" size={14} />재시작</button>
      <button disabled={pending || !status || (status.humanOwned && !mine)} onClick={() => void run(() => api('recover', {}))}>복구</button>
      {mine ? <button disabled={pending} onClick={() => void run(async () => { releaseKeys(); await api('release', {}); sessionStorage.removeItem(`computer-owner:${sessionId}`); setOwner(''); setInput(''); })}><Icon name="person" size={14} />봇에게 돌려주기</button>
        : <button disabled={pending || !status} onClick={takeover}><Icon name="person" size={14} />{status?.humanOwned ? '제어권 회수' : '직접 제어'}</button>}
    </div>
    <p className="computer-ownership" role="status">{mine ? '직접 제어 중 · 화면 클릭 후 바로 입력 가능 · 봇의 입력·화면 읽기는 잠김' : status?.humanOwned ? '다른 화면에서 직접 제어 중 · 이 화면과 봇의 접근은 잠김' : '보기 전용 (봇 제어 중) · 직접 조작: [직접 제어] 선택'}</p>
    <div className="computer-tabs" aria-label="브라우저 탭">{status?.tabs.map(tab => <div key={tab.id} className={status.activeTabId === tab.id ? 'selected' : ''}>
      <button disabled={!canInput} title={tab.url} onClick={() => void send({ action: 'tab', operation: 'select', tabId: tab.id })}>{tab.title || '새 탭'}</button>
      <button disabled={!canInput} aria-label={`${tab.title || '탭'} 닫기`} onClick={() => void send({ action: 'tab', operation: 'close', tabId: tab.id })}><Icon name="close" size={12} /></button>
    </div>)}<button disabled={!canInput} aria-label="새 탭" onClick={() => void send({ action: 'tab', operation: 'new' })}><Icon name="plus" size={15} /></button></div>
    <form className="computer-address" onSubmit={event => { event.preventDefault(); void send({ action: 'navigate', url: address }); }}>
      <input id="computer-address" aria-label="브라우저 주소" value={address} onChange={event => setAddress(event.target.value)} disabled={!canInput} spellCheck={false} placeholder="https://example.com" />
      <button disabled={!canInput}>이동</button>
    </form>
    <div ref={screenRef} className={`computer-screen ${live ? 'interactive' : ''}`} role="group" aria-label={t('원격 작업 화면. 직접 제어 중에는 클릭 후 키보드로 입력합니다.', 'Remote task screen. Click and type while controlling it directly.')}
      onPointerDown={event => pointer(event, 'down')} onPointerUp={event => pointer(event, 'up')} onPointerMove={event => pointer(event, 'move')} onContextMenu={event => { if (live) event.preventDefault(); }}>
      {frame ? <img ref={imageRef} src={frame} draggable={false} alt={t('현재 작업 화면', 'Current task screen')} /> : <div className="computer-empty"><Icon name="display" size={32} /><p>{status?.humanOwned && !mine ? t('직접 제어 중인 비공개 작업 화면', 'Private task screen under direct control') : status?.running ? liveState === 'connecting' ? t('실시간 작업 화면 연결 중…', 'Connecting to the live task screen…') : t('작업 화면을 가져오는 중…', 'Loading task screen…') : t('[시작]을 누르면 작업 화면 표시', 'Start the browser to show the task screen')}</p></div>}
      {live && <textarea ref={keyboardRef} className="computer-keyboard" aria-label="원격 브라우저 키보드 입력" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || pasteShortcut(event)) return;
          event.preventDefault();
          const fields = keyFields(event, 'down');
          pressed.current.set(fields.code || fields.key, fields);
          enqueue(fields);
        }}
        onKeyUp={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || pasteShortcut(event)) return;
          event.preventDefault();
          const fields = keyFields(event, 'up');
          pressed.current.delete(fields.code || fields.key);
          enqueue(fields);
          // macOS suppresses keyup for keys released while ⌘ is held; release them with the modifier.
          if (fields.key === 'Control' || fields.key === 'Meta') releaseKeys();
        }}
        onBlur={releaseKeys}
        onCompositionUpdate={event => enqueue({ action: 'ime', type: 'composition', text: event.data })}
        onCompositionEnd={event => { enqueue({ action: 'ime', type: 'commit', text: event.data }); event.currentTarget.value = ''; }}
        onInput={event => {
          const native = event.nativeEvent;
          if (native instanceof InputEvent && !native.isComposing) {
            if (native.inputType === 'insertText' && native.data) enqueue({ action: 'ime', type: 'commit', text: native.data });
            event.currentTarget.value = '';
          }
        }}
        onPaste={event => { event.preventDefault(); const text = event.clipboardData.getData('text/plain'); if (text) enqueue({ action: 'paste', text: text.slice(0, 100000) }); }} />}
    </div>
    <div className="computer-toolbar"><button disabled={!canInput} onClick={() => void send({ action: 'scroll', deltaY: -600 })}><Icon name="arrow-up" size={14} />위</button><button disabled={!canInput} onClick={() => void send({ action: 'scroll', deltaY: 600 })}><Icon name="arrow-down" size={14} />아래</button>{['Tab', 'Enter', 'Backspace', 'Escape'].map(key => <button key={key} disabled={!canInput} onClick={() => void send({ action: 'key', key })}>{key}</button>)}</div>
    <form className="computer-input" onSubmit={event => { event.preventDefault(); const secret = input; setInput(''); void send({ action: 'type', text: secret, ...(selector ? { selector } : {}) }); }}>
      <label>입력 대상 CSS 선택자 (선택 사항)<input value={selector} onChange={event => setSelector(event.target.value)} placeholder="비워 두면 클릭한 입력란" disabled={!canInput} /></label>
      <label>보안 텍스트 입력<input type={showInput ? 'text' : 'password'} value={input} onChange={event => setInput(event.target.value)} autoComplete="off" spellCheck={false} disabled={!canInput} placeholder="비밀번호·인증 코드·일반 텍스트" /></label>
      <div className="computer-toolbar"><label className="computer-checkbox"><input type="checkbox" checked={showInput} onChange={event => setShowInput(event.target.checked)} />입력 표시</label><button disabled={!canInput || !input}>브라우저에 입력</button></div>
      <small>직접 입력·붙여넣기·이 입력란의 내용은 모델과 가르치기 기록에 전달되지 않음<br />※ 제어를 봇에게 돌려주면 봇이 현재 웹페이지 내용을 볼 수 있음</small>
    </form>
    <section className="computer-teaching"><h3>동작 가르치기</h3><p>기록 대상: 주소 이동·클릭·키·스크롤 (입력 텍스트는 가림, 드래그는 제외)<br />{t('저장된 기록은 확장 → 스킬에서 검토 후 사용', 'Review saved recordings under Extensions → Skills before using them')}</p><button disabled={!canInput} onClick={() => void run(() => api('recording', { action: recording ? 'stop' : 'start' }))}>{recording ? <Icon name="debug-stop" size={14} /> : <Icon name="play" size={14} />}{recording ? '기록 중지 및 저장' : '기록 시작'}</button>{status?.recording && <span>{status.recording.steps.length}단계 · {recording ? '기록 중' : '저장됨'}</span>}</section>
    <details className="computer-files"><summary>명시적 파일 전송</summary><p>브라우저 다운로드는 대화 작업 파일과 자동 공유되지 않음<br />파일별로 직접 전송 (기존 파일은 덮어쓰지 않음)</p>
      <button disabled={!canInput} onClick={() => void run(loadFiles)}>브라우저 파일 새로고침</button>
      <ul>{files.map(file => <li key={file.name}><span>{file.name} ({Math.ceil(file.size / 1024)} KB)</span><button disabled={!canInput} onClick={() => void run(async () => { await api('files', { direction: 'export', name: file.name }); setNotice('대화 작업 파일로 복사됨'); })}>대화로 복사</button><button disabled={!canInput} onClick={() => { setFileName(file.name); }}>선택</button></li>)}</ul>
      <label>대화 작업 파일 경로<input value={sourcePath} onChange={event => setSourcePath(event.target.value)} placeholder="report.pdf" /></label>
      <label>브라우저 파일명<input value={fileName} onChange={event => setFileName(event.target.value)} placeholder="report.pdf" /></label>
      <button disabled={!canInput || !sourcePath || !fileName} onClick={() => void run(async () => { await api('files', { direction: 'import', path: sourcePath, name: fileName }); await loadFiles(); })}>대화 파일을 브라우저로 복사</button>
      <label>업로드 입력란 선택자<input value={fileSelector} onChange={event => setFileSelector(event.target.value)} /></label>
      <button disabled={!canInput || !fileName || !fileSelector} onClick={() => void run(() => api('files', { direction: 'attach', name: fileName, selector: fileSelector }))}>선택한 브라우저 파일을 웹페이지에 첨부</button>
    </details>
    <details className="computer-keys"><summary><Icon name="key" size={13} /> 보안 키(WebAuthn) 전달</summary>
      <p>웹사이트의 보안 키 로그인·등록 요청 → My-bot에 확인 카드 표시<br />승인 → {THIS_COMPUTER}에 연결된 보안 키(USB/NFC, 예: YubiKey) 터치<br />PIN은 보안 키에만 전달 (모델·기록·로그에 남지 않음)</p>
      <p><strong>미지원:</strong> 플랫폼 패스키(iCloud 키체인·Touch ID 등)·휴대폰 패스키·생체 인식 전용 확인·iframe 안의 요청</p>
      <p>상태: {keyStatus ? `${keyStatus.enabled ? '켜짐' : '꺼짐(기본값)'} · 도구 ${keyStatus.toolsReady ? '설치됨' : '미설치'}${keyStatus.setup.state === 'installing' ? ' · 설치 중…' : keyStatus.setup.state === 'failed' ? ` · 설치 실패: ${keyStatus.setup.error ?? ''}` : ''}` : '확인 중'}</p>
      {keyStatus && !keyStatus.toolsReady && (keyStatus.setup.state === 'installing'
        ? <button disabled={pending} onClick={() => void setupKeys(true)}>설치 취소</button>
        : <button disabled={pending || !keyStatus.canInstall} onClick={() => { if (window.confirm('Homebrew로 보안 키 도구(libfido2)를 설치합니다. 계속합니까?')) void setupKeys(); }}>Homebrew로 libfido2 설치</button>)}
      {keyStatus && !keyStatus.toolsReady && !keyStatus.canInstall && <p>{isWindows ? '자동 설치 미지원 · libfido2 직접 설치 후 다시 열기' : 'Homebrew 없음 · libfido2 직접 설치 후 다시 열기'}</p>}
      {keyStatus?.toolsReady && <label className="computer-checkbox"><input type="checkbox" checked={keyStatus.enabled} disabled={pending} onChange={event => void toggleKeys(event.target.checked)} />보안 키 전달 사용 (모든 대화의 컴퓨터 브라우저)</label>}
    </details>
    <details className="computer-maintenance"><summary>런타임 관리</summary><p>이미지: <code>{status?.image || 'agent-desk-computer:local'}</code></p><p>새 이미지를 빌드한 뒤 [빌드한 이미지로 업데이트]<br />재시작·복구·업데이트 시 로그인 프로필·열린 탭 유지</p><button disabled={pending || !status || (status.humanOwned && !mine)} onClick={() => void run(() => api('update', {}))}>빌드한 이미지로 업데이트</button><button disabled={pending || !status || (status.humanOwned && !mine)} onClick={() => void run(async () => { const confirmation = window.prompt('삭제: 브라우저 로그인·쿠키·기록·저장된 탭\n유지: 대화·작업 파일\n계속하려면 RESET BROWSER PROFILE 입력'); if (confirmation === null) return; await api('reset', { confirmation }); })}>로그인 프로필 초기화…</button></details>
  </section>;
}
