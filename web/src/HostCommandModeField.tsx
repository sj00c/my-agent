import type { HostCommandMode } from '../../shared/host-command';
import { THIS_COMPUTER } from './platform';
import type { Translate } from './shell-locale';
import './host-command-mode.css';

const options = (sandboxAvailable: boolean): { mode: HostCommandMode; label: [string, string]; detail: [string, string] }[] => [
  { mode: 'ask', label: ['매번 묻기', 'Ask every time'], detail: ['모든 명령을 실행 전에 확인', 'Confirm every command before it runs'] },
  { mode: 'sandbox', label: ['작업 폴더 안에서 자동 (추천)', 'Automatic inside the work folders (recommended)'], detail: sandboxAvailable
    ? ['읽기는 자유 · 쓰기는 아래 작업 폴더와 임시 폴더만 · 인터넷 차단 (localhost 허용) · 그 밖이 필요할 때만 묻기', 'Reads anywhere · writes only in the work folders below and temp folders · no internet (localhost works) · asks only when it needs more']
    : ['이 컴퓨터에는 샌드박스가 없어 매번 묻기와 같음', 'No sandbox on this computer, so this asks every time'] },
  { mode: 'full', label: ['전부 자동', 'Fully automatic'], detail: sandboxAvailable
    ? ['어디든 쓰기·인터넷 사용 · 자격 증명 파일은 읽지 못함', 'Writes anywhere and uses the internet · credential files stay unreadable']
    : ['이 컴퓨터에는 샌드박스가 없어 매번 묻기와 같음', 'No sandbox on this computer, so this asks every time'] },
];

/** The bot's host_command setting and work folders (shared/host-command.ts). `folders` is the editable text, one path per line. */
export function HostCommandModeField({ name, mode, sandboxAvailable, folders, disabled, onChange, onFoldersChange, onFoldersSave, foldersDirty, t }: {
  name: string; mode: HostCommandMode; sandboxAvailable: boolean; folders: string; disabled?: boolean; t: Translate;
  onChange: (mode: HostCommandMode) => void; onFoldersChange: (text: string) => void;
  /** Shown as a save button (approval panel); the new-bot dialog saves with the bot instead. */
  onFoldersSave?: () => void; foldersDirty?: boolean;
}) {
  return <fieldset className="host-command-mode" disabled={disabled}>
    <legend>{t(`${THIS_COMPUTER}에서 명령 실행`, `Commands on ${THIS_COMPUTER === '이 PC' ? 'this PC' : 'this Mac'}`)}</legend>
    {options(sandboxAvailable).map(option => <label key={option.mode}>
      <input type="radio" name={name} value={option.mode} checked={mode === option.mode} onChange={() => onChange(option.mode)} />
      <span><strong>{t(...option.label)}</strong><small>{t(...option.detail)}</small></span>
    </label>)}
    <label className="host-command-folders">{t('작업 폴더 (한 줄에 하나, 선택)', 'Work folders (one per line, optional)')}
      <textarea rows={2} value={folders} placeholder={t('예: ~/dev/job-watch', 'e.g. ~/dev/job-watch')} onChange={event => onFoldersChange(event.target.value)} />
    </label>
    <small>{t('첫 폴더: 명령의 기본 위치 · 결과물 사본이 output/날짜/에 함께 저장됨 (서류함에도 저장) / 모든 폴더: 샌드박스에서 쓰기 가능', 'First folder: where commands run by default · results are also copied to its output/<date>/ (and filed in the cabinet) / All folders: writable in the sandbox')}</small>
    {onFoldersSave && <button type="button" disabled={!foldersDirty} onClick={onFoldersSave}>{t('작업 폴더 저장', 'Save work folders')}</button>}
    <small>{t('어느 설정이든 자격 증명·.env·개인 키 파일은 자동 실행에서 읽지 못함 / 폴더째 삭제·sudo·강제 push·git 변경 버리기·공개 배포·파일 업로드·docker 같은 위험 명령, 받은 메일이나 외부 데이터로 시작된 작업의 명령은 항상 묻기', 'In every setting, automatic runs cannot read credentials, .env files or private keys / Risky commands (recursive delete, sudo, force push, discarding git changes, publishing, uploads, docker) and commands in work started by received mail or outside data always ask')}</small>
  </fieldset>;
}
