/**
 * Task completions show only the status and session name. For other bot activity, routine events, updates, setup and sign-in the title names who (the bot, or My-bot);
 * sweep, suggestion, reconnect and mail-owner notices use the event and count as the title. The first line is what happened
 * ("<state>: <what>"), a second line only a deadline, a reason or what to do. Never the conversation, the mail or the reply.
 */

export interface NotificationSetting {
  enabled?: boolean;
  bot?: string;
  source?: 'user' | 'routine' | 'mail' | 'other';
  routine?: string | null;
  mail?: { title: string; deadline: string | null } | null;
  /** The waiting approval's tool, as the approval card names it. */
  approval?: string | null;
}

export interface Notice { title: string; body: string; groupId: string; id?: string; icon?: string }

/** Grouped per bot, one per kind so a newer one replaces the older. */
export function activityNotice(sessionId: string, kind: 'completed' | 'approval', setting: NotificationSetting, ko: boolean, due: (deadline: string) => string): Notice | null {
  const base = { title: setting.bot || 'My-bot', groupId: sessionId, id: `${sessionId}:${kind}` };
  if (kind === 'approval') {
    const label = ko ? '승인 대기' : 'Waiting for approval';
    return { ...base, body: setting.approval ? `${label}: ${setting.approval}` : label };
  }
  if (setting.source === 'mail') {
    // A mail turn that filed no request (a notice, an ad) only counts as unread.
    if (!setting.mail) return null;
    const deadline = setting.mail.deadline ? `\n${ko ? '마감' : 'Due'} ${due(setting.mail.deadline)}` : '';
    return { ...base, body: `${ko ? '회신 초안 준비' : 'Reply draft ready'}: ${setting.mail.title}${deadline}` };
  }
  if (setting.source === 'routine') {
    const label = ko ? '정기 실행 완료' : 'Routine finished';
    return { ...base, body: setting.routine ? `${label}: ${setting.routine}` : label };
  }
  return { ...base, title: ko ? '작업 완료' : 'Task complete', body: base.title, icon: 'task-complete.png' };
}

export interface CabinetSweepNotice { at: string; closed: { title: string; reason: string }[] }

const SWEEP_GROUP = 'cabinet-sweep';
const SWEEP_LINES = 3;

/** The auto-cleanup of 받은 요청: up to three closed requests with their reason, then the rest as a count. */
export function sweepNotice(sweep: CabinetSweepNotice, ko: boolean): Notice | null {
  if (!sweep.closed.length) return null;
  const lines = sweep.closed.slice(0, SWEEP_LINES).map(entry => `- ${entry.title} (${entry.reason})`);
  const rest = sweep.closed.length - SWEEP_LINES;
  if (rest > 0) lines.push(ko ? `외 ${rest}건` : `+${rest} more`);
  return { title: ko ? `받은 요청 ${sweep.closed.length}건 자동 정리` : `${sweep.closed.length} ${sweep.closed.length === 1 ? 'request' : 'requests'} closed automatically`, body: lines.join('\n'), groupId: SWEEP_GROUP };
}

/** Events a routine did not run (over a limit, condition not checked…): titled with the bot, one per bot replacing the older. */
export function routineEventNotice(notice: { sessionId: string; bot: string; text: string }): Notice {
  return { title: notice.bot || 'My-bot', body: notice.text, groupId: notice.sessionId, id: `${notice.sessionId}:routine-events` };
}

/**
 * Mail ownership changes the user should know (newest first): a mail handed back to the 받은 요청 bot, or a routine run that
 * failed after acting. Up to three `<제목> (<이유>)` lines, then the rest as a count; one notice replacing the older.
 */
export function mailOwnerNotice(entries: { subject: string; reason: string }[], ko: boolean): Notice | null {
  if (!entries.length) return null;
  const lines = entries.slice(0, SWEEP_LINES).map(entry => `- ${entry.subject || (ko ? '(제목 없음)' : '(no subject)')} (${entry.reason})`);
  if (entries.length > SWEEP_LINES) lines.push(ko ? `외 ${entries.length - SWEEP_LINES}건` : `+${entries.length - SWEEP_LINES} more`);
  return { title: ko ? `메일 처리 변경 ${entries.length}건` : `${entries.length} mail handling ${entries.length === 1 ? 'change' : 'changes'}`, body: lines.join('\n'), groupId: 'my-bot', id: 'my-bot:mail-owners' };
}

/** New 다시 연결 cards (a card offered again counts too): up to three titles, then the rest as a count; one notice replacing the older. */
export function initiativeNotice(titles: string[], ko: boolean): Notice | null {
  if (!titles.length) return null;
  const lines = titles.slice(0, SWEEP_LINES).map(title => `- ${title}`);
  if (titles.length > SWEEP_LINES) lines.push(ko ? `외 ${titles.length - SWEEP_LINES}건` : `+${titles.length - SWEEP_LINES} more`);
  return { title: ko ? `다시 연결 필요 ${titles.length}건` : `${titles.length} to reconnect`, body: lines.join('\n'), groupId: 'my-bot', id: 'my-bot:initiative' };
}

/** New cards a bot proposed on its own (routine or trigger suggestions): up to three titles, then a count; one notice per bot replacing the older. */
export function suggestionNotice(sessionId: string, titles: string[], ko: boolean): Notice | null {
  if (!titles.length) return null;
  const lines = titles.slice(0, SWEEP_LINES).map(title => `- ${title}`);
  if (titles.length > SWEEP_LINES) lines.push(ko ? `외 ${titles.length - SWEEP_LINES}건` : `+${titles.length - SWEEP_LINES} more`);
  return { title: ko ? `새 제안 ${titles.length}건` : `${titles.length} new ${titles.length === 1 ? 'suggestion' : 'suggestions'}`, body: lines.join('\n'), groupId: sessionId, id: `${sessionId}:initiative` };
}

/** Show the target version, not a raw Git subject or the currently installed version. */
export function updateNotice(subject: string, ko: boolean): Notice {
  const version = /^My-bot v?(\d+\.\d+\.\d+)(?:\s|$)/i.exec(subject.trim())?.[1];
  const product = version ? `My-bot ${version}` : 'My-bot';
  return {
    title: ko ? `${product} 업데이트` : `${product} update available`,
    body: ko ? '앱 상단의 ‘업데이트’를 눌러 설치하세요.' : 'Select Update at the top of the app to install.',
    groupId: 'my-bot', id: 'my-bot:update',
  };
}
