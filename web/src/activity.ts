/**
 * One shared `/api/activity` EventSource for the whole page.
 * Chromium allows only six HTTP/1.1 connections per host; one stream per panel exhausts them
 * and every later fetch to the local server stalls.
 * The browser retries dropped connections itself; a connection it gave up on (readyState CLOSED, e.g. a failed
 * response) is reopened here with capped backoff. `onopen` fires on every real (re)connect only: a subscriber that
 * attaches to an already open stream loads its own data on mount, as it must after a reconnect anyway.
 */
type FeatureListener = (event: MessageEvent<string>) => void;

const streams = new Set<ActivityStream>();
let shared: EventSource | null = null;
let retry: number | undefined;
let retryDelay = 1200;

function connect(): void {
  if (shared || !streams.size) return;
  const source = new EventSource('/api/activity');
  source.onopen = event => { retryDelay = 1200; for (const stream of [...streams]) stream.onopen?.(event); };
  source.onmessage = event => { for (const stream of [...streams]) stream.onmessage?.(event); };
  source.addEventListener('feature', event => { for (const stream of [...streams]) stream.emit(event as MessageEvent<string>); });
  source.onerror = () => {
    if (source.readyState !== EventSource.CLOSED || shared !== source) return;
    source.close();
    shared = null;
    window.clearTimeout(retry);
    retry = window.setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  };
  shared = source;
}

export class ActivityStream {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  private readonly features = new Set<FeatureListener>();

  constructor() {
    streams.add(this);
    connect();
  }

  addEventListener(_type: 'feature', listener: FeatureListener): void { this.features.add(listener); }
  emit(event: MessageEvent<string>): void { for (const listener of [...this.features]) listener(event); }

  close(): void {
    streams.delete(this);
    this.features.clear();
    if (!streams.size) {
      window.clearTimeout(retry);
      shared?.close();
      shared = null;
      retryDelay = 1200;
    }
  }
}

export const openActivity = (): ActivityStream => new ActivityStream();

/** Calls `handler` for each feature frame (`topic`, optional `sessionId`) and `onReconnect` on each real (re)connect. Returns the unsubscribe function. */
export function watchFeatures(handler: (topic: string, sessionId?: string) => void, onReconnect?: () => void): () => void {
  const stream = openActivity();
  if (onReconnect) stream.onopen = onReconnect;
  stream.addEventListener('feature', event => {
    try {
      const data: unknown = JSON.parse(event.data);
      if (data && typeof data === 'object' && 'topic' in data && typeof data.topic === 'string') handler(data.topic, 'sessionId' in data && typeof data.sessionId === 'string' ? data.sessionId : undefined);
    } catch { /* Ignore malformed frames. */ }
  });
  return () => stream.close();
}
