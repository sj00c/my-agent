import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowRight, Check, CircleAlert, LoaderCircle, X } from 'lucide-react';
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
  onClose: () => void;
  t: Translate;
  onCreated: (detail: SessionDetail) => void;
}

export default function NewSessionDialog({ health, onClose, onCreated, t }: Props) {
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
  // Set when the bot exists but saving its host-command setting failed: the next submit only continues to it.
  const [created, setCreated] = useState<SessionDetail | null>(null);
  const readiness = health?.providers.find(item => item.id === provider);
  useEscapeLayer(true, () => { if (!busy) onClose(); }, 'dialog');
  // Health may arrive after the dialog opened: until the user picks one, the default follows the account that is signed in.
  useEffect(() => { if (!chosen && signedIn) { setProvider(signedIn); setModel(undefined); setEffort(undefined); } }, [chosen, signedIn]);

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
    if (created) { onCreated(created); return; }
    inFlight.current = true;
    setBusy(true);
    setError('');
    const request = new AbortController();
    controller.current = request;
    try {
      const detail = await api<SessionDetail>('/api/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.signal,
        body: JSON.stringify({ provider, ...(model && { model }), ...(effort && { effort }), title: title.trim() || (provider === 'claude' ? 'Claude' : 'Codex') }),
      });
      if (request.signal.aborted) return;
      if ((hostMode !== defaultHostCommandMode || folders.trim())) {
        try {
          await api<unknown>(`/api/host/${encodeURIComponent(detail.session.id)}/policy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal: request.signal, body: JSON.stringify({ mode: hostMode, folders: folders.split('\n') }) });
        } catch (cause) {
          if (request.signal.aborted) return;
          setCreated(detail);
          setError(t(`대화는 만들었지만 실행 설정(방식·연결된 폴더)을 저장하지 못했습니다. 기본값(연결된 폴더 없이 샌드박스 자동)으로 시작하니 승인 패널의 실행 방식과 봇 설정 › 연결된 폴더에서 다시 정하세요. ${errorMessage(cause)}`, `The conversation was created, but its run setting (mode and connected folders) was not saved. It starts with the default (sandboxed, no connected folder); set the mode in the approval panel and the folders in Bot settings › Connected folders. ${errorMessage(cause)}`));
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
        <div><h2 id="new-bot-title">{t('새 대화', 'New conversation')}</h2></div>
        <button className="icon-button" type="button" aria-label={t('새 대화 창 닫기', 'Close new conversation')} onClick={onClose} disabled={busy}><X size={19} /></button>
      </div>
      <p className="modal-description">{t('함께 작업할 에이전트와 모델을 선택하세요.', 'Choose the agent and model to work with.')}</p>
      <form onSubmit={createSession}>
        <fieldset className="provider-options" disabled={busy}>
          <legend>{t('에이전트', 'Agent')}</legend>
          {(['claude', 'codex'] as const).map(id => (
            <label className={`provider-option ${provider === id ? 'selected' : ''}`} key={id}>
              <input type="radio" name="provider" value={id} checked={provider === id} onChange={() => { setChosen(true); setProvider(id); setModel(undefined); setEffort(undefined); }} autoFocus={id === provider} />
              <ProviderIcon provider={id} size={38} />
              <span><strong>{id === 'claude' ? 'Claude Agent' : 'Codex'}</strong><small>{id === 'claude' ? 'Anthropic Agent SDK' : 'OpenAI Codex SDK'}</small></span>
              {provider === id && <Check size={17} className="provider-check" />}
            </label>
          ))}
        </fieldset>
        <label className="field-label" htmlFor="bot-title">{t('대화 이름', 'Conversation name')} <span>{t('선택', 'Optional')}</span></label>
        <input id="bot-title" className="text-input" placeholder={t('이름', 'Name')} maxLength={120} value={title} onChange={event => setTitle(event.target.value)} disabled={busy} />
        <div className="field-label">{t('모델', 'Model')} <span>{t('다음 메시지에 사용할 엔진', 'Engine for the next message')}</span></div>
        <ModelPicker key={provider} provider={provider} model={model} effort={effort} disabled={busy} onChange={(next, level) => { setModel(next); setEffort(level); }} />
        <p className="field-hint">{t('대화와 파일은 이 작업 공간에 저장됩니다. 모델은 실행이 끝난 뒤에도 변경할 수 있습니다.', 'Conversations and files remain in this workspace. You can change the model between turns.')}</p>
        <p className="field-hint">{t('명령·파일 도구는 Docker 컨테이너에서 실행됩니다. 추가 로컬 기능은 승인 정책에 따릅니다.', 'Command and file tools execute in Docker. Additional local capabilities follow the approval policy.')}</p>
        <ConnectedFoldersField folders={folders} disabled={busy || Boolean(created)} onChange={setFolders} t={t} />
        <HostCommandModeField name="new-bot-host-mode" mode={hostMode} sandboxAvailable={navigator.userAgent.includes('Mac')} disabled={busy || Boolean(created)} onChange={setHostMode} t={t} />
        {readiness && !readiness.configured && <div className="notice warning"><CircleAlert size={16} /><p>{readiness.detail}<br />{t('실행 전 계정 인증이 필요합니다.', 'Authenticate your account before running.')}</p></div>}
        {error && <div className="notice danger" role="alert"><CircleAlert size={16} /><p>{error}</p></div>}
        <div className="modal-actions"><button className="button secondary" type="button" onClick={onClose} disabled={busy}>{t('취소', 'Cancel')}</button><button className="button primary" type="submit" disabled={busy}>{busy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}{busy ? t('만드는 중', 'Creating') : created ? t('만든 대화로 계속', 'Continue to the conversation') : t('대화 시작', 'Start conversation')}</button></div>
      </form>
    </dialog>
  );
}
