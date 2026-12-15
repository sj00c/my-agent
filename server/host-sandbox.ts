import { existsSync } from 'node:fs';
import path from 'node:path';

/** macOS seatbelt, as Codex uses it. Deprecated as a public CLI but shipped and working on every supported macOS. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const sandboxAvailable = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX_EXEC);

/** Folders under the home folder that grant persistence or credentials when written, even when they hold the working folder. */
const protectedHomeFolders = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config', '.claude', '.codex', '.gjc', 'Library/LaunchAgents'];

/**
 * Seatbelt profile for a sandboxed host command. Reads stay open (the bot reads the user's projects); writes go only to the
 * working folder and temp folders; a later deny wins, so the app's folders, git hook/config files (run later outside the
 * sandbox) and credential folders stay read-only even inside the working folder. Apple events and LaunchServices `open`
 * would let another app act outside the sandbox, so both are denied. Internet is blocked; localhost stays reachable.
 * Every path is passed with -D as a resolved real path (seatbelt matches real paths: /tmp is /private/tmp).
 */
export const SANDBOX_PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "CWD")) (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/dev"))
(deny file-write* (subpath (param "DATA")) (subpath (param "CABINET")) (regex #"/\\.git/(hooks|config)(/|$)")
${protectedHomeFolders.map((_, index) => `  (subpath (param "PROTECTED_${index}"))`).join('\n')})
(deny appleevent-send)
(deny lsopen)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))`;

/** sandbox-exec arguments that run `/bin/sh -c command` inside the profile. All paths must already be real paths. */
export function sandboxArgs(command: string, paths: { cwd: string; data: string; cabinet: string; home: string }): string[] {
  const defines = [['CWD', paths.cwd], ['DATA', paths.data], ['CABINET', paths.cabinet], ...protectedHomeFolders.map((folder, index) => [`PROTECTED_${index}`, path.join(paths.home, folder)])];
  return ['-p', SANDBOX_PROFILE, ...defines.flatMap(([name, value]) => ['-D', `${name}=${value}`]), '/bin/sh', '-c', command];
}

/** Appended to a failed sandboxed command so the model can ask for the run it needs instead of working around the sandbox. */
export const sandboxFailureNote = (cwd: string) => `[sandbox] This command ran in the sandbox: writes are allowed only in ${cwd} and temp folders (not in .git/hooks or .git/config), and the internet is blocked (localhost works). If it failed with "Operation not permitted" or a network error, run it again with outsideSandbox: true and a short justification; the user is asked to approve that run. Do not work around the sandbox another way.`;

const segment = '[^;&|\\n]*';
const cautions: [RegExp, string][] = [
  [new RegExp(`(?:^|[^\\w.-])(?:\\S*/)?rm\\b${segment}\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b`), '폴더째 삭제 (rm -r)'],
  [new RegExp(`\\bfind\\b${segment}\\s-delete\\b`), 'find로 일괄 삭제'],
  [/(?:^|[^\w.-])(?:sudo|doas)\s/, '관리자 권한 (sudo)'],
  [/\b(?:shutdown|reboot|halt)\b/, '컴퓨터 종료·재시동'],
  [/\b(?:mkfs(?:\.\w+)?|diskutil\s+(?:erase\w*|partitionDisk|zeroDisk|secureErase|reformat)|tmutil\s+delete)\b/, '디스크·백업 지우기'],
  [new RegExp(`(?:^|[^\\w.-])dd\\b${segment}\\bof=`), '디스크 직접 쓰기 (dd)'],
  [/>\s*\/dev\/r?disk/, '디스크 직접 쓰기'],
  [new RegExp(`\\bgit\\b${segment}\\bpush\\b${segment}(?:\\s(?:-f|--force(?:-with-lease)?|--mirror|--delete|-d|--no-verify)\\b|\\s\\+\\S)`), '강제·삭제 push'],
  [new RegExp(`\\bgit\\b${segment}\\breset\\b${segment}\\s--hard\\b`), '변경 내용 버림 (git reset --hard)'],
  [new RegExp(`\\bgit\\b${segment}\\bclean\\b${segment}\\s-[a-zA-Z]*f`), '추적 안 된 파일 삭제 (git clean)'],
  [new RegExp(`\\bgit\\b${segment}\\bcheckout\\b${segment}(?:\\s--\\s|\\s\\.(?:\\s|$))`), '변경 내용 버림 (git checkout --)'],
  [new RegExp(`\\bgit\\b${segment}\\brestore\\b(?!${segment}--staged)`), '변경 내용 버림 (git restore)'],
  [new RegExp(`\\bgit\\b${segment}\\b(?:stash\\s+(?:drop|clear)|branch\\s${segment}-D\\b)`), 'stash·브랜치 삭제'],
  [new RegExp(`\\bgit\\b${segment}\\bconfig\\b${segment}\\bcore\\.(?:hooksPath|fsmonitor|sshCommand)`), 'git 실행 설정 변경'],
  [/\.git\/hooks\b/, 'git hook 변경'],
  [new RegExp(`(?:^|[^\\w.-])(?:mv|rm)\\b${segment}\\s(?:\\S*/)?\\.git/?(?:\\s|$)`), '.git 폴더 이동·삭제'],
  [new RegExp(`\\b(?:chmod|chown|chgrp)\\b${segment}\\s-[a-zA-Z]*R`), '권한 일괄 변경'],
  [/\b(?:curl|wget)\b[^;\n]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh\b/, '내려받은 스크립트 바로 실행'],
  [/(?:^|[^\w.-])(?:osascript|launchctl|crontab)\b/, '다른 앱·예약 작업 제어'],
  [/(?:^|[;&|(\n]\s*)open\s/, '다른 앱 열기 (open)'],
  [/(?:^|[^\w.-])security\s+(?:find|dump|export|unlock|delete|add|set|import)-?/, '키체인 접근'],
  [/\bkill\s+-\S+\s+-1\b/, '모든 프로세스 종료'],
];

/**
 * Why a host command needs the user even when the bot runs commands without asking, or undefined. A pattern check is a
 * second layer, not a boundary: shell and script code can hide anything, which the sandbox (not this list) contains.
 */
export function hostCommandCaution(command: string): string | undefined {
  return cautions.find(([pattern]) => pattern.test(command))?.[1];
}
