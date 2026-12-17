import { useState } from 'react';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';

/**
 * Sidebar entry for the results folder (서류함 `output/`, one subfolder per day). The desktop app opens it in Finder/Explorer;
 * a plain browser cannot, so it shows the absolute path and copies it.
 */
export function ResultsFolderButton({ t }: { t: Translate }) {
  const bridge = window.agentDeskDesktop;
  const [shown, setShown] = useState('');
  const [error, setError] = useState('');
  const label = t('결과물 폴더', 'Results folder');
  const open = async () => {
    setError('');
    try {
      if (bridge) { await bridge.openCabinet({ action: 'open-output' }); return; }
      if (shown) { setShown(''); return; }
      const { cabinetRoot } = await api<{ cabinetRoot: string }>('/api/cabinet/tasks');
      const output = `${cabinetRoot}${cabinetRoot.includes('\\') ? '\\' : '/'}output`;
      setShown(output);
      await navigator.clipboard?.writeText(output).catch(() => undefined);
    } catch (reason) { setError(errorMessage(reason)); }
  };
  return <>
    <button className="sidebar-footer-row" onClick={() => void open()} aria-label={label} title={label} aria-expanded={bridge ? undefined : Boolean(shown)}><span className="footer-icon"><Icon name="folder" size={16} /></span><span className="footer-label">{label}</span></button>
    {shown && <small className="sidebar-footer-path" role="status">{t('복사됨 · ', 'Copied · ')}{shown}</small>}
    {error && <small className="sidebar-footer-path" role="alert">{error}</small>}
  </>;
}
