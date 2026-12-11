import type { MailResults } from '../../shared/mail-results';
import { Icon } from './Icon';
import './dooray-panel.css';

/** How the turns handed to bots in the last 24 hours ended, with the button that hands failed mail over again. Counts come from the server. */
export function MailResultsNotice({ results, busy, onReprocess }: { results: MailResults; busy: boolean; onReprocess(): void }) {
  const bad = results.failed + results.cancelled;
  if (results.running + results.completed + bad + results.expired === 0) return null;
  return <ul className="dooray-streams mail-results" aria-label="최근 24시간 처리 결과">
    <li className={bad ? 'error' : undefined}>
      <Icon name={bad ? 'warning' : 'check-circle'} size={14} />
      <span><strong>최근 24시간</strong> 완료 {results.completed}건{results.running ? ` · 진행 중 ${results.running}건` : ''}{results.failed ? ` · 실패 ${results.failed}건` : ''}{results.cancelled ? ` · 취소 ${results.cancelled}건` : ''}</span>
    </li>
    {results.expired > 0 && <li className="error"><Icon name="clock" size={14} /><span><strong>승인 만료 {results.expired}건</strong> 10분 안에 답하지 않아 승인이 필요한 단계(초안 저장·발송 등)가 실행되지 않았습니다.</span></li>}
    {results.retryable > 0 && <li><button type="button" disabled={busy} onClick={onReprocess}><Icon name="refresh" size={14} />실패·취소한 메일 {results.retryable}건 다시 처리</button></li>}
  </ul>;
}
