import { useEffect, useRef, useState } from 'react';
import { BotAvatar } from './BotAvatar';
import type { AvatarLook } from './avatar-shapes';
import './bot-presence.css';

export type PresenceMood = 'idle' | 'thinking' | 'tool' | 'writing' | 'done' | 'failed';

/**
 * dots-style floating presence at the top centre of the chat: the bot's own avatar bobs while idle, looks toward the
 * pointer, and changes motion with the run (thinking, using a tool, writing, finished, failed) above a one-line status.
 */
export function BotPresence({ profile, id, title, name, mood, status }: {
  profile?: AvatarLook & { sessionId?: string; label?: string };
  id: string; title: string; name: string; mood: PresenceMood; status: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  // A finished run plays its hop once; the key restarts the animation for each new finish.
  const [beat, setBeat] = useState(0);
  const previous = useRef(mood);
  useEffect(() => {
    if (previous.current !== mood && (mood === 'done' || mood === 'failed')) setBeat(value => value + 1);
    previous.current = mood;
  }, [mood]);
  useEffect(() => {
    const element = host.current;
    if (!element || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const look = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = element.getBoundingClientRect();
        const dx = event.clientX - (box.left + box.width / 2), dy = event.clientY - (box.top + box.height / 2);
        const distance = Math.hypot(dx, dy) || 1, reach = Math.min(1, distance / 260);
        // Eye offsets are in avatar viewBox units (canvas ≈ 228); 9 units reads as a clear glance without leaving the face.
        element.style.setProperty('--gaze-x', `${(dx / distance) * reach * 9}px`);
        element.style.setProperty('--gaze-y', `${(dy / distance) * reach * 7}px`);
      });
    };
    const rest = () => { element.style.setProperty('--gaze-x', '0px'); element.style.setProperty('--gaze-y', '0px'); };
    window.addEventListener('pointermove', look, { passive: true });
    document.addEventListener('pointerleave', rest);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('pointermove', look); document.removeEventListener('pointerleave', rest); };
  }, []);
  return <div ref={host} className={`bot-presence is-${mood}`} role="status" aria-live="polite">
    <div key={beat} className="bot-presence-body">
      <BotAvatar profile={profile} id={id} title={title} size={52} decorative />
      <span className="bot-presence-shadow" aria-hidden="true" />
    </div>
    <div className="bot-presence-label"><strong>{name}</strong>{status && <span>{status}</span>}</div>
  </div>;
}
