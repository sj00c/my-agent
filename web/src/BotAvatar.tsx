import { useId, useState, type CSSProperties } from 'react';
import type { AvatarColor, AvatarFace, AvatarShape } from '../../shared/product';
import { AVATAR_INK, AVATAR_VIEWBOX, avatarFaceAnchor, avatarFaceParts, avatarPalette, avatarPath, resolveAvatar, type AvatarLook } from './avatar-shapes';
import './bot-avatar.css';

export type AvatarStatus = 'working' | 'active' | 'waiting' | 'failed' | 'offline';

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Bot avatar: a flat silhouette in a vivid colour with an eyes-and-brows face (shape × face × colour).
 * Image avatars are clipped to the shape; character avatars are cut out of it (emoji are drawn on top).
 * `id` (or `profile.sessionId`, then `title`) seeds the deterministic default look.
 */
export function BotAvatar({ profile, id, title = '', size = 40, status, unread, shape, face: faceOverride, color, showFace = true, decorative = false, className = '', style }: {
  profile?: AvatarLook & { sessionId?: string; label?: string };
  id?: string; title?: string; size?: number;
  status?: AvatarStatus; unread?: number | boolean;
  /** Override the stored choice (editor previews, pickers). */
  shape?: AvatarShape; face?: AvatarFace; color?: AvatarColor;
  /** Draw the eyes/character/image; false renders the bare shape (shape picker). */
  showFace?: boolean;
  decorative?: boolean; className?: string; style?: CSSProperties;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const resolved = resolveAvatar(profile, id ?? profile?.sessionId ?? title);
  const [blinkDelay] = useState(() => -Math.random() * 7);
  const look = { shape: shape ?? resolved.shape, face: faceOverride ?? resolved.face, color: color ?? resolved.color };
  const palette = avatarPalette[look.color], d = avatarPath(look.shape), anchor = avatarFaceAnchor(look.shape);
  const avatar = showFace ? profile?.avatar ?? '' : '';
  const image = avatar.startsWith('data:image/') ? avatar : '';
  const character = image ? '' : avatar.trim();
  const emoji = EMOJI.test(character);
  const glyphs = [...character].length;
  const fontSize = glyphs <= 1 ? 50 : Math.min(40, 128 / glyphs);
  const label = profile?.label || title;
  const count = typeof unread === 'number' ? unread : 0;
  const badgeScale = Math.min(1, size / 36);
  const vars = { width: size, height: size, '--avatar-scale': badgeScale, '--avatar-blink-delay': `${blinkDelay.toFixed(2)}s`, ...style } as CSSProperties;
  return <span className={`bot-avatar${className ? ` ${className}` : ''}`} style={vars} data-shape={look.shape} data-face={look.face} data-color={look.color}
    {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label || undefined })}>
    <svg viewBox={AVATAR_VIEWBOX} width={size} height={size} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${uid}g`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={palette.top} />
          <stop offset="1" stopColor={palette.bottom} />
        </linearGradient>
        {image
          ? <clipPath id={`${uid}c`}><path d={d} /></clipPath>
          : character && !emoji && <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
            <rect width="100" height="100" fill="#fff" />
            <text x={anchor.x} y={anchor.y - 4} fill="#000" fontSize={fontSize} fontWeight={600} textAnchor="middle" dominantBaseline="central" className="bot-avatar-text">{character}</text>
          </mask>}
      </defs>
      {image
        ? <image href={image} width="100" height="100" preserveAspectRatio="xMidYMid slice" clipPath={`url(#${uid}c)`} />
        : <path d={d} fill={`url(#${uid}g)`} mask={character && !emoji ? `url(#${uid}m)` : undefined} />}
      {showFace && !avatar && <g className="bot-avatar-eyes">
        {avatarFaceParts(look.shape, look.face).map((part, index) => part.kind === 'ellipse'
          ? <ellipse key={index} className="bot-avatar-eye" cx={part.cx} cy={part.cy} rx={part.rx} ry={part.ry} fill={AVATAR_INK} />
          : <path key={index} className={part.role === 'eye' ? 'bot-avatar-eye' : 'bot-avatar-brow'} d={part.d}
            fill={part.fill ? AVATAR_INK : 'none'} stroke={part.fill ? undefined : AVATAR_INK} strokeWidth={part.fill ? undefined : part.width} strokeLinecap="round" />)}
      </g>}
      {emoji && <text x={anchor.x} y={anchor.y - 2} fontSize={fontSize} textAnchor="middle" dominantBaseline="central">{character}</text>}
    </svg>
    {status && <span className={`bot-avatar-status is-${status}`} aria-hidden="true">{status === 'working' && <><i /><i /><i /></>}</span>}
    {count > 0
      ? <span className={`bot-avatar-unread${count > 99 ? ' is-wide' : count > 9 ? ' is-double' : ''}`} aria-hidden="true">{count > 99 ? '99+' : count}</span>
      : unread === true && <span className="bot-avatar-unread is-dot" aria-hidden="true" />}
  </span>;
}
