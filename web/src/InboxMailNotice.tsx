import { Fragment } from 'react';
import type { MailResults } from '../../shared/mail-results';
import type { InboxSourceState } from './InboxSources';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';

export function InboxMailNotice({ sources, t, onOpen }: { sources: InboxSourceState; t: Translate; onOpen(page: 'dooray' | 'google' | 'imap'): void }) {
  const { gmail: google, imap } = sources;
  const dooray = sources.dooray?.account;
  const lines: string[] = [];
  let dooraySide = false;
  if (dooray?.status === 'auth_failed' && dooray.error) { lines.push(dooray.error); dooraySide = true; }
  if (dooray?.deliverMail) {
    const before = lines.length;
    if (dooray.mail.state === 'error' && dooray.mail.error) lines.push(dooray.mail.error);
    else if (dooray.inboxPending) lines.push(t('Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 두레이 메일은 그때 전달됩니다.', 'Sign in to Claude or Codex to create the request bot; Dooray mail that arrives meanwhile is delivered then.'));
    if (dooray.webLogin === 'missing') lines.push(t(`두레이 웹 로그인이 없습니다: ${dooray.webLoginOrigin} 로그인을 저장하세요 (설정 › 계정 › 웹 로그인).`, `No Dooray web login saved for ${dooray.webLoginOrigin} (Settings › Accounts › Web logins).`));
    dooraySide ||= lines.length > before;
  }
  for (const account of google?.accounts ?? []) if (account.deliver && account.status !== 'connected' && account.error) lines.push(`${account.email}: ${account.error}`);
  if (google?.inboxPending) lines.push(t('Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 Gmail은 그때 전달됩니다.', 'Sign in to Claude or Codex to create the request bot; Gmail that arrives meanwhile is delivered then.'));
  let googleSide = !!google?.inboxPending || !!google?.accounts.some(account => account.deliver && account.status !== 'connected' && account.error) || !!google && google.results.failed + google.results.cancelled + google.results.expired > 0;
  let imapSide = false;
  for (const account of imap?.accounts ?? []) if (account.deliver && account.status !== 'connected' && account.error) { lines.push(`${account.user}: ${account.error}`); imapSide = true; }
  if (imap?.inboxPending) { lines.push(t('Claude 또는 Codex에 로그인하면 받은 요청 봇이 만들어지고, 그동안 도착한 기타 메일은 그때 전달됩니다.', 'Sign in to Claude or Codex to create the request bot; other mail that arrives meanwhile is delivered then.')); imapSide = true; }
  if (imap && imap.results.failed + imap.results.cancelled + imap.results.expired > 0) imapSide = true;
  const results = [dooray?.results, google?.results, imap?.results].filter((item): item is MailResults => !!item);
  const failed = results.reduce((sum, item) => sum + item.failed + item.cancelled, 0), expired = results.reduce((sum, item) => sum + item.expired, 0);
  if (dooray && (dooray.results.failed + dooray.results.cancelled + dooray.results.expired) > 0) dooraySide = true;
  if (failed) lines.push(t(`최근 24시간 처리에 실패하거나 취소된 메일 ${failed}건 → 연결 화면에서 다시 처리`, `${failed} mail turn(s) failed or were cancelled in the last 24 hours → hand them over again in Connections.`));
  if (expired) lines.push(t(`승인 시간이 지나 실행되지 않은 단계 ${expired}건 (최근 24시간)`, `${expired} step(s) did not run because their approval expired (last 24 hours).`));
  if (!lines.length) return null;
  return <div className="thread-banner" role="status">
    <Icon name="warning" size={14} />
    <span>{lines.map((line, index) => <Fragment key={line}>{index > 0 && <br />}{line}</Fragment>)}</span>
    <button className="text-button" onClick={() => onOpen(dooraySide ? 'dooray' : imapSide && !googleSide ? 'imap' : 'google')}>{t('연결 열기', 'Open connections')}</button>
  </div>;
}
