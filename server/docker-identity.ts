import { createHash } from 'node:crypto';

export function laneKey(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 12);
}

export function dockerLabels(role: string, trigger: string, sessionId?: string): string[] {
  const args = ['--label', `mybot.role=${role}`, '--label', `mybot.trigger=${trigger}`];
  if (sessionId) args.push('--label', `mybot.lane=${laneKey(sessionId)}`);
  return args;
}
