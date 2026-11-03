import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { SessionDetail, SessionEvent } from '../../shared/types';
import { emptySessionState, sessionReducer } from './session-state';

/** HTTP failure from the local API; keeps the status so callers can branch on it (e.g. 404). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...options, headers: { ...options.headers } });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(body?.error || `요청에 실패했습니다 (HTTP ${response.status}).`, response.status);
  }
  return response.json() as Promise<T>;
}
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '요청을 완료하지 못했습니다.';

export function useSession(sessionId: string | null, onActivity: () => void) {
  const [state, dispatch] = useReducer(sessionReducer, undefined, emptySessionState);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [connection, setConnection] = useState<'offline' | 'connecting' | 'connected' | 'reconnecting'>('offline');
  const [revision, setRevision] = useState(0);
  const [viewId, setViewId] = useState(sessionId);
  const activityRef = useRef(onActivity);
  activityRef.current = onActivity;

  useEffect(() => {
    dispatch({ type: 'reset' });
    setViewId(sessionId);
    setError('');
    setConnection(sessionId ? 'connecting' : 'offline');
    setLoading(Boolean(sessionId));
    if (!sessionId) return;
    const controller = new AbortController();
    let disposed = false;
    let source: EventSource | undefined;
    let retry: number | undefined;
    let cursor = 0;
    let retryDelay = 1200;
    const connect = () => {
      if (disposed) return;
      source = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?after=${cursor}`);
      source.onopen = () => {
        if (disposed) return;
        retryDelay = 1200;
        setConnection('connected');
      };
      source.onmessage = message => {
        if (disposed) return;
        try {
          const event = JSON.parse(message.data) as SessionEvent;
          if (!Number.isSafeInteger(event.id) || event.id <= cursor) return;
          cursor = event.id;
          dispatch({ type: 'event', event });
          if (event.type === 'user' || event.type === 'status' || event.type === 'session' || event.type === 'model' || event.type === 'model-selection' || event.type === 'context-reset' || event.type === 'done' || event.type === 'error') activityRef.current();
        } catch {
          setError('이벤트를 읽을 수 없습니다. 작업을 다시 열어 주세요.');
        }
      };
      source.onerror = () => {
        source?.close();
        if (disposed) return;
        setConnection('reconnecting');
        retry = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      };
    };
    void api<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then(detail => {
        if (disposed) return;
        cursor = detail.events.reduce((latest, event) => Math.max(latest, event.id), 0);
        dispatch({ type: 'hydrate', detail });
        setLoading(false);
        connect();
      })
      .catch(cause => {
        if (disposed) return;
        setLoading(false);
        setConnection('offline');
        setError(errorMessage(cause));
      });
    return () => {
      disposed = true;
      controller.abort();
      source?.close();
      window.clearTimeout(retry);
    };
  }, [sessionId, revision]);

  const acceptTurn = useCallback((id: string, turnId: string) => dispatch({ type: 'accepted', sessionId: id, turnId }), []);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  // Hide the previous session synchronously, before its effect cleanup runs.
  const currentView = viewId === sessionId;
  return {
    state: currentView && (!state.session || state.session.id === sessionId) ? state : emptySessionState(),
    loading: currentView ? loading : Boolean(sessionId),
    error: currentView ? error : '',
    connection: currentView ? connection : 'connecting',
    acceptTurn, reload,
  };
}
