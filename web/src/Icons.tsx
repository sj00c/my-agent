import type { Provider } from '../../shared/types';
import { useId } from 'react';
import { MASCOT_VIEWBOX, mascotMarkup } from './mascot';
import './icons.css';

/** The app mascot, the leader robot (same figure as web/public/my-bot.svg). */
export function MyBotIcon({ className = '', size = 40 }: { className?: string; size?: number }) {
  return <svg className={`my-bot-icon ${className}`} viewBox={MASCOT_VIEWBOX} width={size} height={size} aria-hidden="true" focusable="false"><MascotArt /></svg>;
}

/** The mascot drawing (inner SVG markup from web/src/mascot.ts); `bodyClassName` marks the full outline (the desktop orb uses it as its pointer target). */
export function MascotArt({ bodyClassName }: { bodyClassName?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return <g dangerouslySetInnerHTML={{ __html: mascotMarkup(id, { hitClass: bodyClassName }) }} />;
}

export function ProviderIcon({ provider, size = 28 }: { provider: Provider; size?: number }) {
  return <span className={`provider-glyph provider-glyph--${provider}`} style={{ width: size, height: size }} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none">
      {provider === 'claude' ? <path d="M12 3v5m0 8v5M3 12h5m8 0h5M5.6 5.6l3.6 3.6m5.6 5.6 3.6 3.6M5.6 18.4l3.6-3.6m5.6-5.6 3.6-3.6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" /> : <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="5" stroke="currentColor" strokeWidth="1.6" />
        <path d="m7.5 9 3 3-3 3m5.5 0h3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </>}
    </svg>
  </span>;
}
