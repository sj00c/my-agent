import type { Skill } from '../shared/automation.js';
import type { MailSource } from '../shared/mail-owners.js';
import type { FeatureContext } from './feature-context.js';
import { classifyTool, toolGroupDefinitions, toolGroupSettings } from './tool-groups.js';
import { mailOwnersApi } from './mail-owners.js';

const goals = ['goal_set', 'goal_check'];
const research = [...goals, 'web_search', 'web_fetch', 'verify_sources'];
const required = new Map<string, string[]>([
  ['contribute-issue', ['contribution_search', 'contribution_issue']],
  ['contribute-pr', ['contribution_search', 'contribution_pr']],
  ['hwp', [...goals, 'hwp_report']], ['form', ['office_inspect', 'office_fill']],
  ['research', research], ['report', [...research, 'hwp_report']],
  ['verify', ['verify_sources']], ['dooray', ['dooray_search']], ['mail', goals],
]);
const mailTools: Record<MailSource, string[]> = {
  gmail: ['gmail_read', 'gmail_draft'], imap: ['imap_read', 'imap_draft'], dooray: ['dooray_mail_read', 'dooray_mail_draft'],
};

/** Resolve against the current bridge, not the set of tools registered at startup. */
export function skillReadiness(context: FeatureContext, isBuiltin: (skill: Skill) => boolean,
  connected: (source: MailSource, id?: string) => boolean) {
  const groups = toolGroupSettings(context.store.db);
  return (sessionId: string, turnId?: string) => {
    const visible = groups.visibility(context, sessionId, turnId);
    const submission = turnId ? context.submission(turnId) : undefined;
    const key = submission?.mailKey;
    const source = submission?.receivedMail?.source ?? (key?.startsWith('gmail:') ? 'gmail' : key?.startsWith('imap:') ? 'imap' : key?.startsWith('mail:') ? 'dooray' : undefined);
    const has = (name: string) => {
      const tool = context.tools.get(name);
      return tool !== undefined && visible(tool);
    };
    return (skill: Skill): string | undefined => {
      if (!skill.enabled) return '이 스킬은 꺼져 있습니다.';
      if (skill.sessionIds && !skill.sessionIds.includes(sessionId)) return '이 봇에 적용되지 않은 스킬입니다.';
      if (!isBuiltin(skill)) return;
      const missing = required.get(skill.name)?.find(name => !has(name));
      if (missing) {
        const group = classifyTool(missing);
        if (group && !groups.allows(sessionId, missing)) return `봇 설정에서 ${toolGroupDefinitions[group].label} 기능을 켜세요.`;
        if (group === 'documents') return '문서 도구를 사용할 수 없습니다. Python과 python-hwpx 설치를 확인하세요.';
        if (group === 'dooray') return '두레이 계정 연결을 확인하세요.';
        return `${missing} 도구를 사용할 수 없습니다. 봇 설정을 확인하세요.`;
      }
      if (source && ['mail', 'report', 'research'].includes(skill.name)) {
        const account = submission?.receivedMail?.account ?? submission?.doorayMemberId ?? (key && mailOwnersApi(context).owner(key)?.account);
        if (!account || !connected(source, account) || !has(mailTools[source][0]!) || (skill.name === 'mail' && !has(mailTools[source][1]!))) {
          return '수신 계정의 연결 및 봇의 메일 기능 설정을 확인하세요. 다른 계정으로 대체하지 않습니다.';
        }
      } else if (skill.name === 'mail' && !(Object.keys(mailTools) as MailSource[]).some(provider => mailTools[provider].every(has) && connected(provider))) {
        return '같은 메일 계정에서 읽기와 초안 저장이 필요합니다. 봇 설정과 계정 연결을 확인하세요.';
      }
    };
  };
}


