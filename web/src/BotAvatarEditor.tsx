import type { CSSProperties } from 'react';
import { avatarColors, avatarPickerShapes, type BotProfile } from '../../shared/product';
import { AvatarInput } from './AvatarInput';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import { avatarPalette, resolveAvatar, shapeLabels } from './avatar-shapes';
import type { Translate } from './shell-locale';
import './bot-avatar.css';

const korean: Translate = ko => ko;

/** Live preview, eight-shape picker, palette dots and image/character controls (reference: Grok "Create New Bot"). */
export function BotAvatarEditor({ profile, title, disabled, onChange, onError, t = korean }: {
  profile: BotProfile; title: string; disabled?: boolean;
  onChange: (patch: Partial<BotProfile>) => void; onError: (message: string) => void; t?: Translate;
}) {
  const look = resolveAvatar(profile, profile.sessionId);
  const image = profile.avatar.startsWith('data:image/');
  const automatic = !profile.avatarShape && !profile.avatarColor && !profile.avatar;
  return <section className="avatar-editor" aria-label={t('아바타', 'Avatar')}>
    <div className="avatar-editor-preview">
      <BotAvatar key={`${look.shape}-${look.color}`} className="avatar-editor-pop" profile={profile} title={title} size={96} />
    </div>
    <div className="avatar-editor-shapes" role="radiogroup" aria-label={t('모양', 'Shape')}>
      {avatarPickerShapes.map(shape => <button key={shape} type="button" role="radio" aria-checked={look.shape === shape} disabled={disabled}
        title={t(...shapeLabels[shape])} aria-label={t(...shapeLabels[shape])} onClick={() => onChange({ avatarShape: shape })}>
        <BotAvatar shape={shape} color={look.color} face={false} size={30} decorative />
      </button>)}
    </div>
    <div className="avatar-editor-colors" role="radiogroup" aria-label={t('색상', 'Color')}>
      {avatarColors.map(color => {
        const palette = avatarPalette[color];
        return <button key={color} type="button" role="radio" aria-checked={look.color === color} disabled={disabled}
          title={t(...palette.label)} aria-label={t(...palette.label)} onClick={() => onChange({ avatarColor: color, color: palette.value.toLowerCase() })}
          style={{ '--av-light-from': palette.light[0], '--av-light-to': palette.light[1], '--av-dark-from': palette.dark[0], '--av-dark-to': palette.dark[1] } as CSSProperties}>
          <span />
        </button>;
      })}
    </div>
    <div className="avatar-editor-face">
      <label>
        <span>{t('얼굴 대신 글자/이모지', 'Character or emoji instead of a face')}</span>
        <input maxLength={32} value={image ? '' : profile.avatar} disabled={disabled} placeholder={t('비우면 눈 모양 얼굴', 'Empty shows the eyes')}
          onChange={event => onChange({ avatar: event.target.value })} />
      </label>
      <AvatarInput disabled={disabled} onAvatar={avatar => onChange({ avatar })} onError={onError} />
      <div className="avatar-editor-actions">
        {image && <button type="button" disabled={disabled} onClick={() => onChange({ avatar: '' })}><Icon name="trash" size={14} />{t('이미지 제거', 'Remove image')}</button>}
        <button type="button" disabled={disabled || automatic} onClick={() => onChange({ avatar: '', avatarShape: '', avatarColor: '', color: '#808080' })}>
          <Icon name="arrow-ccw" size={14} />{t('자동 아바타로 되돌리기', 'Reset to automatic avatar')}
        </button>
      </div>
    </div>
  </section>;
}
