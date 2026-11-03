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
        if (separator < 1) throw new Error('Secret mappings use ENV_NAME=saved-secret-id, one per line. Never paste secret values.');
        env[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
      }
      const body = kind === 'command' ? { command, cwd, timeoutMs, outputLimit, secretEnv: env } : { direction, hostPath, workspacePath, overwrite };
      const response = await api<HostResult>(`/api/host/${encodeURIComponent(sessionId)}/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: active.signal });
      setResult(response.content.filter(item => item.type === 'text').map(item => item.text || '').join('\n'));
      if (response.isError) setError(label('Host command did not complete successfully.', '호스트 명령을 정상적으로 완료하지 못했습니다.'));
    } catch (cause) { setError(active.signal.aborted ? label('Request cancelled.', '요청을 취소했습니다.') : errorMessage(cause)); }
    finally { controller.current = null; setBusy(false); }
  };
  return <section className="native-panel" aria-label={label('Host access', '호스트 접근')}>
    <h2><Icon name="terminal-rectangle" size={20} />{label('Approved host access', '승인된 호스트 접근')}</h2>
    <p>{label('These operations run on your actual computer, outside the bot sandbox. Every request uses the same approval queue as agent tools. Only an explicitly saved exact-request policy can bypass a prompt. Review the full command and paths before allowing.', '이 작업은 봇 샌드박스 밖의 실제 컴퓨터에서 실행됩니다. 모든 요청은 에이전트 도구와 동일한 승인 절차를 거칩니다. 명시적으로 저장한 정확한 요청 정책만 프롬프트를 생략할 수 있습니다. 전체 명령과 경로를 확인하세요.')}</p>
    {error && <p role="alert" className="native-error">{error}</p>}
    <form onSubmit={event => { event.preventDefault(); void request('command'); }}><fieldset disabled={busy}><legend>{label('Host command', '호스트 명령')}</legend>
      <label>{label('Absolute working directory (specific folder)', '절대 작업 디렉토리 (특정 폴더)')}<input required value={cwd} onChange={event => setCwd(event.target.value)} placeholder="/absolute/path/to/project" /></label>
      <label>{label('Full shell command', '전체 셸 명령')}<textarea required rows={4} value={command} onChange={event => setCommand(event.target.value)} spellCheck={false} /></label>
      <p>{label('Executed exactly as /bin/sh -c <command>; no extra shell arguments. Commands are not sandboxed. Do not paste passwords or tokens.', '/bin/sh -c <명령>으로 실행하며 추가 셸 인수를 넣지 않습니다. 명령은 샌드박스로 제한되지 않습니다. 비밀번호나 토큰을 붙여넣지 마세요.')}</p>
      <label>{label('Timeout (milliseconds)', '시간 제한 (밀리초)')}<input type="number" min="100" max="120000" value={timeoutMs} onChange={event => setTimeoutMs(Number(event.target.value))} /></label>
      <label>{label('Output limit (bytes)', '출력 제한 (바이트)')}<input type="number" min="1024" max="262144" value={outputLimit} onChange={event => setOutputLimit(Number(event.target.value))} /></label>
      <label>{label('Secret references (optional, ENV_NAME=saved-secret-id)', '비밀 참조 (선택, ENV_NAME=저장된-비밀-ID)')}<textarea rows={2} value={secretEnv} onChange={event => setSecretEnv(event.target.value)} spellCheck={false} placeholder="API_KEY=saved-secret-id" /></label>
      <p>{label('Create a secret in Connected Apps first. Only its ID is shown in the approval; its value is injected after approval and redacted from returned output.', '먼저 연결된 앱에서 비밀을 저장하세요. 승인에는 ID만 표시되고 값은 승인 후 주입되며 반환 출력에서 제거됩니다.')}</p>
      <button type="submit">{label('Request command approval', '명령 승인 요청')}</button>
    </fieldset></form>
    <form onSubmit={event => { event.preventDefault(); void request('transfer'); }}><fieldset disabled={busy}><legend><Icon name="arrow-swap" size={16} /> {label('Explicit file transfer', '명시적 파일 전송')}</legend>
      <label>{label('Direction', '방향')}<select value={direction} onChange={event => setDirection(event.target.value)}><option value="to-workspace">{label('Host → workspace', '호스트 → 작업 공간')}</option><option value="from-workspace">{label('Workspace → host', '작업 공간 → 호스트')}</option></select></label>
      <label>{label('Absolute host file path', '호스트 파일 절대 경로')}<input required value={hostPath} onChange={event => setHostPath(event.target.value)} /></label>
      <label>{label('Workspace-relative file path', '작업 공간 기준 파일 경로')}<input required value={workspacePath} onChange={event => setWorkspacePath(event.target.value)} /></label>
      <label className="native-check"><input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.target.checked)} />{label('Explicitly allow overwriting the destination file', '대상 파일 덮어쓰기 명시적 허용')}</label>
      <p>{label('Single regular files, up to 100 MiB. Parent folders must already exist. No folder mounts or workspace symlink escapes.', '100 MiB 이하의 일반 파일 하나만 전송합니다. 상위 폴더가 존재해야 합니다. 폴더 마운트와 작업 공간 심볼릭 링크 탈출은 허용하지 않습니다.')}</p>
      <button type="submit">{label('Request transfer approval', '전송 승인 요청')}</button>
    </fieldset></form>
    {busy && <div role="status"><p>{label('Waiting for approval or host execution. Open Approvals to decide.', '승인 또는 호스트 실행을 기다리는 중입니다. 승인 메뉴에서 결정하세요.')}</p><button onClick={() => controller.current?.abort()}>{label('Cancel request', '요청 취소')}</button></div>}
    {result && <pre className="native-output" aria-label={label('Redacted host output', '비밀이 제거된 호스트 출력')}>{result}</pre>}
  </section>;
}
