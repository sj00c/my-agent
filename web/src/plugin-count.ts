import { useEffect, useState } from 'react';
import type { ConnectorInfo } from '../../shared/connectors';
import { watchFeatures } from './activity';
import { api } from './use-session';

/**
 * Installed connections, shown as the sidebar Plugins count. The list endpoint has no count-only form, so changes are
 * coalesced (one request per burst of 'connectors' events) and skipped while the page is hidden; a hidden page reloads when shown again.
 */
export function usePluginCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    let stale = false;
    let timer: number | undefined;
    const load = () => {
      if (document.hidden) { stale = true; return; }
      stale = false;
      void api<{ connectors: ConnectorInfo[] }>('/api/connectors').then(result => { if (alive) setCount(result.connectors.length); }).catch(() => undefined);
    };
    const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(load, 800); };
    const visible = () => { if (!document.hidden && stale) load(); };
    load();
    const stop = watchFeatures(topic => { if (topic === 'connectors') soon(); }, soon);
    document.addEventListener('visibilitychange', visible);
    return () => { alive = false; window.clearTimeout(timer); stop(); document.removeEventListener('visibilitychange', visible); };
  }, []);
  return count;
}
