/**
 * One shared `/api/activity` EventSource for the whole page.
 * Chromium allows only six HTTP/1.1 connections per host; one stream per panel exhausts them
 * and every later fetch to the local server stalls.
 */
type FeatureListener = (event: MessageEvent<string>) => void;

const streams = new Set<ActivityStream>();
let shared: EventSource | null = null;

function connect(): EventSource {
  if (shared) return shared;
  const source = new EventSource('/api/activity');
  source.onopen = event => { for (const stream of [...streams]) stream.onopen?.(event); };
  source.onmessage = event => { for (const stream of [...streams]) stream.onmessage?.(event); };
  source.addEventListener('feature', event => { for (const stream of [...streams]) stream.emit(event as MessageEvent<string>); });
  shared = source;
  return source;
}

export class ActivityStream {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  private readonly features = new Set<FeatureListener>();

  constructor() {
    streams.add(this);
    // A late subscriber still gets its "connected" callback, as its own EventSource would have.
    if (connect().readyState === EventSource.OPEN) queueMicrotask(() => { if (streams.has(this)) this.onopen?.(new Event('open')); });
  }

  addEventListener(_type: 'feature', listener: FeatureListener): void { this.features.add(listener); }
  removeEventListener(_type: 'feature', listener: FeatureListener): void { this.features.delete(listener); }
  emit(event: MessageEvent<string>): void { for (const listener of [...this.features]) listener(event); }

  close(): void {
    streams.delete(this);
    this.features.clear();
    if (!streams.size && shared) { shared.close(); shared = null; }
  }
}

export const openActivity = (): ActivityStream => new ActivityStream();
