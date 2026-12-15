import { avatarColors, avatarFaces, avatarShapes, type BotProfile } from '../../shared/product';
import { AvatarInput } from './AvatarInput';
import { BotAvatar } from './BotAvatar';
import { Icon } from './Icon';
import { avatarPalette, faceLabels, resolveAvatar, shapeLabels } from './avatar-shapes';
import type { Translate } from './shell-locale';
import './bot-avatar.css';

const korean: Translate = ko => ko;

/** Live preview, shape / face / colour pickers and image/character controls. */
export function BotAvatarEditor({ profile, title, disabled, onChange, onError, t = korean }: {
  profile: BotProfile; title: string; disabled?: boolean;
  onChange: (patch: Partial<BotProfile>) => void; onError: (message: string) => void; t?: Translate;
}) {
  const look = resolveAvatar(profile, profile.sessionId);
  const image = profile.avatar.startsWith('data:image/');
  const automatic = !profile.avatarShape && !profile.avatarFace && !profile.avatarColor && !profile.avatar;
  return <section className="avatar-editor" aria-label={t('아바타', 'Avatar')}>
    <div className="avatar-editor-preview">
      <BotAvatar key={`${look.shape}-${look.face}-${look.color}`} className="avatar-editor-pop" profile={profile} title={title} size={96} />
    </div>
    <div className="avatar-editor-shapes" role="radiogroup" aria-label={t('모양', 'Shape')}>
      {avatarShapes.map(shape => <button key={shape} type="button" role="radio" aria-checked={look.shape === shape} disabled={disabled}
        title={t(...shapeLabels[shape])} aria-label={t(...shapeLabels[shape])} onClick={() => onChange({ avatarShape: shape })}>
        <BotAvatar shape={shape} color={look.color} showFace={false} size={30} decorative />
      </button>)}
    </div>
    <div className="avatar-editor-faces" role="radiogroup" aria-label={t('표정', 'Face')}>
      {avatarFaces.map(face => <button key={face} type="button" role="radio" aria-checked={look.face === face} disabled={disabled}
        title={t(...faceLabels[face])} aria-label={t(...faceLabels[face])} onClick={() => onChange({ avatarFace: face })}>
        <BotAvatar shape={look.shape} face={face} color={look.color} size={30} decorative />
      </button>)}
    </div>
    <div className="avatar-editor-colors" role="radiogroup" aria-label={t('색상', 'Color')}>
      {avatarColors.map(color => {
        const palette = avatarPalette[color];
        return <button key={color} type="button" role="radio" aria-checked={look.color === color} disabled={disabled}
          title={t(...palette.label)} aria-label={t(...palette.label)} onClick={() => onChange({ avatarColor: color, color: palette.value.toLowerCase() })}>
          <span style={{ background: palette.value }} />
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
        <button type="button" disabled={disabled || automatic} onClick={() => onChange({ avatar: '', avatarShape: '', avatarFace: '', avatarColor: '', color: '#808080' })}>
          <Icon name="arrow-ccw" size={14} />{t('자동 아바타로 되돌리기', 'Reset to automatic avatar')}
        </button>
      </div>
    </div>
  </section>;
}
