import { useId, useState, type CSSProperties } from 'react';
import type { AvatarColor, AvatarShape } from '../../shared/product';
import { AVATAR_VIEWBOX, C, avatarEyes, avatarPalette, avatarPath, resolveAvatar, type AvatarLook } from './avatar-shapes';
import './bot-avatar.css';

export type AvatarStatus = 'working' | 'active' | 'waiting' | 'failed' | 'offline';

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Grok-style bot avatar: an organic shape with a palette gradient and two cut-out eye capsules.
 * Image avatars are clipped to the shape; character avatars are cut out of it (emoji are drawn on top).
 * `id` (or `profile.sessionId`, then `title`) seeds the deterministic default shape/colour.
 */
export function BotAvatar({ profile, id, title = '', size = 40, status, unread, shape, color, face = true, decorative = false, className = '', style }: {
  profile?: AvatarLook & { sessionId?: string; label?: string };
  id?: string; title?: string; size?: number;
  status?: AvatarStatus; unread?: number | boolean;
  /** Override the stored choice (editor previews, pickers). */
  shape?: AvatarShape; color?: AvatarColor;
  /** Draw the eyes/character/image; false renders the bare shape (shape picker). */
  face?: boolean;
  decorative?: boolean; className?: string; style?: CSSProperties;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const resolved = resolveAvatar(profile, id ?? profile?.sessionId ?? title);
  const [blinkDelay] = useState(() => -Math.random() * 7);
  const look = { shape: shape ?? resolved.shape, color: color ?? resolved.color };
  const palette = avatarPalette[look.color], d = avatarPath(look.shape);
  const avatar = face ? profile?.avatar ?? '' : '';
  const image = avatar.startsWith('data:image/') ? avatar : '';
  const character = image ? '' : avatar.trim();
  const emoji = EMOJI.test(character);
  const glyphs = [...character].length;
  const fontSize = glyphs <= 1 ? 118 : Math.min(96, 300 / glyphs);
  const label = profile?.label || title;
  const count = typeof unread === 'number' ? unread : 0;
  const badgeScale = Math.min(1, size / 36);
  const vars = {
    width: size, height: size, '--avatar-scale': badgeScale, '--avatar-blink-delay': `${blinkDelay.toFixed(2)}s`,
    '--av-light-from': palette.light[0], '--av-light-to': palette.light[1], '--av-dark-from': palette.dark[0], '--av-dark-to': palette.dark[1],
    ...style,
  } as CSSProperties;
  return <span className={`grok-avatar${className ? ` ${className}` : ''}`} style={vars} data-shape={look.shape} data-color={look.color}
    {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label || undefined })}>
    <svg viewBox={AVATAR_VIEWBOX} width={size} height={size} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${uid}g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" className="grok-avatar-from" />
          <stop offset="1" className="grok-avatar-to" />
        </linearGradient>
        {image ? <clipPath id={`${uid}c`}><path d={d} /></clipPath> : face && !emoji && <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x="0" y="0" width={2 * C} height={2 * C}>
          <rect width={2 * C} height={2 * C} fill="#fff" />
          {character
            ? <text x={C} y={C} fill="#000" fontSize={fontSize} fontWeight={600} textAnchor="middle" dominantBaseline="central" className="grok-avatar-text">{character}</text>
            : <g className="grok-avatar-eyes">{avatarEyes(look.shape).map((eye, index) => <g key={index} transform={`rotate(${eye.tilt} ${eye.x} ${eye.y})`}>
              <rect className="grok-avatar-eye" fill="#000" rx={eye.width / 2} x={eye.x - eye.width / 2} y={eye.y - eye.height / 2} width={eye.width} height={eye.height} />
            </g>)}</g>}
        </mask>}
      </defs>
      {image
        ? <image href={image} width={2 * C} height={2 * C} preserveAspectRatio="xMidYMid slice" clipPath={`url(#${uid}c)`} />
        : <path d={d} fill={`url(#${uid}g)`} mask={face && !emoji ? `url(#${uid}m)` : undefined} />}
      {emoji && <text x={C} y={C * 1.04} fontSize={fontSize} textAnchor="middle" dominantBaseline="central">{character}</text>}
    </svg>
    {status && <span className={`grok-avatar-status is-${status}`} aria-hidden="true">{status === 'working' && <><i /><i /><i /></>}</span>}
    {count > 0
      ? <span className={`grok-avatar-unread${count > 99 ? ' is-wide' : count > 9 ? ' is-double' : ''}`} aria-hidden="true">{count > 99 ? '99+' : count}</span>
      : unread === true && <span className="grok-avatar-unread is-dot" aria-hidden="true" />}
  </span>;
}
