import type { HostCommandMode } from '../../shared/host-command';
import { THIS_COMPUTER, isWindows } from './platform';
import type { Translate } from './shell-locale';
import './host-command-mode.css';

type Option = { mode: HostCommandMode; label: [string, string]; detail: [string, string] };

const macOptions: Option[] = [
  { mode: 'ask', label: ['매번 묻기', 'Ask every time'], detail: ['모든 명령과 연결된 폴더 쓰기를 실행 전에 확인', 'Confirm every command and every write to a connected folder before it runs'] },
  { mode: 'sandbox', label: ['연결된 폴더 안에서 자동 (추천)', 'Automatic inside the connected folders (recommended)'],
    detail: ['읽기는 자유 · 명령의 쓰기는 연결된 폴더와 임시 폴더만 · 인터넷 차단 (localhost 허용) · 그 밖이 필요할 때만 묻기 / 연결된 폴더 안의 파일 쓰기는 묻지 않음', 'Reads anywhere · commands write only in the connected folders and temp folders · no internet (localhost works) · asks only when it needs more / file writes inside connected folders do not ask'] },
  { mode: 'full', label: ['전부 자동', 'Fully automatic'], detail: ['어디든 쓰기·인터넷 사용 · 자격 증명 파일은 읽지 못함 / 연결된 폴더 안의 파일 쓰기도 묻지 않음', 'Writes anywhere and uses the internet · credential files stay unreadable / file writes inside connected folders do not ask either'] },
];

// Windows has no sandbox and no host_command: the setting only decides whether writes to connected folders ask.
const windowsOptions: Option[] = [
  { mode: 'ask', label: ['연결된 폴더에 쓸 때마다 묻기', 'Ask on every write to a connected folder'], detail: ['파일을 만들거나 고치기 전에 확인 · 읽기는 묻지 않음', 'Confirm before a file is created or changed · reads do not ask'] },
  { mode: 'sandbox', label: ['연결된 폴더 안에서는 묻지 않고 쓰기 (추천)', 'Write inside connected folders without asking (recommended)'], detail: ['연결된 폴더 안의 파일 쓰기는 바로 실행 · 그 밖의 경로는 쓰지 못함', 'Writes inside connected folders run right away · other paths cannot be written'] },
];

/** The bot's approval mode for host access (shared/host-command.ts): host_command on macOS, and file writes in the connected folders everywhere. */
export function HostCommandModeField({ name, mode, sandboxAvailable, disabled, onChange, t }: {
  name: string; mode: HostCommandMode; sandboxAvailable: boolean; disabled?: boolean; t: Translate;
  onChange: (mode: HostCommandMode) => void;
}) {
  const options = isWindows ? windowsOptions : macOptions;
  // A stored 'full' behaves like 'sandbox' where the choice has only two options.
  const shown = isWindows && mode === 'full' ? 'sandbox' : mode;
  return <fieldset className="host-command-mode" disabled={disabled}>
    <legend>{isWindows ? t('연결된 폴더 쓰기', 'Writing to connected folders') : t(`${THIS_COMPUTER}에서 명령 실행·연결된 폴더 쓰기`, `Commands on ${THIS_COMPUTER === '이 PC' ? 'this PC' : 'this Mac'} and writes to connected folders`)}</legend>
    {options.map(option => <label key={option.mode}>
      <input type="radio" name={name} value={option.mode} checked={shown === option.mode} onChange={() => onChange(option.mode)} />
      <span><strong>{t(...option.label)}</strong><small>{t(...option.detail)}</small></span>
    </label>)}
    {!isWindows && !sandboxAvailable && <small>{t('이 컴퓨터에는 샌드박스가 없어 명령은 매번 묻고, 연결된 폴더 쓰기만 이 설정을 따름', 'No sandbox on this computer, so commands always ask; only writes to connected folders follow this setting')}</small>}
    <small>{isWindows
      ? t('어느 설정이든 자격 증명·.env·개인 키 파일은 읽지 못함 / 받은 메일이나 외부 데이터로 시작된 작업의 쓰기는 항상 묻기', 'In every setting, credentials, .env files and private keys cannot be read / writes in work started by received mail or outside data always ask')
      : t('어느 설정이든 자격 증명·.env·개인 키 파일은 자동 실행에서 읽지 못함 / 폴더째 삭제·sudo·강제 push·git 변경 버리기·공개 배포·파일 업로드·docker 같은 위험 명령, 받은 메일이나 외부 데이터로 시작된 작업의 명령은 항상 묻기', 'In every setting, automatic runs cannot read credentials, .env files or private keys / Risky commands (recursive delete, sudo, force push, discarding git changes, publishing, uploads, docker) and commands in work started by received mail or outside data always ask')}</small>
  </fieldset>;
}
