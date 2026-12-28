import { existsSync } from 'node:fs';
import path from 'node:path';

/** macOS seatbelt, as Codex uses it. Deprecated as a public CLI but shipped and working on every supported macOS. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const sandboxAvailable = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX_EXEC);

/** Home-relative files and folders holding credentials or other people's data: never readable by an automatic command. */
const credentialHome = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config/gh', '.config/gcloud', '.config/op', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
  '.claude.json', '.claude/.credentials.json', '.codex/auth.json', '.gjc/agent', 'Library/Keychains', 'Library/Cookies', 'Library/Safari', 'Library/Application Support/Google/Chrome',
  'Library/Application Support/Arc', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Firefox', 'Library/Application Support/Microsoft Edge', 'Library/Application Support/1Password'];
/** Home-relative paths an automatic command never writes: credentials, agent settings, login items and shell startup files. */
const protectedHome = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config', '.claude', '.claude.json', '.codex', '.gjc', 'Library/LaunchAgents',
  '.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile', '.profile', '.gitconfig'];
export const credentialHomePaths = (home: string): string[] => credentialHome.map(item => path.join(home, item));
/** Secret files by name anywhere: .env files and private keys/certificates. */
const SECRET_FILES = '(regex #"/\\.env(\\.[^/]*)?$") (regex #"\\.(pem|key|p12|pfx|keystore|jks)$") (regex #"/id_(rsa|ecdsa|ed25519|dsa)[^/]*$")';
/** The same secret-file rule as SECRET_FILES, for a file name (the last path segment). */
export const isSecretFileName = (name: string): boolean => /^\.env(\.[^/\\]*)?$/i.test(name) || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(name) || /^id_(rsa|ecdsa|ed25519|dsa)/i.test(name);

/**
 * How an automatic host command runs (seatbelt, as Codex uses it):
 * - `workspace-write` (sandbox mode): writes only in the bot's work folders and temp folders; internet blocked (localhost works).
 * - `read-protect` (full mode): writes anywhere and uses the internet.
 * Both: credentials, secret files and the app's data are unreadable; the app's data, 서류함 and protected home paths are not
 * writable; the Docker socket (a container could mount any host path), Apple events and LaunchServices `open` (another
 * app would act outside the sandbox) are denied. In workspace-write, git hook/config files are not writable either: git
 * runs them later outside the sandbox. A later rule wins in seatbelt. Paths are passed with -D as real paths
 * (seatbelt matches real paths: /tmp is /private/tmp).
 */
export type SandboxLevel = 'workspace-write' | 'read-protect';
export interface SandboxPaths { writable: string[]; data: string; cabinet: string; home: string }

export function sandboxProfile(level: SandboxLevel, writableCount: number): string {
  const params = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `(subpath (param "${prefix}_${index}"))`).join(' ');
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read* (subpath (param "DATA")) ${params('CREDENTIAL', credentialHome.length)} ${SECRET_FILES})`,
    ...(level === 'workspace-write' ? [
      '(deny file-write*)',
      `(allow file-write* ${params('WRITE', writableCount)} (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/dev"))`,
      '(deny file-write* (regex #"/\\.git/(hooks|config)(/|$)"))',
      '(deny network-outbound (remote ip "*:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    ] : []),
    `(deny file-write* (subpath (param "DATA")) (subpath (param "CABINET")) ${params('PROTECTED', protectedHome.length)})`,
    '(deny network-outbound (remote unix-socket (path-regex #"docker\\.sock$")))',
    '(deny appleevent-send)',
    '(deny lsopen)',
  ].join('\n');
}

/** sandbox-exec arguments that run `/bin/sh -c command` inside the profile. All paths must already be real paths. */
export function sandboxArgs(command: string, level: SandboxLevel, paths: SandboxPaths): string[] {
  const writable = level === 'workspace-write' ? paths.writable : [];
  const defines = [['DATA', paths.data], ['CABINET', paths.cabinet],
    ...credentialHome.map((item, index) => [`CREDENTIAL_${index}`, path.join(paths.home, item)]),
    ...protectedHome.map((item, index) => [`PROTECTED_${index}`, path.join(paths.home, item)]),
    ...writable.map((folder, index) => [`WRITE_${index}`, folder])];
  return ['-p', sandboxProfile(level, writable.length), ...defines.flatMap(([name, value]) => ['-D', `${name}=${value}`]), '/bin/sh', '-c', command];
}

/** Appended to a failed sandboxed command so the model asks for the run it needs instead of working around the sandbox. */
export function sandboxFailureNote(level: SandboxLevel, writable: string[]): string {
  const where = level === 'read-protect'
    ? 'This command ran with credential files, .env files and private keys unreadable'
    : `This command ran in the sandbox: writes are allowed only in ${writable.length ? writable.join(', ') : '(no work folder is set for this bot)'} and temp folders (not in .git/hooks or .git/config), the internet is blocked (localhost works), and credential files, .env files and private keys are unreadable`;
  return `[sandbox] ${where}. If it failed with "Operation not permitted" or a network error, run it again with outsideSandbox: true and a one-line justification; that run has no sandbox (the user is asked only in ask mode or for a deleting command).${level === 'workspace-write' && !writable.length ? ' Or ask the user to set a work folder for this bot (봇 설정 › 지식 › 참고 자료 › 연결된 폴더).' : ''} Do not work around the sandbox another way.`;
}

const segment = '[^;&|\\n]*';
/**
 * `unsandboxed`: the command needs something the read-protect profile blocks (credential reads, Docker socket, Apple events,
 * LaunchServices, protected-home writes) or changes the whole system, so it runs without a sandbox. `deletes`: it removes files,
 * history or disk contents, which a person always decides; the rest is shown on the card of a run that asked for another reason.
 */
const cautions: [RegExp, string, boolean, boolean][] = [
  [new RegExp(`(?:^|[^\\w.-])(?:\\S*/)?rm\\b${segment}\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b`), '폴더째 삭제 (rm -r)', false, true],
  [/(?:^|[^\w.-])(?:\S*\/)?(?:rm|rmdir|unlink)(?=\s|$|[;&|)])/, '파일 삭제 (rm)', false, true],
  [new RegExp(`\\bfind\\b${segment}\\s-delete\\b`), 'find로 일괄 삭제', false, true],
  [/(?:^|[^\w.-])(?:sudo|doas)\s/, '관리자 권한 (sudo)', true, false],
  [/\b(?:shutdown|reboot|halt)\b/, '컴퓨터 종료·재시동', true, false],
  [/\b(?:mkfs(?:\.\w+)?|diskutil\s+(?:erase\w*|partitionDisk|zeroDisk|secureErase|reformat)|tmutil\s+delete)\b/, '디스크·백업 지우기', true, true],
  [new RegExp(`(?:^|[^\\w.-])dd\\b${segment}\\bof=`), '디스크 직접 쓰기 (dd)', true, true],
  [/>\s*\/dev\/r?disk/, '디스크 직접 쓰기', true, true],
  [new RegExp(`\\bgit\\b${segment}\\bpush\\b${segment}(?:\\s(?:-f|--force(?:-with-lease)?|--mirror|--delete|-d|--no-verify)\\b|\\s[+:]\\S)`), '강제·삭제 push', true, true],
  [new RegExp(`\\bgit\\b${segment}\\breset\\b${segment}\\s--hard\\b`), '변경 내용 버림 (git reset --hard)', false, true],
  [new RegExp(`\\bgit\\b${segment}\\bclean\\b${segment}\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\\b`), '추적 안 된 파일 삭제 (git clean)', false, true],
  [new RegExp(`\\bgit\\b${segment}\\bcheckout\\b${segment}(?:\\s--\\s|\\s\\.(?:\\s|$)|\\s(?:-f|--force)\\b)`), '변경 내용 버림 (git checkout)', false, true],
  [new RegExp(`\\bgit\\b${segment}\\bswitch\\b${segment}\\s(?:--discard-changes|-f|--force)\\b`), '변경 내용 버림 (git switch)', false, true],
  [new RegExp(`\\bgit\\b${segment}\\brestore\\b(?:(?!${segment}\\s(?:--staged|-[a-zA-Z]*S)\\b)|${segment}\\s(?:--worktree|-[a-zA-Z]*W)\\b)`), '변경 내용 버림 (git restore)', false, true],
  [new RegExp(`\\bgit\\b${segment}\\b(?:stash\\s+(?:drop|clear)|branch\\b${segment}\\s(?:-[a-zA-Z]*[dD][a-zA-Z]*|--delete)\\b)`), 'stash·브랜치 삭제', false, true],
  [new RegExp(`\\bgit\\b${segment}\\bconfig\\b${segment}\\bcore\\.(?:hooksPath|fsmonitor|sshCommand)`), 'git 실행 설정 변경', true, false],
  [/\.git\/hooks\b/, 'git hook 변경', false, false],
  [new RegExp(`(?:^|[^\\w.-])(?:mv|rm)\\b${segment}\\s(?:\\S*/)?\\.git/?(?:\\s|$)`), '.git 폴더 이동·삭제', false, true],
  [new RegExp(`\\b(?:chmod|chown|chgrp)\\b${segment}\\s-[a-zA-Z]*R`), '권한 일괄 변경', false, false],
  [/\b(?:curl|wget)\b[^;\n]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh\b/, '내려받은 스크립트 바로 실행', false, false],
  [new RegExp(`\\bgh\\s+\\S+\\s+delete\\b|\\bgh\\s+api\\b${segment}\\s(?:-X|--method)[\\s=]*DELETE\\b`, 'i'), 'GitHub 항목 삭제 (gh delete)', true, true],
  [new RegExp(`\\brsync\\b${segment}\\s--(?:delete|remove-source-files)`), '파일 일괄 삭제 (rsync --delete)', false, true],
  [new RegExp(`(?:^|[^\\w.-])crontab\\b${segment}\\s-[a-zA-Z]*r`), '예약 작업 삭제 (crontab -r)', true, true],
  [/(?:^|[^\w.-])security\s+delete-/, '키체인 항목 삭제', true, true],
  [new RegExp(`(?:^|[^\\w.-])kubectl\\b${segment}\\sdelete\\b`), '클러스터 리소스 삭제 (kubectl delete)', true, true],
  [/(?:^|[^\w.-])(?:docker|podman)\s+(?:rm|rmi|(?:system|volume|image|container|network|builder)\s+(?:prune|rm|rmi))\b/, '컨테이너·이미지 삭제 (docker)', true, true],
  [/(?:^|[^\w.-])(?:osascript|launchctl|crontab)\b/, '다른 앱·예약 작업 제어', true, false],
  [/(?:^|[;&|(\n]\s*)open\s/, '다른 앱 열기 (open)', true, false],
  [/(?:^|[^\w.-])security\s+(?:find|dump|export|unlock|add|set|import)-?/, '키체인 접근', true, false],
  [/\bkill\s+-\S+\s+-1\b/, '모든 프로세스 종료', false, false],
  // Leaks: source made public, files sent out, credentials read or printed.
  [new RegExp(`\\bgh\\s+(?:repo\\s+(?:create|edit|fork)|gist\\b|release\\s+create|api\\b${segment}\\s(?:-X|--method)[\\s=]*(?:POST|PUT|PATCH))`), 'GitHub 저장소·gist 공개·변경', true, false],
  [/\b(?:npm|pnpm|yarn|bun)\s+publish\b|\btwine\s+upload\b|\b(?:poetry|uv|cargo|gem)\s+publish\b|\bgem\s+push\b|\b(?:docker|podman)\s+push\b/, '패키지·이미지 공개 배포', true, false],
  [new RegExp(`\\bgit\\b${segment}\\bremote\\s+(?:add|set-url)\\b`), 'git 원격 저장소 변경', true, false],
  [new RegExp(`\\b(?:curl|wget|http|https|xh)\\b${segment}(?:\\s(?:-T|--upload-file|-F|--form|--post-file|--body-file)\\b|\\s(?:-d|--data(?:-binary|-raw|-urlencode)?)\\s*['"]?@)`), '파일 업로드·전송', true, false],
  [/(?:^|[^\w.-])(?:scp|sftp|rsync|nc|ncat|netcat|socat|ftp)\s/, '다른 컴퓨터로 파일 전송', true, false],
  [/(?:^|[^\w.-])(?:docker|podman|colima|kubectl)\s/, '컨테이너·클러스터 제어', true, false],
  [/(?:^|[\s"'=:/])(?:~|\$HOME|\/Users\/[^/\s]+)\/(?:\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker\/config|\.kube|\.config\/(?:gh|gcloud|op)|\.codex\/auth|\.claude\/\.credentials|Library\/Keychains)/, '자격 증명 파일 접근', true, false],
  [/(?:^|[\s"'=/])(?:\.env(?:\.[\w.-]+)?|[\w.-]+\.(?:pem|p12|pfx)|id_(?:rsa|ecdsa|ed25519))(?:[\s"';|&)]|$)/, '비밀 파일 접근 (.env·개인 키)', true, false],
];

export interface HostCaution { reason: string; unsandboxed: boolean; deletes: boolean }

/**
 * What a host command does that the card names (and, for deleting, why it asks). This pattern list is the only gate that
 * decides whether a delete asks: deletes inside scripts (python shutil.rmtree, node fs.rmSync) are not caught, and the sandbox
 * only limits where they can write.
 */
export function hostCommandCautions(command: string): HostCaution[] {
  const found = cautions.filter(([pattern]) => pattern.test(command)).map(([, reason, unsandboxed, deletes]) => ({ reason, unsandboxed, deletes }));
  // `rm -r` already names the delete.
  return found.some(item => item.reason === '폴더째 삭제 (rm -r)') ? found.filter(item => item.reason !== '파일 삭제 (rm)') : found;
}

export interface ApprovedSandboxInput { mode: 'ask' | 'sandbox' | 'full'; secretEnv: boolean; outsideSandbox: boolean; available: boolean }
export interface ApprovedSandbox { level: SandboxLevel | undefined; cautions: string[]; requireHuman: boolean }

/**
 * How a host command runs, decided from the command and the bot's setting. No level means no sandbox: none exists (not macOS),
 * stored secrets or `outsideSandbox` were asked for, a matching caution needs what the profile blocks, or ask mode has no caution.
 * Any other caution runs read-protect. Only ask mode and deleting commands wait for a person; everything else runs without asking.
 */
export function approvedSandbox(command: string, input: ApprovedSandboxInput): ApprovedSandbox {
  const found = hostCommandCautions(command);
  const level: SandboxLevel | undefined = !input.available || input.secretEnv || input.outsideSandbox || found.some(item => item.unsandboxed) ? undefined
    : found.length ? 'read-protect' : input.mode === 'ask' ? undefined : input.mode === 'sandbox' ? 'workspace-write' : 'read-protect';
  return { level, cautions: found.map(item => item.reason), requireHuman: input.mode === 'ask' || found.some(item => item.deletes) };
}
