import type { HostCommandMode } from '../../shared/host-command';
import { THIS_COMPUTER } from './platform';
import type { Translate } from './shell-locale';
import './host-command-mode.css';

const options = (sandboxAvailable: boolean): { mode: HostCommandMode; label: [string, string]; detail: [string, string] }[] => [
  { mode: 'ask', label: ['매번 묻기', 'Ask every time'], detail: ['모든 명령을 실행 전에 확인', 'Confirm every command before it runs'] },
  { mode: 'sandbox', label: ['작업 폴더 안에서 자동 (추천)', 'Automatic inside the work folder (recommended)'], detail: sandboxAvailable
    ? ['읽기는 자유 · 쓰기는 명령의 작업 폴더와 임시 폴더만 · 인터넷 차단 (localhost 허용) · 그 밖이 필요할 때만 묻기', 'Reads anywhere · writes only in the command\'s work folder and temp folders · no internet (localhost works) · asks only when it needs more']
    : ['이 컴퓨터에는 샌드박스가 없어 매번 묻기와 같음', 'No sandbox on this computer, so this asks every time'] },
  { mode: 'full', label: ['전부 자동', 'Fully automatic'], detail: ['샌드박스 없이 내 계정 권한으로 실행 (어디든 쓰기·인터넷 사용)', 'Runs without a sandbox with your account\'s permissions (writes anywhere, uses the internet)'] },
];

/** The bot's host_command setting (shared/host-command.ts). */
export function HostCommandModeField({ name, mode, sandboxAvailable, disabled, onChange, t }: { name: string; mode: HostCommandMode; sandboxAvailable: boolean; disabled?: boolean; onChange: (mode: HostCommandMode) => void; t: Translate }) {
  return <fieldset className="host-command-mode" disabled={disabled}>
    <legend>{t(`${THIS_COMPUTER}에서 명령 실행`, `Commands on ${THIS_COMPUTER === '이 PC' ? 'this PC' : 'this Mac'}`)}</legend>
    {options(sandboxAvailable).map(option => <label key={option.mode}>
      <input type="radio" name={name} value={option.mode} checked={mode === option.mode} onChange={() => onChange(option.mode)} />
      <span><strong>{t(...option.label)}</strong><small>{t(...option.detail)}</small></span>
    </label>)}
    <small>{t('어느 설정이든 폴더째 삭제·sudo·강제 push·git 변경 버리기 같은 위험 명령, 받은 메일이나 외부 데이터로 시작된 작업의 명령은 항상 묻기', 'In every setting, risky commands (recursive delete, sudo, force push, discarding git changes) and commands in work started by received mail or outside data always ask')}</small>
  </fieldset>;
}
