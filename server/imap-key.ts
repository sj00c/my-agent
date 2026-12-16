import { FeatureError } from './feature-context.js';

/** `imap:<accountId>:<uidValidity>:<uid>`: the one key of a mail for the claim, the request, the turn and the tools. */
export const imapMailKey = (accountId: string, uidValidity: string, uid: number) => `imap:${accountId}:${uidValidity}:${uid}`;
const KEY = /^imap:([A-Za-z0-9-]{1,64}):([0-9]{1,20}):([0-9]{1,12})$/;
export function parseImapMailKey(value: unknown): { accountId: string; uidValidity: string; uid: number } {
  const found = typeof value === 'string' ? KEY.exec(value.trim()) : null;
  if (!found) throw new FeatureError(400, 'mailKey 형식이 올바르지 않습니다. 알림에 적힌 "imap:<계정>:<번호>:<번호>" 키를 그대로 사용하세요.');
  return { accountId: found[1]!, uidValidity: found[2]!, uid: Number(found[3]) };
}
