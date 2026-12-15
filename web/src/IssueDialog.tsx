import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { issueLimits, type IssueDraft, type IssueReport } from '../../shared/issues';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';

/** Error messages of a conversation that already became GitHub issues, keyed by their event. */
export function useIssueReports(sessionId: string | null, revision: number) {
  const [reports, setReports] = useState<IssueReport[]>([]);
  useEffect(() => {
    setReports(current => current.length && current[0]!.sessionId !== sessionId ? [] : current);
    if (!sessionId) return;
    const controller = new AbortController();
    // A failed lookup only hides the "already reported" links; reporting itself still answers 409 for a repeat.
    api<{ reports: IssueReport[] }>(`/api/issues?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setReports(result.reports); }, () => {});
    return () => controller.abort();
  }, [sessionId, revision]);
  return { reports, add: (report: IssueReport) => setReports(current => [...current.filter(item => item.eventId !== report.eventId), report]) };
}

/** What the issue is about: an error message, or the draft the bot wrote in a "GitHub에 제보" turn. */
export type IssueSource = { kind: 'error'; eventId: number } | { kind: 'reply'; turnId: string };

/** Shows what would be posted, lets the user edit it, and posts only after they confirm. */
export default function IssueDialog({ sessionId, source, onClose, onReported, t }: { sessionId: string; source: IssueSource; onClose: () => void; onReported: (report: IssueReport) => void; t: Translate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const [draft, setDraft] = useState<IssueDraft | null>(null);
  /** The message the issue is recorded against: the error itself, or the bot's draft reply. */
  const [eventId, setEventId] = useState(source.kind === 'error' ? source.eventId : 0);
  const sourceKey = source.kind === 'error' ? `error:${source.eventId}` : `reply:${source.turnId}`;
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    const previousFocus = document.activeElement;
    element?.showModal();
    const request = new AbortController();
    const url = source.kind === 'error'
      ? `/api/issues/draft?sessionId=${encodeURIComponent(sessionId)}&eventId=${source.eventId}`
      : `/api/issues/reply-draft?sessionId=${encodeURIComponent(sessionId)}&turnId=${encodeURIComponent(source.turnId)}`;
    api<{ draft: IssueDraft; eventId?: number }>(url, { signal: request.signal })
      .then(result => { if (!request.signal.aborted) { setDraft(result.draft); setTitle(result.draft.title); setBody(result.draft.body); if (result.eventId) setEventId(result.eventId); } })
      .catch(cause => { if (!request.signal.aborted) setError(errorMessage(cause)); });
    return () => {
      request.abort();
      controller.current?.abort();
      element?.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [sessionId, sourceKey]);

  useEscapeLayer(true, () => { if (!busy) onClose(); }, 'dialog');

  async function post(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !draft) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    const request = new AbortController();
    controller.current = request;
    try {
      const { report } = await api<{ report: IssueReport }>(source.kind === 'error' ? '/api/issues' : '/api/issues/reply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.signal,
        body: JSON.stringify({ sessionId, eventId, title, body }),
      });
      if (!request.signal.aborted) onReported(report);
    } catch (cause) {
      if (!request.signal.aborted) setError(errorMessage(cause));
    } finally {
      inFlight.current = false;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  const existing = draft?.existing;
  return (
    <dialog ref={dialog} className="modal issue-modal" aria-labelledby="issue-title" onCancel={event => event.preventDefault()}>
      <div className="modal-heading">
        <div><h2 id="issue-title">{t('GitHub 이슈로 등록', 'Report as GitHub issue')}</h2></div>
        <button className="icon-button" type="button" aria-label={t('이슈 등록 창 닫기', 'Close issue report')} onClick={onClose} disabled={busy}><Icon name="close" size={18} /></button>
      </div>
      {!draft && !error && <p className="issue-loading" role="status"><Icon name="loading" size={16} />{t('보낼 내용을 준비하고 있습니다', 'Preparing the report')}</p>}
      {draft && <form onSubmit={post}>
        <p className="modal-description">{existing
          ? t(`같은 오류의 열린 이슈 #${existing.number}가 ${draft.repo}에 있습니다. 새로 만들지 않고 아래 내용을 댓글로 추가합니다.`, `${draft.repo} already has open issue #${existing.number} for this error. The text below is added to it as a comment instead of opening a new issue.`)
          : t(`${draft.repo}에 아래 내용으로 이슈를 만듭니다.`, `Opens an issue in ${draft.repo} with the text below.`)}</p>
        {!existing && <>
          <label className="field-label" htmlFor="issue-report-title">{t('제목', 'Title')}</label>
          <input id="issue-report-title" className="text-input" value={title} maxLength={issueLimits.titleChars} onChange={event => setTitle(event.target.value)} disabled={busy} />
        </>}
        <label className="field-label" htmlFor="issue-report-body">{t('내용', 'Body')} <span>{t('보내기 전에 고칠 수 있습니다', 'Editable before sending')}</span></label>
        <textarea id="issue-report-body" className="text-input" value={body} maxLength={issueLimits.bodyChars} onChange={event => setBody(event.target.value)} disabled={busy} spellCheck={false} autoFocus />
        <p className="field-hint">{source.kind === 'error'
          ? t('오류 문구, 발생 시각, 직전 도구 이름, 앱 버전만 넣었습니다. 대화 내용과 파일은 들어가지 않습니다. 오류 문구에 남기면 안 되는 내용이 있으면 지우고 보내세요.', 'Only the error text, its time, the names of the tools that ran before it and the app version are included. The conversation and files are not. Remove anything in the error text that should not be shared.')
          : t('봇이 스레드 대화로 쓴 초안에 앱 버전을 붙였습니다. 공개하면 안 되는 내용이 있으면 지우고 보내세요.', 'The bot wrote this draft from the thread; the app version is added. Remove anything that should not be public before sending.')}</p>
        {error && <div className="notice danger" role="alert"><Icon name="error" size={16} /><p>{error}</p></div>}
        <div className="modal-actions">
          <button className="button secondary" type="button" onClick={onClose} disabled={busy}>{t('취소', 'Cancel')}</button>
          <button className="button primary" type="submit" disabled={busy || !body.trim() || (!existing && !title.trim())}><Icon name={busy ? 'loading' : 'bug'} size={16} />{busy ? t('등록하는 중', 'Reporting') : existing ? t('댓글로 추가', 'Add comment') : t('이슈 등록', 'Create issue')}</button>
        </div>
      </form>}
      {!draft && error && <>
        <div className="notice danger" role="alert"><Icon name="error" size={16} /><p>{error}</p></div>
        <div className="modal-actions"><button className="button secondary" type="button" onClick={onClose}>{t('닫기', 'Close')}</button></div>
      </>}
    </dialog>
  );
}
