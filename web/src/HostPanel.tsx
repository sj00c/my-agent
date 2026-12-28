import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import { api, errorMessage } from './use-session';
import './native-features.css';

interface HostResult { content: { type: string; text?: string }[]; isError?: boolean }
export function HostPanel({ sessionId }: { sessionId: string }) {
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(30_000);
  const [outputLimit, setOutputLimit] = useState(32_768);
  const [secretEnv, setSecretEnv] = useState('');
  const [direction, setDirection] = useState('to-workspace');
  const [hostPath, setHostPath] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const controller = useRef<AbortController | null>(null);
  const [locale, setLocale] = useState('ko');
  const label = (en: string, ko: string) => locale === 'ko' ? ko : en;
  useEffect(() => {
    void api<{ locale: string }>('/api/preferences').then(value => setLocale(value.locale)).catch(() => undefined);
    const changed = (event: Event) => setLocale((event as CustomEvent<{ locale: string }>).detail.locale);
    window.addEventListener('my-bot:preferences', changed);
    return () => { controller.current?.abort(); window.removeEventListener('my-bot:preferences', changed); };
  }, [sessionId]);
  const request = async (kind: 'command' | 'transfer') => {
    if (controller.current) return;
    setError(''); setResult('');
    const active = new AbortController(); controller.current = active; setBusy(true);
    try {
      const env: Record<string, string> = {};
      if (kind === 'command') for (const line of secretEnv.split('\n').filter(value => value.trim())) {
        const separator = line.indexOf('=');
        if (separator < 1) throw new Error(label('One per line as ENV_NAME=secret-id · never paste the value itself', '한 줄에 하나, 환경변수명=비밀값 ID 형식 · 값 자체는 입력 금지'));
        env[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
      }
      const body = kind === 'command' ? { command, cwd, timeoutMs, outputLimit, secretEnv: env } : { direction, hostPath, workspacePath, overwrite };
      const response = await api<HostResult>(`/api/host/${encodeURIComponent(sessionId)}/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: active.signal });
      setResult(response.content.filter(item => item.type === 'text').map(item => item.text || '').join('\n'));
      if (response.isError) setError(label('The command did not complete', '명령을 정상 완료하지 못함'));
    } catch (cause) { setError(active.signal.aborted ? label('Request cancelled', '요청 취소됨') : errorMessage(cause)); }
    finally { controller.current = null; setBusy(false); }
  };
  return <section className="native-panel" aria-label={label('Local access', '로컬 접근')}>
    <h2><Icon name="terminal-rectangle" size={20} />{label('Local files & commands', '로컬 파일과 명령')}</h2>
    <p>{label('Runs on this computer, outside the bot sandbox', '이 컴퓨터에서 직접 실행 (봇 샌드박스 밖)')}</p>
    <p>{label('Every request needs approval · check the full command and paths before allowing', '모든 요청은 승인 필요 · 명령·경로 전체 확인 후 허용')}</p>
    {error && <p role="alert" className="native-error">{error}</p>}
    <form onSubmit={event => { event.preventDefault(); void request('command'); }}><fieldset disabled={busy}><legend>{label('Run a command', '명령 실행')}</legend>
      <label>{label('Working folder (absolute path)', '작업 폴더 (절대 경로)')}<input required value={cwd} onChange={event => setCwd(event.target.value)} placeholder="/absolute/path/to/project" /></label>
      <label>{label('Command (full text)', '명령 (전체)')}<textarea required rows={4} value={command} onChange={event => setCommand(event.target.value)} spellCheck={false} /></label>
      <p>{label('No sandbox · never enter passwords or tokens', '샌드박스 없이 실행됨 · 비밀번호·토큰 입력 금지')}</p>
      <label>{label('Time limit (ms)', '시간 제한 (ms)')}<input type="number" min="100" max="120000" value={timeoutMs} onChange={event => setTimeoutMs(Number(event.target.value))} /></label>
      <label>{label('Output limit (bytes)', '출력 제한 (바이트)')}<input type="number" min="1024" max="262144" value={outputLimit} onChange={event => setOutputLimit(Number(event.target.value))} /></label>
      <label>{label('Secret values (optional, ENV_NAME=secret-id)', '비밀값 연결 (선택, 환경변수명=비밀값 ID)')}<textarea rows={2} value={secretEnv} onChange={event => setSecretEnv(event.target.value)} spellCheck={false} placeholder="API_KEY=saved-secret-id" /></label>
      <p>{label('Save the value first in Accounts & authentication · approval shows only the ID · the value is injected after approval and removed from the output', '계정 및 인증 페이지에서 먼저 저장 · 승인 화면에는 ID만 표시 · 값은 승인 후 주입되고 출력에서 제거됨')}</p>
      <button type="submit">{label('Request approval', '승인 요청')}</button>
    </fieldset></form>
    <form onSubmit={event => { event.preventDefault(); void request('transfer'); }}><fieldset disabled={busy}><legend><Icon name="arrow-swap" size={16} /> {label('Transfer a file', '파일 전송')}</legend>
      <label>{label('Direction', '방향')}<select value={direction} onChange={event => setDirection(event.target.value)}><option value="to-workspace">{label('Computer → workspace', '컴퓨터 → 작업 공간')}</option><option value="from-workspace">{label('Workspace → computer', '작업 공간 → 컴퓨터')}</option></select></label>
      <label>{label('Computer file (absolute path)', '컴퓨터의 파일 (절대 경로)')}<input required value={hostPath} onChange={event => setHostPath(event.target.value)} /></label>
      <label>{label('Workspace file (relative path)', '작업 공간의 파일 (상대 경로)')}<input required value={workspacePath} onChange={event => setWorkspacePath(event.target.value)} /></label>
      <label className="native-check"><input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.target.checked)} />{label('Allow overwriting the destination file', '대상 파일 덮어쓰기 허용')}</label>
      <p>{label('One regular file, up to 100 MiB · the parent folder must exist · no folder mounts', '일반 파일 1개, 최대 100 MiB · 상위 폴더가 있어야 함 · 폴더 마운트 불가')}</p>
      <button type="submit">{label('Request approval', '승인 요청')}</button>
    </fieldset></form>
    {busy && <div role="status"><p>{label('Waiting for approval or execution · decide in the bot’s Approvals tab', '승인 또는 실행 대기 중 · 봇 설정 → 승인 요청에서 결정')}</p><button onClick={() => controller.current?.abort()}>{label('Cancel request', '요청 취소')}</button></div>}
    {result && <pre className="native-output" aria-label={label('Output with secrets removed', '비밀값이 제거된 출력')}>{result}</pre>}
  </section>;
}
