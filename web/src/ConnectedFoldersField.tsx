import { useCallback, useEffect, useRef, useState } from 'react';
import { watchFeatures } from './activity';
import { isWindows } from './platform';
import type { HostCommandPolicy } from '../../shared/host-command';
import type { Translate } from './shell-locale';
import './host-command-mode.css';

const korean: Translate = ko => ko;
const placeholder: [string, string] = isWindows ? ['예: C:\\Users\\이름\\Documents\\프로젝트', 'e.g. C:\\Users\\name\\Documents\\project'] : ['예: ~/Documents/프로젝트', 'e.g. ~/Documents/project'];

/** The bot's connected folders (host_command_policy.folders). `folders` is the editable text, one path per line. */
export function ConnectedFoldersField({ folders, disabled, dirty, onChange, onSave, t }: {
  folders: string; disabled?: boolean; t: Translate; onChange: (text: string) => void;
  /** Shown as a save button (bot settings); the new-bot dialog saves with the bot instead. */
  onSave?: () => void; dirty?: boolean;
}) {
  return <fieldset className="connected-folders" disabled={disabled}>
    <legend>{t('연결된 폴더', 'Connected folders')}</legend>
    <label>{t('폴더 (한 줄에 하나, 선택)', 'Folders (one per line, optional)')}
      <textarea rows={3} value={folders} placeholder={t(...placeholder)} onChange={event => onChange(event.target.value)} />
    </label>
    <small>{t('봇이 이 폴더들의 파일을 읽고 고칠 수 있음 / 결과물 사본이 첫 폴더의 output/날짜/ 에도 저장됨 (서류함에도 저장) / 자격 증명·.env·키 파일은 읽지 못함', 'The bot can read and change files in these folders / Results are also copied to the first folder\'s output/<date>/ (and filed in the cabinet) / Credentials, .env and key files cannot be read')}</small>
    {onSave && <button type="button" disabled={!dirty} onClick={onSave}>{t('연결된 폴더 저장', 'Save connected folders')}</button>}
  </fieldset>;
}

/** ConnectedFoldersField bound to one bot: loads and saves through the host policy API and follows 'approvals' changes. */
export function BotConnectedFolders({ sessionId, t = korean }: { sessionId: string; t?: Translate }) {
  const [policy, setPolicy] = useState<HostCommandPolicy | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef(sessionId);
  current.current = sessionId;
  const url = `/api/host/${encodeURIComponent(sessionId)}/policy`;
  const call = useCallback(async (init?: RequestInit, signal?: AbortSignal) => {
    const response = await fetch(url, { ...init, signal });
    const data = await response.json() as HostCommandPolicy & { error?: string };
    if (!response.ok) throw new Error(data.error || '연결된 폴더를 처리하지 못했습니다.');
    return data;
  }, [url]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const value = await call(undefined, signal);
      if (!signal?.aborted && current.current === sessionId) { setPolicy(value); setError(''); }
    } catch (cause) { if (!signal?.aborted && current.current === sessionId) setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [call, sessionId]);
  useEffect(() => {
    setPolicy(null); setDraft(null); setError('');
    const controller = new AbortController();
    void refresh(controller.signal);
    const stop = watchFeatures((topic, id) => { if (topic === 'approvals' && (id === undefined || id === sessionId)) void refresh(controller.signal); }, () => void refresh(controller.signal));
    return () => { controller.abort(); stop(); };
  }, [refresh, sessionId]);
  const save = async () => {
    if (draft === null) return;
    setBusy(true); setError('');
    try {
      const saved = await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folders: draft.split('\n') }) });
      if (current.current === sessionId) { setPolicy(saved); setDraft(null); }
    } catch (cause) { if (current.current === sessionId) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current.current === sessionId) setBusy(false); }
  };
  return <section aria-label={t('연결된 폴더', 'Connected folders')}>
    {error && <p className="notice danger" role="alert">{error}</p>}
    {policy ? <ConnectedFoldersField folders={draft ?? policy.folders.join('\n')} dirty={draft !== null} disabled={busy} onChange={setDraft} onSave={() => void save()} t={t} />
      : !error && <p role="status">{t('연결된 폴더를 불러오는 중…', 'Loading connected folders…')}</p>}
  </section>;
}
