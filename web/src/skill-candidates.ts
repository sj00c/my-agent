import { useEffect, useState } from 'react';
import type { Skill } from '../../shared/automation';
import { watchFeatures } from './activity';
import { api, errorMessage } from './use-session';

interface SkillCandidates {
  skills: Skill[];
  unavailable: Record<string, string>;
  probingIds: string[];
}
interface Snapshot extends SkillCandidates { sessionId: string | null; loading: boolean; error: string }
const empty: Snapshot = { sessionId: null, skills: [], unavailable: {}, probingIds: [], loading: false, error: '' };

// The picker and management panel share one live request per bot. A newer event always
// supersedes an in-flight response, even when the old request completes last.
function observe(sessionId: string) {
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let current = { ...empty, sessionId, loading: true };
  let generation = 0;
  const publish = (value: typeof current) => {
    current = value;
    for (const listener of listeners) listener(current);
  };
  const refresh = () => {
    const request = ++generation;
    publish({ ...empty, sessionId, loading: true });
    void api<SkillCandidates>(`/api/skills/candidates?sessionId=${encodeURIComponent(sessionId)}`).then(value => {
      if (request === generation) publish({ ...value, sessionId, loading: false, error: '' });
    }, cause => {
      if (request === generation) publish({ ...empty, sessionId, error: errorMessage(cause) });
    });
  };
  const stop = watchFeatures((topic, id) => {
    if (id !== undefined && id !== sessionId) return;
    if (['skills', 'product', 'google', 'imap', 'dooray'].includes(topic)) refresh();
  }, refresh);
  refresh();
  return { refresh, subscribe(listener: (snapshot: Snapshot) => void) {
    listeners.add(listener);
    listener(current);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) { stop(); sessions.delete(sessionId); }
    };
  } };
}
const sessions = new Map<string, ReturnType<typeof observe>>();
export function refreshSkillCandidates(sessionId: string | null) {
  if (sessionId) sessions.get(sessionId)?.refresh();
}
export function useSkillCandidates(sessionId: string | null): Snapshot {
  const [snapshot, setSnapshot] = useState(empty);
  useEffect(() => {
    if (!sessionId) { setSnapshot(empty); return; }
    const session = sessions.get(sessionId) ?? observe(sessionId);
    sessions.set(sessionId, session);
    return session.subscribe(setSnapshot);
  }, [sessionId]);
  return snapshot.sessionId === sessionId ? snapshot : empty;
}
