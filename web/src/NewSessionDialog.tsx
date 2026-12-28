import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowRight, Check, ChevronDown, CircleAlert, LoaderCircle, X } from 'lucide-react';
import { isWindows } from './platform';
import type { Health, Provider, SessionDetail } from '../../shared/types';
import type { Effort } from '../../shared/models';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';
import ModelPicker from './ModelPicker';
import { ProviderIcon } from './Icons';
import type { Translate } from './shell-locale';
import { defaultHostCommandMode, type HostCommandMode } from '../../shared/host-command';
import { HostCommandModeField } from './HostCommandModeField';
import { ConnectedFoldersField } from './ConnectedFoldersField';

interface Props {
  health: Health | null;
  setupBlocker?: string;
  onSetup: () => void;
  onTemplates: () => void;
  onClose: () => void;
  t: Translate;
  onCreated: (detail: SessionDetail) => void;
}

export default function NewSessionDialog({ health, setupBlocker, onSetup, onTemplates, onClose, onCreated, t }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const signedIn = health?.providers.find(item => item.configured)?.id;
  const [provider, setProvider] = useState<Provider>(signedIn ?? 'claude');
  const [chosen, setChosen] = useState(false);
  const [model, setModel] = useState<string | undefined>();
  const [effort, setEffort] = useState<Effort | undefined>();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hostMode, setHostMode] = useState<HostCommandMode>(defaultHostCommandMode);
  const [folders, setFolders] = useState('');
  const folderCount = folders.split('\n').filter(line => line.trim()).length;
  const modeLabel = hostMode === 'ask' ? t('매번 묻기', 'Ask every time')
    : hostMode === 'full' ? t('전부 자동', 'Fully automatic')
    : isWindows ? t('폴더 쓰기 자동', 'Automatic writes') : t('샌드박스 자동', 'Automatic sandbox');
  // Retrying the policy must not create another conversation.
  const [created, setCreated] = useState<SessionDetail | null>(null);
  const locked = busy || Boolean(created);
  const readiness = health?.providers.find(item => item.id === provider);
  useEscapeLayer(true, () => { if (!busy) onClose(); }, 'dialog');
  // Health may arrive after the dialog opened: until the user picks one, the default follows the account that is signed in.
  useEffect(() => { if (!locked && !chosen && signedIn) { setProvider(signedIn); setModel(undefined); setEffort(undefined); } }, [locked, chosen, signedIn]);

  useEffect(() => {
    const element = dialog.current;
    const previousFocus = document.activeElement;
    element?.showModal();
    return () => {
      controller.current?.abort();
      element?.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  async function createSession(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    const request = new AbortController();
    controller.current = request;
    try {
      const detail = created ?? await api<SessionDetail>('/api/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.signal,
        body: JSON.stringify({ provider, ...(model && { model }), ...(effort && { effort }), title: title.trim() || (provider === 'claude' ? 'Claude' : 'Codex') }),
      });
      if (request.signal.aborted) return;
      if (created || hostMode !== defaultHostCommandMode || folderCount) {
        try {
          await api<unknown>(`/api/host/${encodeURIComponent(detail.session.id)}/policy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal: request.signal, body: JSON.stringify({ mode: hostMode, folders: folders.split('\n') }) });
        } catch (cause) {
          if (request.signal.aborted) return;
          setCreated(detail);
          setError(t('봇은 만들었지만 폴더와 권한을 저장하지 못했습니다. 설정을 확인하고 다시 저장하세요.', 'Bot created, but folders and permissions could not be saved. Check the settings and try again.') + ` ${errorMessage(cause)}`);
          return;
        }
      }
      onCreated(detail);
    } catch (cause) {
      if (!request.signal.aborted) setError(errorMessage(cause));
    } finally {
      inFlight.current = false;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="modal new-bot-modal" aria-labelledby="new-bot-title" onCancel={event => event.preventDefault()}>
      <div className="modal-heading">
        <h2 id="new-bot-title">{t('새 봇', 'New bot')}</h2>
        <button type="button" className="text-button" onClick={onTemplates} disabled={locked}>{t('저장한 설정 사용', 'Use saved settings')}</button>
        <button className="icon-button" type="button" aria-label={t('새 봇 창 닫기', 'Close new bot')} onClick={onClose} disabled={busy}><X size={19} /></button>
      </div>
      <form onSubmit={createSession}>
        <fieldset className="provider-options" disabled={locked}>
          <legend className="sr-only">{t('에이전트', 'Agent')}</legend>
          {(['claude', 'codex'] as const).map(id => (
            <label className={`provider-option ${provider === id ? 'selected' : ''}`} key={id}>
              <input type="radio" name="provider" value={id} checked={provider === id} onChange={() => { setChosen(true); setProvider(id); setModel(undefined); setEffort(undefined); }} autoFocus={id === provider} />
              <ProviderIcon provider={id} size={30} />
              <span><strong>{id === 'claude' ? 'Claude' : 'Codex'}</strong>{health && <small>{health.providers.find(item => item.id === id)?.configured ? t('연결됨', 'Connected') : t('로그인 필요', 'Sign in required')}</small>}</span>
              {provider === id && <Check size={17} className="provider-check" />}
            </label>
          ))}
        </fieldset>
        <label className="field-label" htmlFor="bot-title">{t('봇 이름', 'Bot name')} <span>{t('선택', 'Optional')}</span></label>
        <input id="bot-title" className="text-input" placeholder={provider === 'claude' ? 'Claude' : 'Codex'} maxLength={120} value={title} onChange={event => setTitle(event.target.value)} disabled={locked} />
        <div className="field-label">{t('모델', 'Model')} <span>{t('나중에 변경 가능', 'Can be changed later')}</span></div>
        <ModelPicker key={provider} provider={provider} model={model} effort={effort} disabled={locked} onChange={(next, level) => { setChosen(true); setModel(next); setEffort(level); }} />
        <details className="new-bot-access">
          <summary>
            <strong>{t('폴더 및 실행 권한', 'Folders and permissions')}</strong>
            <span>{folderCount ? t(`폴더 ${folderCount}개`, `${folderCount} folder(s)`) : t('연결 없음', 'No folders')} · {modeLabel}</span>
            <ChevronDown size={16} aria-hidden />
          </summary>
          <ConnectedFoldersField folders={folders} disabled={busy} onChange={setFolders} t={t} />
          <HostCommandModeField name="new-bot-host-mode" mode={hostMode} sandboxAvailable={navigator.userAgent.includes('Mac')} disabled={busy} onChange={setHostMode} t={t} />
        </details>
        {setupBlocker && <div className="notice warning"><CircleAlert size={16} /><p>
          <strong>{t(`준비 필요: ${setupBlocker}`, `Setup required: ${setupBlocker}`)}</strong><br />
          {t('봇은 만들 수 있지만 메시지를 보내려면 준비를 마쳐야 합니다.', 'Finish setup before sending messages.')}
          <button type="button" className="text-button" disabled={busy} onClick={onSetup}>{t('시스템 상태 열기', 'Open system status')}</button>
        </p></div>}
        {readiness && !readiness.configured && <div className="notice warning"><CircleAlert size={16} /><p>{readiness.detail}<br />{t('실행 전 계정 인증이 필요합니다.', 'Authenticate your account before running.')}</p></div>}
        {error && <div className="notice danger" role="alert"><CircleAlert size={16} /><p>{error}</p></div>}
        <div className="modal-actions">
          <button className="button secondary" type="button" onClick={onClose} disabled={busy}>{created ? t('닫기', 'Close') : t('취소', 'Cancel')}</button>
          <button className="button primary" type="submit" disabled={busy}>{busy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}{busy ? t('저장 중', 'Saving') : created ? t('설정 다시 저장', 'Retry saving') : t('봇 만들기', 'Create bot')}</button>
        </div>
      </form>
    </dialog>
  );
}
