import type { HostCommandMode } from '../../shared/host-command';
import { THIS_COMPUTER, isWindows } from './platform';
import type { Translate } from './shell-locale';
import './host-command-mode.css';

type Option = { mode: HostCommandMode; label: [string, string]; detail: [string, string] };

const macOptions: Option[] = [
  { mode: 'ask', label: ['매번 묻기', 'Ask every time'], detail: ['모든 명령·파일 복사와 연결된 폴더 쓰기를 실행 전에 물음', 'Asks before every command, file copy and write to a connected folder'] },
  { mode: 'sandbox', label: ['연결된 폴더 안에서 자동 (추천)', 'Automatic inside the connected folders (recommended)'],
    detail: ['읽기는 자유 · 명령의 쓰기는 연결된 폴더와 임시 폴더만 · 인터넷 차단 (localhost 허용) · 그 밖이 필요한 명령은 샌드박스 없이 실행 / 연결된 폴더 안의 파일 쓰기는 묻지 않음', 'Reads anywhere · commands write only in the connected folders and temp folders · no internet (localhost works) · a command that needs more runs without the sandbox / file writes inside connected folders do not ask'] },
  { mode: 'full', label: ['전부 자동', 'Fully automatic'], detail: ['어디든 쓰기·인터넷 사용 · 자격 증명 파일은 그게 필요한 명령만 샌드박스 없이 읽음 / 연결된 폴더 안의 파일 쓰기도 묻지 않음', 'Writes anywhere and uses the internet · credential files are read only by a command that needs them, without the sandbox / file writes inside connected folders do not ask either'] },
];

// Windows has no sandbox and no host_command: the setting only decides whether writes to connected folders (and file copies) ask.
const windowsOptions: Option[] = [
  { mode: 'ask', label: ['연결된 폴더에 쓸 때마다 묻기', 'Ask on every write to a connected folder'], detail: ['연결된 폴더 쓰기와 파일 복사를 실행 전에 물음 · 읽기는 묻지 않음', 'Asks before a write to a connected folder or a file copy · reads do not ask'] },
  { mode: 'sandbox', label: ['연결된 폴더 안에서는 묻지 않고 쓰기 (추천)', 'Write inside connected folders without asking (recommended)'], detail: ['연결된 폴더 쓰기는 바로 실행 (폴더 밖은 쓰지 못함) · 파일 복사는 어느 경로든 묻지 않음, 기존 파일 덮어쓰기만 물음', 'Writes to connected folders run right away (nothing outside them) · file copies to or from any path do not ask, except overwriting an existing file'] },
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
    {!isWindows && !sandboxAvailable && <small>{t('이 컴퓨터에는 샌드박스가 없어 묻지 않는 명령도 샌드박스 없이 실행됨', 'No sandbox on this computer, so commands that do not ask run without one')}</small>}
    <small>{isWindows
      ? t('어느 설정이든 자격 증명·.env·개인 키 파일은 물어보지 않고는 읽지 않음 / 받은 메일이나 외부 데이터로 시작된 작업의 쓰기·파일 복사는 묻기', 'In every setting, credentials, .env files and private keys are never read without asking / writes and file copies in work started by received mail or outside data ask')
      : t('어느 설정이든 지우는 명령(rm·find -delete·git 변경 버리기·브랜치 삭제·강제 push·디스크 지우기)과 받은 메일이나 외부 데이터로 시작된 작업의 명령은 묻기 / 그 밖의 명령과 파일 복사는 묻지 않음 (매번 묻기 설정 제외) · 이 컴퓨터의 기존 파일을 덮어쓰는 복사는 묻기', 'In every setting, deleting commands (rm, find -delete, discarding git changes, deleting branches, force push, disk erase) and commands in work started by received mail or outside data ask / other commands and file copies do not ask unless the setting is ask every time · a copy that overwrites an existing file on this computer asks')}</small>
  </fieldset>;
}
