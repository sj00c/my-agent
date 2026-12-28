// Readiness of the PC My-bot runs on: Docker Desktop (+ WSL 2 on Windows), the bot images, the Python document engine,
// Hancom/Office automation and the Claude/Codex sign-in. At start the app runs the steps that need no administrator
// prompt by itself (start Docker Desktop, load the bundled images); installs that do (winget,
// WSL) start only from a click in Settings → 준비 상태 and let Windows show its own prompt — nothing is elevated silently.
// Platform effects (processes, registry, files) go through SetupDeps so the logic is testable on any OS.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ProviderReadiness } from '../shared/types.js';
import { AUTO_PREPARE_ORDER, blockingItems, FIX_ALL_ORDER, SETUP_IDS, type SetupFix, type SetupId, type SetupItem, type SetupJob, type SetupRun, type SetupStatus } from '../shared/setup.js';
import { FeatureError, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { DEFAULT_PYTHONS, PY_LAUNCHER, pythonEnv } from './hwp-report.js';
import { isPackagedApp, resourcePath } from './resources.js';

export interface RunResult {
  /** Exit code; null when the program could not start or was killed (timeout, cancel). */
  code: number | null;
  stdout: string;
  stderr: string;
}
export interface RunOptions {
  timeout?: number;
  signal?: AbortSignal;
  /** Receives each cleaned output line (stdout and stderr) while the program runs. */
  onLine?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}
export type ImageKind = 'runner' | 'computer';
export interface SetupDeps {
  platform: NodeJS.Platform;
  /** Environment of this server process; PATH may be extended when Docker Desktop was installed after start-up. */
  env: NodeJS.ProcessEnv;
  /** Runs a program without a shell; never rejects. */
  run(command: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  /** Starts a GUI program detached from this server (Docker Desktop). */
  launch(command: string): void;
  exists(file: string): boolean;
  /** File names directly inside a folder; throws when the folder is missing. */
  list(dir: string): string[];
  /** Deletes one file. */
  remove(file: string): void;
  /** resourcePath(): bundled assets (python/, images/, docker-contexts/, or the repository in development). */
  resources(...parts: string[]): string;
  /** Interpreters tried in order (DEFAULT_PYTHONS: the bundled one first in a packaged Windows app). */
  pythons: readonly string[];
  /** The interpreter shipped with the app; it is repaired by reinstalling, never by pip. */
  bundledPython?: string;
  accounts(): Promise<ProviderReadiness[]>;
  /** The 서류함 folder and whether the startup check could write to it (undefined: not checked yet); absent in tests that skip the item. */
  cabinet?(): { root: string; writable: boolean | undefined };
  /** The login flow's own CLI discovery (auth.ts findAgentCli). */
  images: Record<ImageKind, string>;
  /** Windows file dialog for the Hancom security module DLL; undefined when the user cancels. */
  pickFile(): Promise<string | undefined>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const DOCKER_DOWNLOAD_URL = 'https://www.docker.com/products/docker-desktop/';
export const DOCKER_WINDOWS_URL = 'https://docs.docker.com/desktop/setup/install/windows-install/';
export const WSL_URL = 'https://learn.microsoft.com/ko-kr/windows/wsl/install';
export const PYTHON_URL = 'https://www.python.org/downloads/';
/** Hancom's official HwpAutomation page (API manual and the file-path security module download). */
export const HANCOM_DEVELOPER_URL = 'https://developer.hancom.com/hwpautomation';
export const HWP_PROGID = 'HWPFrame.HwpObject';
export const HWP_MODULES_KEY = 'HKCU\\Software\\HNC\\HwpAutomation\\Modules';
/** The value name in Hancom's own registry sample; engine.py's pick_security_module prefers it. */
export const SECURITY_MODULE_NAME = 'FilePathCheckerModuleExample';
// `--source winget`: without it winget also searches the Microsoft Store source, which fails on many company networks
// (certificate pinning, blocked store) and aborts the install even though the package is in the winget source.
export const WINGET_DOCKER_ARGS = ['install', '-e', '--id', 'Docker.DockerDesktop', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements'] as const;
/** Anthropic's official WinGet package (per-user, no administrator rights): https://code.claude.com/docs/en/install */
/** winget results that leave the package installed: done, no applicable upgrade, already installed, reboot to finish. */
const WINGET_INSTALLED = new Set([0, 0x8A15002B, 0x8A150061, 0x8A150109]);
const DEFAULT_IMAGES: Record<ImageKind, string> = { runner: 'agent-desk-runner:local', computer: 'agent-desk-computer:local' };
const IMAGE_NAMES: Record<ImageKind, string> = { runner: '봇 실행', computer: '컴퓨터 사용' };
/**
 * Contract version between this server and its Docker images. Must equal the `LABEL my-bot.image-version` of
 * runner/Dockerfile and computer/Dockerfile; bump both whenever the server/image contract or the image contents change.
 * An image with another (or no) label is outdated: setup offers the rebuild and /api/health reports imageReady false.
 */
export const IMAGE_VERSION: Record<ImageKind, string> = { runner: '4', computer: '2' };
export const IMAGE_VERSION_LABEL = 'my-bot.image-version';
export const IMAGE_VERSION_FORMAT = `{{index .Config.Labels "${IMAGE_VERSION_LABEL}"}}`;
const DOCKER_START_WAIT_MS = 240_000;
const DOCKER_POLL_MS = 3_000;
/** The closing check of a run re-checks steps it just finished up to RECHECKS times, RECHECK_MS apart. */
const RECHECKS = 3;
const RECHECK_MS = 10_000;
const LOG_LINES = 200;

/** Modules the office-form engine and the hwp_report builder import, with the pip distribution providing each. */
export const ENGINE_MODULES: readonly { module: string; pip: string; windowsOnly?: true }[] = [
  { module: 'hwpx', pip: 'python-hwpx' },
  { module: 'hwp5', pip: 'pyhwp' },
  { module: 'olefile', pip: 'olefile' },
  { module: 'lxml', pip: 'lxml' },
  { module: 'pptx', pip: 'python-pptx' },
  { module: 'openpyxl', pip: 'openpyxl' },
  { module: 'fontTools', pip: 'fonttools' },
  { module: 'pypdfium2', pip: 'pypdfium2' },
  { module: 'PIL', pip: 'pillow' },
  { module: 'comtypes', pip: 'comtypes', windowsOnly: true },
];
const PYTHON_PROBE = [
  'import importlib, json, sys',
  'missing = []',
  'for name in sys.argv[1:]:',
  '    try: importlib.import_module(name)',
  '    except Exception: missing.append(name)',
  'print(json.dumps({"exe": sys.executable, "version": "%d.%d.%d" % sys.version_info[:3], "missing": missing}))',
].join('\n');

/** A fix that failed with a message for the user. */
export class SetupFailure extends Error {}
interface FixRun { signal: AbortSignal; log(line: string): void }
export interface FixInput { path?: string }
interface FixPlan {
  run(fix: FixRun, input: FixInput): Promise<string>;
  /** Rejects bad input with FeatureError(400) before the job starts. */
  validate?(input: FixInput): void;
  /** Appended to the message when the job is cancelled. */
  cancelNote?: string;
  /** Windows must restart or sign out before Docker can start: "한 번에 준비" still runs the other installs, skips the
   * steps that need the Docker engine (ENGINE_STEPS) and ends in `restart`. */
  restartAfter?: true;
}
interface Evaluated { items: SetupItem[]; plans: Partial<Record<SetupId, FixPlan>> }
interface Checked { item: SetupItem; plan?: FixPlan }
interface DockerProbe { cli: boolean; running: boolean; installed: boolean; version: string; app: string }

const item = (id: SetupId, label: string, state: SetupItem['state'], detail: string, extra: { optional?: true; fix?: SetupFix } = {}): SetupItem =>
  ({ id, label, state, detail, ...extra });

function programFiles(env: NodeJS.ProcessEnv): string {
  return env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
}
function dockerDesktopApp(deps: SetupDeps): string {
  if (deps.platform === 'win32') return path.win32.join(programFiles(deps.env), 'Docker', 'Docker', 'Docker Desktop.exe');
  return deps.platform === 'darwin' ? '/Applications/Docker.app' : '';
}
/**
 * Engine version; non-zero exit when the engine is unreachable. Not `docker info`: it runs every CLI plugin for its
 * metadata, 7–12 s with Docker Desktop for Windows' 14 plugins, past this timeout (`docker version`: ~1 s).
 */
export const DOCKER_ENGINE_VERSION: readonly string[] = ['version', '--format', '{{.Server.Version}}'];
const dockerEngine = (deps: SetupDeps, signal?: AbortSignal) => deps.run('docker', DOCKER_ENGINE_VERSION, { timeout: 10_000, signal });

async function probeDocker(deps: SetupDeps): Promise<DockerProbe> {
  let engine = await dockerEngine(deps);
  if (engine.code === null && deps.platform === 'win32') {
    // Installed after this server started (or PATH not refreshed yet): use Docker Desktop's own CLI folder.
    const bin = path.win32.join(programFiles(deps.env), 'Docker', 'Docker', 'resources', 'bin');
    if (deps.exists(path.win32.join(bin, 'docker.exe'))) {
      deps.env.PATH = `${bin};${deps.env.PATH ?? ''}`;
      engine = await dockerEngine(deps);
    }
  }
  const app = dockerDesktopApp(deps);
  const version = engine.stdout.trim();
  return { cli: engine.code !== null, running: engine.code === 0 && Boolean(version), installed: engine.code !== null || Boolean(app && deps.exists(app)), version, app };
}

/** winget answers, also when App Installer's alias folder is missing from PATH (managed PCs sometimes drop it). */
async function probeWinget(deps: SetupDeps): Promise<boolean> {
  if ((await deps.run('winget', ['--version'], { timeout: 15_000 })).code === 0) return true;
  if (deps.platform !== 'win32' || !deps.env.LOCALAPPDATA) return false;
  const apps = path.win32.join(deps.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
  if (!deps.exists(path.win32.join(apps, 'winget.exe'))) return false;
  deps.env.PATH = `${deps.env.PATH ?? ''};${apps}`;
  return (await deps.run('winget', ['--version'], { timeout: 15_000 })).code === 0;
}

function checkDocker(deps: SetupDeps, docker: DockerProbe, winget: () => Promise<boolean>): Promise<Checked> | Checked {
  const label = 'Docker Desktop';
  if (docker.running) return { item: item('docker', label, 'ok', `Docker 엔진 ${docker.version} 실행 중`) };
  const windows = deps.platform === 'win32';
  if (docker.installed) {
    if ((windows || deps.platform === 'darwin') && deps.exists(docker.app)) return {
      item: item('docker', label, 'action', 'Docker Desktop 설치됨 · 실행 중 아님', { fix: { kind: 'auto', label: 'Docker Desktop 시작' } }),
      plan: { run: fix => startDocker(deps, docker.app, fix) },
    };
    return { item: item('docker', label, 'action', 'Docker Desktop 설치됨 · 실행 중 아님\n① 응용 프로그램에서 Docker Desktop 실행 ② [다시 확인]', { fix: { kind: 'manual', label: 'Docker Desktop을 직접 실행' } }) };
  }
  const detail = 'Docker Desktop 없음 · 봇 실행에 필요';
  if (!windows) return { item: item('docker', label, 'missing', detail, { fix: { kind: 'manual', label: '다운로드 페이지 열기', url: DOCKER_DOWNLOAD_URL } }) };
  return winget().then(available => available
    ? {
      item: item('docker', label, 'missing', `${detail}\n설치 중 관리자 확인 창이 뜨면 "예" 선택\n설치 후 PC를 다시 시작해야 할 수 있음`, { fix: { kind: 'consent', label: 'Docker Desktop 설치 (winget)' } }),
      plan: { run: fix => installDocker(deps, fix), cancelNote: '\n※ 이미 시작된 설치 프로그램은 끝까지 진행될 수 있음', restartAfter: true },
    }
    : { item: item('docker', label, 'missing', `${detail}\n앱 설치 관리자(winget)가 없어 공식 설치 파일로 직접 설치`, { fix: { kind: 'manual', label: '설치 안내 열기', url: DOCKER_WINDOWS_URL } }) });
}

async function startDocker(deps: SetupDeps, app: string, fix: FixRun): Promise<string> {
  fix.log('Docker Desktop 시작');
  deps.launch(app);
  for (let waited = DOCKER_POLL_MS; waited <= DOCKER_START_WAIT_MS; waited += DOCKER_POLL_MS) {
    await deps.sleep(DOCKER_POLL_MS, fix.signal);
    // The same "running" test as probeDocker: exit 0 and a server version.
    const engine = await dockerEngine(deps, fix.signal);
    if (engine.code === 0 && engine.stdout.trim()) return 'Docker Desktop 실행됨';
    if (waited % 15_000 === 0) fix.log(`Docker 엔진을 기다리는 중… ${waited / 1000}초`);
  }
  throw new SetupFailure('4분 안에 Docker 엔진이 준비되지 않음\nDocker Desktop 창 확인: 첫 실행이면 서비스 약관 동의·WSL 업데이트 안내가 뜰 수 있음');
}

async function installDocker(deps: SetupDeps, fix: FixRun): Promise<string> {
  fix.log('Docker Desktop 설치 시작 · 관리자 확인 창이 뜨면 "예" 선택');
  const result = await deps.run('winget', WINGET_DOCKER_ARGS, { signal: fix.signal, onLine: fix.log, timeout: 60 * 60_000 });
  fix.signal.throwIfAborted();
  // Windows exit codes are DWORDs; winget's HRESULTs arrive as large unsigned numbers.
  const code = result.code === null ? null : result.code >>> 0;
  if (code !== null && WINGET_INSTALLED.has(code)) {
    return 'Docker Desktop 설치 완료\nPC를 다시 시작하면 My-bot이 Docker Desktop을 실행\n※ 첫 실행 시 Docker 창의 서비스 약관에 동의';
  }
  throw new SetupFailure(code === null
    ? '앱 설치 관리자(winget) 실행 실패\nMicrosoft Store에서 "앱 설치 관리자" 업데이트 또는 Docker 공식 설치 파일 사용'
    : `Docker Desktop 설치 실패 (코드 0x${code.toString(16).toUpperCase()})\n관리자 확인 창에서 "예"를 눌렀는지 확인 후 다시 시도`);
}

async function checkWsl(deps: SetupDeps, docker: DockerProbe): Promise<Checked> {
  const label = 'WSL 2 (Docker 실행 기반)';
  if (docker.running) return { item: item('wsl', label, 'ok', 'Docker 엔진이 실행 중이므로 WSL 2도 준비되어 있습니다.') };
  // wsl.exe writes UTF-16 unless WSL_UTF8 is set.
  const env = { ...deps.env, WSL_UTF8: '1' };
  const status = await deps.run('wsl', ['--status'], { timeout: 20_000, env });
  const installed = status.code === 0 && !/not installed|설치되어 있지 않/i.test(status.stdout + status.stderr);
  const wslRun = (args: string[], done: string): FixPlan => ({
    run: async fix => {
      fix.log('WSL 준비 시작 · 관리자 확인 창이 뜨면 "예" 선택');
      const result = await deps.run('wsl', args, { env, signal: fix.signal, onLine: fix.log, timeout: 30 * 60_000 });
      fix.signal.throwIfAborted();
      if (result.code === 0) return done;
      throw new SetupFailure(`WSL 명령 실패 (코드 ${result.code ?? '실행 불가'})\n관리자 확인 창에서 "예"를 눌렀는지 확인\n계속 실패하면 Microsoft 안내 참고: ${WSL_URL}`);
    },
  });
  if (!installed) return {
    item: item('wsl', label, 'missing', 'Docker Desktop용 WSL 2 미설치\n설치 후 PC를 다시 시작해야 함', { fix: { kind: 'consent', label: 'WSL 2 설치' } }),
    plan: { ...wslRun(['--install', '--no-distribution'], 'WSL 설치 완료 · PC를 다시 시작하면 적용됨'), restartAfter: true },
  };
  const version = await deps.run('wsl', ['--version'], { timeout: 20_000, env });
  if (version.code === 0) return { item: item('wsl', label, 'ok', version.stdout.split(/\r?\n/).find(line => line.trim())?.trim() || 'WSL 설치됨') };
  return {
    item: item('wsl', label, 'action', '오래된 WSL 설치됨\nDocker Desktop에는 최신 WSL이 필요', { fix: { kind: 'consent', label: 'WSL 업데이트' } }),
    plan: wslRun(['--update'], 'WSL 업데이트 완료 · Docker Desktop 다시 시작 필요'),
  };
}

type ImageSource = { kind: 'load'; archive: string } | { kind: 'build'; args: string[] };
/** File name of a bundled image archive: it names the image version it holds (desktop/package.mjs --with-images). */
export const imageArchiveName = (kind: ImageKind, version = IMAGE_VERSION[kind]) => `agent-desk-${kind}-v${version}.tar.gz`;

const IMAGE_ARCHIVE_PATTERN = /^agent-desk-(?:runner|computer)(?:-v\d+)?\.tar\.gz$/;

/**
 * A Windows update swaps the app folder but an old image archive (hundreds of MB) can stay behind in resources/app/images.
 * A packaged Windows app deletes the archives that match the archive naming but are not this version's two names; every
 * other file, and any other platform or an unpackaged run, is left alone. Returns the deleted names; never throws.
 */
export function pruneStaleImageArchives(deps: Pick<SetupDeps, 'platform' | 'env' | 'resources' | 'list' | 'remove'>): string[] {
  if (deps.platform !== 'win32' || !isPackagedApp(deps.env)) return [];
  const current = new Set([imageArchiveName('runner'), imageArchiveName('computer')]);
  const dir = deps.resources('images');
  let names: string[];
  try { names = deps.list(dir); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    if (!IMAGE_ARCHIVE_PATTERN.test(name) || current.has(name)) continue;
    try { deps.remove(deps.resources('images', name)); removed.push(name); } catch (error) { console.warn(`Could not delete the old image archive ${name}: ${(error as Error).message}`); }
  }
  if (removed.length) console.log(`Deleted old image archives: ${removed.join(', ')}`);
  return removed;
}

/**
 * Bundled image archive of this version, else a bundled build context, else the repository Dockerfile (npm run
 * runner:build). An archive of another version (carried over from an older full package by a Windows update) is never
 * loaded: it would restore the old image every start. Builds pass AGENT_DESK_APT_MIRROR (a Debian mirror host for
 * networks that block deb.debian.org) when it is set.
 */
export function imageSource(deps: ImageDeps, kind: ImageKind): ImageSource | undefined {
  const archive = deps.resources('images', imageArchiveName(kind));
  if (deps.exists(archive) && !staleArchives.get(deps)?.has(archive)) return { kind: 'load', archive };
  const image = deps.images[kind];
  const mirror = deps.env.AGENT_DESK_APT_MIRROR?.trim();
  const build = ['build', ...(mirror ? ['--build-arg', `AGENT_DESK_APT_MIRROR=${mirror}`] : []), '-t', image];
  const context = deps.resources('docker-contexts', kind);
  if (deps.exists(deps.resources('docker-contexts', kind, 'Dockerfile'))) return { kind: 'build', args: [...build, context] };
  const dockerfile = deps.resources(kind, 'Dockerfile');
  if (deps.exists(dockerfile) && deps.exists(deps.resources('package.json'))) return { kind: 'build', args: [...build, '-f', dockerfile, deps.resources()] };
  return undefined;
}

/** What one probe of a bot image found: `outdated` is an image built for another contract version (or before the label existed). */
export type ImageProbe = 'ready' | 'missing' | 'outdated' | 'engine-down';

/**
 * The one image check: the health endpoint, the checklist and the mail readiness all ask it. A successful inspect proves
 * the engine is reachable too; the engine version only runs to tell "engine unreachable" from "image missing".
 */
export async function probeImage(kind: ImageKind, image: string, run: (args: readonly string[]) => Promise<string>): Promise<ImageProbe> {
  try {
    return (await run(['image', 'inspect', image, '--format', IMAGE_VERSION_FORMAT])).trim() === IMAGE_VERSION[kind] ? 'ready' : 'outdated';
  } catch {
    try { await run(DOCKER_ENGINE_VERSION); return 'missing'; } catch { return 'engine-down'; }
  }
}

async function dockerOutput(deps: SetupDeps, args: readonly string[]): Promise<string> {
  const result = await deps.run('docker', args, { timeout: 10_000 });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
}

type ImageDeps = Pick<SetupDeps, 'env' | 'exists' | 'resources' | 'images'>;
/** Skip a corrupt or incompatible archive for this run. A build still requires consent. */
const staleArchives = new WeakMap<ImageDeps, Set<string>>();

function imageFailureHint(output: string): string {
  if (/no space left|disk full|not enough space|ENOSPC/i.test(output)) return '디스크 공간이 부족합니다. PC와 Docker Desktop의 저장 공간을 확보한 뒤 다시 시도하세요.';
  if (/x509:|certificate verify failed|self.signed certificate/i.test(output)) return '인증서를 확인하지 못했습니다. 사내망이라면 관리자에게 Docker의 프록시와 인증서 설정을 확인해 달라고 요청하세요.';
  if (/toomanyrequests|429 Too Many Requests|pull rate limit/i.test(output)) return '이미지 다운로드 한도에 도달했습니다. Docker Desktop에 로그인하거나 잠시 후 다시 시도하세요.';
  if (/no matching manifest.*windows|cannot be used on this platform.*windows|linux.*cannot be used on this platform/i.test(output)) return 'Docker Desktop에서 Linux 컨테이너로 전환한 뒤 다시 시도하세요.';
  if (/cannot connect to the docker daemon|dockerDesktopLinuxEngine|docker_engine|daemon is not running/i.test(output)) return 'Docker Desktop을 열고 엔진이 실행된 뒤 다시 시도하세요.';
  if (/no such host|i\/o timeout|TLS handshake timeout|temporary failure resolving|proxyconnect|connection (reset|refused)|EAI_AGAIN|ENOTFOUND/i.test(output)) return '다운로드 서버에 연결하지 못했습니다. 인터넷 연결과 Docker Desktop의 프록시 설정을 확인하세요.';
  return '시스템 상태에서 [작업 기록]을 열어 마지막 오류를 확인하세요.';
}

/** Each image has its own checklist item: the runner image blocks every bot, the computer image only what opens Dooray mail and uses the computer. */
const IMAGE_ITEMS = { runner: { id: 'images', label: '봇 실행 이미지' }, computer: { id: 'computer', label: '컴퓨터 사용 이미지' } } as const satisfies Record<ImageKind, { id: SetupId; label: string }>;
const COMPUTER_IMAGE_NOTE = '두레이 메일 처리(받은 요청 봇)와 컴퓨터 사용 도구에 필요\n없으면 두레이 메일은 이 이미지가 준비될 때까지 대기';

async function checkImage(deps: SetupDeps, docker: DockerProbe, kind: ImageKind): Promise<Checked> {
  const { id, label } = IMAGE_ITEMS[kind];
  const image = deps.images[kind];
  const make = (state: SetupItem['state'], detail: string, fix?: SetupFix) => item(id, label, state, kind === 'computer' ? `${detail}\n${COMPUTER_IMAGE_NOTE}` : detail, { ...kind === 'computer' ? { optional: true as const } : {}, ...fix ? { fix } : {} });
  if (!docker.running) return { item: make('missing', 'Docker Desktop이 실행된 뒤에 확인합니다.') };
  const probe = await probeImage(kind, image, args => dockerOutput(deps, args));
  if (probe === 'ready') return { item: make('ok', `${image} 준비됨`) };
  if (probe === 'engine-down') return { item: make('missing', 'Docker Desktop이 실행된 뒤에 확인합니다.') };
  const outdated = probe === 'outdated';
  const state = kind === 'runner' || !outdated ? 'missing' : 'action';
  const names = outdated ? `${IMAGE_NAMES[kind]} 이미지가 이 버전의 My-bot과 맞지 않음\n다시 만들어야 ${kind === 'runner' ? '봇 실행' : '컴퓨터 사용'} 가능` : `${IMAGE_NAMES[kind]} 이미지 없음`;
  const source = imageSource(deps, kind);
  if (!source) return { item: make(state, `${names}\n사용할 수 있는 이미지 원본이 없음\n※ 최신 My-bot 다시 설치 필요`, { kind: 'manual', label: '앱 다시 설치' }) };
  const builds = source.kind === 'build';
  const verb = builds ? '만들기' : '불러오기';
  return {
    item: make(state, `${names}\n${builds ? '인터넷에서 기반 이미지를 받아 이 컴퓨터에서 만듦 (10~30분, 디스크 약 4GB)' : '앱에 포함된 이미지를 Docker로 불러옴 (몇 분, 디스크 약 4GB)'}`, { kind: builds ? 'consent' : 'auto', label: `이미지 ${verb}` }),
    plan: {
      run: async fix => {
        fix.log(`${IMAGE_NAMES[kind]} 이미지(${image}) ${verb}`);
        const args = source.kind === 'load' ? ['load', '-i', source.archive] : source.args;
        const result = await deps.run('docker', args, { signal: fix.signal, onLine: fix.log, timeout: (builds ? 90 : 30) * 60_000 });
        fix.signal.throwIfAborted();
        function rejectArchive(archive: string): never {
          const skipped = staleArchives.get(deps) ?? new Set<string>();
          skipped.add(archive);
          staleArchives.set(deps, skipped);
          throw new SetupFailure(`앱에 포함된 ${IMAGE_NAMES[kind]} 이미지를 사용할 수 없습니다.\n${imageSource(deps, kind) ? '시스템 상태에서 [이미지 만들기]를 눌러 새로 만드세요.' : '최신 My-bot을 다시 설치하세요.'}`);
        }
        if (result.code !== 0) {
          const output = `${result.stderr}\n${result.stdout}`;
          if (source.kind === 'load' && /invalid tar header|gzip: invalid (header|checksum)|unexpected EOF/i.test(output)) rejectArchive(source.archive);
          throw new SetupFailure(`${IMAGE_NAMES[kind]} 이미지 ${verb} 실패 (코드 ${result.code ?? '중단'})\n${imageFailureHint(output)}`);
        }
        if (source.kind === 'load' && image !== DEFAULT_IMAGES[kind]) {
          const tagged = await deps.run('docker', ['tag', DEFAULT_IMAGES[kind], image], { timeout: 30_000, signal: fix.signal });
          if (tagged.code !== 0) throw new SetupFailure(`불러온 이미지의 이름을 ${image}(으)로 바꾸지 못함`);
        }
        const verify = () => probeImage(kind, image, args => dockerOutput(deps, args));
        let checked = await verify();
        for (let attempt = 0; attempt < RECHECKS && (checked === 'missing' || checked === 'engine-down'); attempt++) {
          await deps.sleep(DOCKER_POLL_MS, fix.signal);
          checked = await verify();
        }
        if (checked === 'engine-down') throw new SetupFailure('Docker 엔진이 응답하지 않습니다. Docker Desktop을 다시 시작한 뒤 시스템 상태를 확인하세요.');
        if (checked === 'missing') throw new SetupFailure(`${image} 이미지를 Docker에서 찾지 못했습니다. Docker Desktop의 Images 목록과 실행 로그를 확인하세요.`);
        if (checked === 'outdated' && source.kind === 'load') rejectArchive(source.archive);
        if (checked === 'outdated') throw new SetupFailure(`${IMAGE_NAMES[kind]} 이미지 버전이 맞지 않습니다. 최신 My-bot을 설치하세요.`);
        return `${IMAGE_NAMES[kind]} 이미지가 준비되었습니다.`;
      },
    },
  };
}

interface PythonProbe { exe: string; version: string; missing: string[] }
async function probePythonModules(deps: SetupDeps, python: string, modules: readonly string[]): Promise<PythonProbe | undefined> {
  const args = [...python === PY_LAUNCHER ? ['-3'] : [], '-c', PYTHON_PROBE, ...modules];
  const result = await deps.run(python, args, { timeout: 60_000, env: pythonEnv(deps.platform, deps.env) });
  if (result.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).pop() ?? '') as PythonProbe;
    return typeof parsed.exe === 'string' && Array.isArray(parsed.missing) ? parsed : undefined;
  } catch { return undefined; }
}

const samePath = (a: string, b: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase() : path.resolve(a) === path.resolve(b);

async function checkPython(deps: SetupDeps): Promise<Checked> {
  const label = '문서 엔진 (Python)';
  const modules = ENGINE_MODULES.filter(entry => !entry.windowsOnly || deps.platform === 'win32');
  // The same interpreter the engine uses: the first that can import python-hwpx; else the first that runs at all.
  let chosen: PythonProbe | undefined;
  let fallback: PythonProbe | undefined;
  for (const python of deps.pythons) {
    const probe = await probePythonModules(deps, python, modules.map(entry => entry.module));
    if (!probe) continue;
    if (!probe.missing.includes('hwpx')) { chosen = probe; break; }
    fallback ??= probe;
  }
  const found = chosen ?? fallback;
  // Only the document tools need it: bots run without it, so it never blocks.
  const make = (state: SetupItem['state'], detail: string, fix?: SetupFix) => item('python', label, state, detail, { optional: true, ...fix ? { fix } : {} });
  if (!found) {
    return { item: make('missing', `문서(한글·PowerPoint·Excel) 작성에 필요한 Python 3을 찾지 못함\n확인한 경로: ${deps.pythons.join(', ')}${deps.bundledPython ? '\n※ 앱에 포함된 Python이 없거나 실행되지 않으면 My-bot 다시 설치' : ''}`,
      { kind: 'manual', label: 'Python 설치 페이지 열기', url: PYTHON_URL }) };
  }
  if (!found.missing.length) return { item: make('ok', `Python ${found.version} · 엔진 패키지 모두 준비됨 (${found.exe})`) };
  const packages = modules.filter(entry => found.missing.includes(entry.module)).map(entry => entry.pip);
  const detail = `Python ${found.version} · 빠진 패키지: ${packages.join(', ')}`;
  if (deps.bundledPython && samePath(found.exe, deps.bundledPython, deps.platform)) {
    return { item: make('action', `${detail}\n앱에 포함된 Python이 손상됨\n※ My-bot 다시 설치 필요`, { kind: 'manual', label: '앱 다시 설치' }) };
  }
  return {
    item: make('action', `${detail}\n이 사용자 계정에만 설치\n※ pyhwp는 AGPL 라이선스`, { kind: 'auto', label: '패키지 설치 (pip)' }),
    plan: {
      run: async fix => {
        fix.log(`pip 설치: ${packages.join(' ')}`);
        const result = await deps.run(found.exe, ['-m', 'pip', 'install', '--user', ...packages], { env: pythonEnv(deps.platform, deps.env), signal: fix.signal, onLine: fix.log, timeout: 20 * 60_000 });
        fix.signal.throwIfAborted();
        if (result.code === 0) return `패키지 설치 완료: ${packages.join(', ')}`;
        const output = result.stdout + result.stderr;
        if (/externally-managed-environment/.test(output)) throw new SetupFailure(`이 Python은 시스템이 관리해 pip 설치가 막혀 있음\npython.org의 Python 설치 또는 터미널에서 직접 설치:\n${found.exe} -m pip install --user --break-system-packages ${packages.join(' ')}`);
        if (/No module named pip/.test(output)) throw new SetupFailure('이 Python에는 pip이 없음\npython.org에서 Python 설치 후 다시 확인');
        throw new SetupFailure(`pip 설치 실패 (코드 ${result.code ?? '중단'})\n인터넷 연결 확인 후 위 기록 참고`);
      },
    },
  };
}

async function regQuery(deps: SetupDeps, key: string, view?: '32'): Promise<string | undefined> {
  const result = await deps.run('reg', ['query', key, ...view ? [`/reg:${view}`] : []], { timeout: 10_000 });
  return result.code === 0 ? result.stdout : undefined;
}
async function comRegistered(deps: SetupDeps, progid: string): Promise<boolean> {
  return (await regQuery(deps, `HKCR\\${progid}\\CLSID`)) !== undefined || (await regQuery(deps, `HKCR\\${progid}\\CLSID`, '32')) !== undefined;
}

/** String values of `reg query <key>` output ("    name    REG_SZ    data"). */
export function parseRegValues(output: string): { name: string; type: string; data: string }[] {
  return output.split(/\r?\n/).flatMap(line => {
    const match = /^\s+(.+?)\s{2,}(REG_SZ|REG_EXPAND_SZ)(?:\s{2,}(.*))?$/.exec(line);
    return match ? [{ name: match[1], type: match[2], data: (match[3] ?? '').trim() }] : [];
  });
}
function expandWindowsVariables(value: string, env: NodeJS.ProcessEnv): string {
  const upper = new Map(Object.entries(env).map(([key, data]) => [key.toUpperCase(), data]));
  return value.replace(/%([^%]+)%/g, (whole, name: string) => upper.get(name.toUpperCase()) ?? whole);
}
/** Same preference as engine.py's pick_security_module. */
export function pickSecurityModule(names: readonly string[]): string | undefined {
  for (const preferred of [SECURITY_MODULE_NAME, 'FilePathCheckerModule']) if (names.includes(preferred)) return preferred;
  return names.find(name => name.toLowerCase().includes('filepath'));
}

/** Windows only (COM automation); other systems do not list it. */
async function checkHancom(deps: SetupDeps): Promise<{ hancom: Checked; security?: Checked } | undefined> {
  const label = '한글(한컴오피스) 자동화';
  if (deps.platform !== 'win32') return undefined;
  const securityLabel = '한글 파일 접근 보안 모듈';
  if (!await comRegistered(deps, HWP_PROGID)) {
    return {
      hancom: { item: item('hancom', label, 'missing', '한컴오피스 한글 미설치\n한글 없이도 HWP·HWPX 문서 작성·검사 가능 (한글로 그린 미리보기만 생략)', { optional: true }) },
    };
  }
  const hancom: Checked = { item: item('hancom', label, 'ok', `한글 자동화 개체(${HWP_PROGID}) 등록됨`, { optional: true }) };
  const values = parseRegValues(await regQuery(deps, HWP_MODULES_KEY) ?? '');
  const usable = values.filter(value => value.data && deps.exists(expandWindowsVariables(value.data, deps.env)));
  const chosen = pickSecurityModule(usable.map(value => value.name));
  if (chosen) return { hancom, security: { item: item('hancom-security', securityLabel, 'ok', `보안 모듈 등록됨: ${chosen} (${usable.find(value => value.name === chosen)!.data})`, { optional: true }) } };
  return {
    hancom,
    security: {
      item: item('hancom-security', securityLabel, 'action', '상태: 미등록 → 한글 미리보기 때마다 "접근 허용" 창 뜸\n'
        + '① [한컴디벨로퍼 열기] → 보안 모듈 ZIP 받기\n'
        + '② 압축 풀기 → 문서\\HwpAutomation에 보관 (DLL 삭제 금지)\n'
        + '③ [보안 모듈 등록] → DLL 선택\n'
        + '※ 한컴 라이선스상 앱에 포함하지 않음 (개인·비상업 무료)',
      { optional: true, fix: { kind: 'consent', label: '보안 모듈 등록', url: HANCOM_DEVELOPER_URL, needsPath: true } }),
      plan: {
        validate: input => { validateModulePath(deps, input.path); },
        run: async (fix, input) => {
          const file = validateModulePath(deps, input.path);
          fix.log(`${HWP_MODULES_KEY}\\${SECURITY_MODULE_NAME} = ${file}`);
          const result = await deps.run('reg', ['add', HWP_MODULES_KEY, '/v', SECURITY_MODULE_NAME, '/t', 'REG_SZ', '/d', file, '/f'], { timeout: 15_000, signal: fix.signal, onLine: fix.log });
          fix.signal.throwIfAborted();
          if (result.code !== 0) throw new SetupFailure('레지스트리 기록 실패');
          return '보안 모듈 등록 완료 · 실행 중인 한글은 닫았다가 다시 열기';
        },
      },
    },
  };
}

function validateModulePath(deps: SetupDeps, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new FeatureError(400, '보안 모듈 DLL 파일 선택 필요');
  const file = value.trim();
  if (file.length > 1024 || /[\0-\x1f"]/.test(file) || !path.win32.isAbsolute(file) || !/\.dll$/i.test(file)) throw new FeatureError(400, '보안 모듈은 전체 경로의 .dll 파일만 가능');
  if (!deps.exists(file)) throw new FeatureError(400, '선택한 DLL 파일 없음');
  return file;
}

/** Windows only (COM automation); other systems do not list it. */
async function checkOffice(deps: SetupDeps): Promise<Checked | undefined> {
  const label = 'PowerPoint · Excel';
  if (deps.platform !== 'win32') return undefined;
  const apps = [{ name: 'PowerPoint', progid: 'PowerPoint.Application' }, { name: 'Excel', progid: 'Excel.Application' }];
  const registered = await Promise.all(apps.map(app => comRegistered(deps, app.progid)));
  const missing = apps.filter((_, index) => !registered[index]).map(app => app.name);
  if (!missing.length) return { item: item('office', label, 'ok', 'PowerPoint·Excel 자동화 사용 가능', { optional: true }) };
  return { item: item('office', label, 'missing', `${missing.join('·')} 미설치\n양식 작성은 가능 (해당 앱으로 그린 미리보기만 생략)`, { optional: true }) };
}

function checkCabinet(deps: SetupDeps, cabinet: { root: string; writable: boolean | undefined }): Checked {
  const label = '서류함';
  if (cabinet.writable) return { item: item('cabinet', label, 'ok', `${cabinet.root}\n받은 파일·봇이 만든 문서를 요청별로 보관하는 폴더`, { optional: true }) };
  const hint = deps.platform === 'darwin'
    ? '시스템 설정 > 개인정보 보호 및 보안 > 파일 및 폴더 → My-bot의 문서 접근 허용'
    : deps.platform === 'win32' ? '문서 폴더 존재 여부 확인 (OneDrive 사용 시 OneDrive 연결도 확인)' : '문서 폴더가 있고 쓸 수 있는지 확인';
  const state = cabinet.writable === undefined ? '아직 확인 전' : '폴더 없음 또는 쓰기 불가';
  return { item: item('cabinet', label, 'action', `${cabinet.root}\n${state}\n${hint}`, { optional: true }) };
}

async function checkAccounts(deps: SetupDeps): Promise<Checked> {
  const providers = await deps.accounts();
  const detail = providers.map(provider => `${provider.name}: ${provider.configured ? '연결됨' : '로그인 필요'}`).join(' · ');
  if (providers.some(provider => provider.configured)) return { item: item('accounts', 'Claude · Codex 로그인', 'ok', detail) };
  return { item: item('accounts', 'Claude · Codex 로그인', 'action', `${detail}\n봇을 쓰려면 둘 중 하나에 로그인`,
    { fix: { kind: 'manual', label: '로그인 화면 열기', target: 'accounts' } }) };
}

/** Checks the requested items (all by default) and the fix each one would run. */
export async function evaluateSetup(deps: SetupDeps, only?: ReadonlySet<SetupId>): Promise<Evaluated> {
  const want = (id: SetupId) => !only || only.has(id);
  const windows = deps.platform === 'win32';
  const docker = want('docker') || want('wsl') || want('images') || want('computer') ? await probeDocker(deps) : undefined;
  let wingetProbe: Promise<boolean> | undefined;
  const winget = () => wingetProbe ??= probeWinget(deps);
  const cabinet = want('cabinet') && deps.cabinet ? checkCabinet(deps, deps.cabinet()) : undefined;
  const [dockerItem, wsl, images, computer, python, hancom, office, accounts] = await Promise.all([
    want('docker') ? checkDocker(deps, docker!, winget) : undefined,
    want('wsl') && windows ? checkWsl(deps, docker!) : undefined,
    want('images') ? checkImage(deps, docker!, 'runner') : undefined,
    want('computer') ? checkImage(deps, docker!, 'computer') : undefined,
    want('python') ? checkPython(deps) : undefined,
    want('hancom') || want('hancom-security') ? checkHancom(deps) : undefined,
    want('office') ? checkOffice(deps) : undefined,
    want('accounts') ? checkAccounts(deps) : undefined,
  ]);
  const checked = [dockerItem, wsl, images, computer, python, cabinet, want('hancom') ? hancom?.hancom : undefined, want('hancom-security') ? hancom?.security : undefined, office, accounts]
    .filter((entry): entry is Checked => Boolean(entry));
  return { items: checked.map(entry => entry.item), plans: Object.fromEntries(checked.flatMap(entry => entry.plan ? [[entry.item.id, entry.plan]] : [])) };
}

export interface SetupController {
  status(fresh?: boolean): Promise<SetupStatus>;
  fix(id: SetupId, input?: FixInput): Promise<SetupJob>;
  /** "한 번에 준비": every FIX_ALL_ORDER step that is not ok and has an auto/consent fix, one job per step. */
  fixAll(): Promise<SetupRun>;
  /** The app's own run at start: AUTO_PREPARE_ORDER steps whose fix is `auto`; undefined when there is nothing to do. */
  autoPrepare(): Promise<SetupRun | undefined>;
  cancel(id: SetupId): SetupJob | undefined;
  /** Stops the current step and the run. */
  cancelRun(): SetupRun | undefined;
  pick(id: SetupId): Promise<string | undefined>;
  /** Resolves when the job of `id` (if any) has finished. */
  settled(id: SetupId): Promise<SetupJob | undefined>;
  /** Resolves when the latest run (if any) has finished. */
  runSettled(): Promise<SetupRun | undefined>;
  /** Something outside the checklist changed an item (a Claude/Codex sign-in): drop the cached check and tell clients. */
  refresh(): void;
  close(): void;
}

const STATUS_TTL_MS = 15_000;
const cloneJob = (job: SetupJob): SetupJob => ({ ...job, log: [...job.log] });
const cloneRun = (run: SetupRun): SetupRun => ({ ...run, ran: [...run.ran] });
const isProgress = (line: string) => /^[\s\-\\|/█▓▒░■□=>#.]*$|\d+(?:\.\d+)?\s*%/.test(line);
/** Steps that need a running Docker engine, so they wait for the restart an earlier install asked for. */
const ENGINE_STEPS: Partial<Record<SetupId, true>> = { docker: true, images: true, computer: true };

/** The closing message of a run that went through every step: what is still left for the user. */
function runSummary(items: readonly SetupItem[], ran: readonly SetupId[]): { message: string; needsLogin: boolean } {
  const remaining = blockingItems(items).filter(entry => entry.id !== 'accounts');
  const needsLogin = items.some(entry => entry.id === 'accounts' && entry.state !== 'ok');
  const security = items.some(entry => entry.id === 'hancom-security' && entry.state === 'action');
  const parts = [ran.length ? '준비 완료' : '자동으로 준비할 항목 없음'];
  if (remaining.length) parts.push(`남은 항목: ${remaining.map(entry => entry.label).join(', ')} → 항목별 안내 참고`);
  if (needsLogin) parts.push('Claude 또는 Codex 로그인 필요');
  if (security) parts.push('선택: 한글 보안 모듈은 한컴 라이선스상 직접 받아 [보안 모듈 등록]으로 등록');
  return { message: parts.join('\n'), needsLogin };
}

/** While the Docker engine is off it is looked at again this often, so a Docker Desktop the user starts by hand is noticed. */
const ENGINE_WATCH_MS = 15_000;

export interface EngineWatch {
  /** Docker answers again (or answered at the first check): work that waited for it is retried. */
  ready?: () => void;
  /** A docker/images/computer setup job ended 'done': mail held for a missing image can be retried without waiting for the engine to change state. */
  imagesReady?: () => void;
  intervalMs?: number;
}

/**
 * `notify`: the checklist, a job or a run changed. `runEnded`: a run reached its final state (not while it works).
 * `engine`: clients are told when the Docker engine goes on or off (not on every check), and `ready` runs when it comes up.
 */
export function createSetup(deps: SetupDeps, notify: () => void, runEnded: () => void = () => undefined, engine: EngineWatch = {}): SetupController {
  type JobEntry = { job: SetupJob; controller: AbortController; done: Promise<SetupJob> };
  const jobs = new Map<SetupId, JobEntry>();
  let run: { state: SetupRun; controller: AbortController; done: Promise<SetupRun> } | undefined;
  let cache: { at: number; value: Evaluated } | undefined;
  let pending: Promise<Evaluated> | undefined;
  let starting = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const notifySoon = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = undefined; notify(); }, 400);
    timer.unref?.();
  };
  let engineUp: boolean | undefined;
  let watchTimer: NodeJS.Timeout | undefined;
  /** Only a change of the engine's state tells clients; Docker coming up is what held work (mail, leftover containers) waits for. */
  const observeEngine = (running: boolean) => {
    if (closed || running === engineUp) return;
    const first = engineUp === undefined;
    engineUp = running;
    if (!first) notifySoon();
    if (running) engine.ready?.();
    else watchEngine();
  };
  const watchEngine = () => {
    if (watchTimer || closed) return;
    watchTimer = setTimeout(async () => {
      watchTimer = undefined;
      const { running } = await probeDocker(deps);
      if (running !== engineUp) cache = undefined;
      observeEngine(running);
      if (!running) watchEngine();
    }, engine.intervalMs ?? ENGINE_WATCH_MS);
    watchTimer.unref?.();
  };
  const evaluated = async (fresh: boolean): Promise<Evaluated> => {
    if (!fresh && cache && Date.now() - cache.at < STATUS_TTL_MS) return cache.value;
    if (pending) return pending;
    pending = evaluateSetup(deps).then(value => {
      cache = { at: Date.now(), value };
      const dockerItem = value.items.find(entry => entry.id === 'docker');
      if (dockerItem) observeEngine(dockerItem.state === 'ok');
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
  const assertIdle = () => {
    if (closed) throw new FeatureError(503, '앱 종료 중');
    if (starting || run?.state.state === 'running' || [...jobs.values()].some(entry => entry.job.state === 'running')) {
      throw new FeatureError(409, '다른 준비 작업 진행 중 · 끝난 뒤 다시 시도');
    }
  };
  const startJob = (target: SetupItem, plan: FixPlan, input: FixInput): JobEntry => {
    const controller = new AbortController();
    const job: SetupJob = { id: target.id, state: 'running', log: [], message: `${target.fix?.label ?? target.label} 진행 중…`, startedAt: new Date().toISOString() };
    const log = (raw: string) => {
      const line = raw.trim();
      if (!line || job.state !== 'running') return;
      if (isProgress(line) && job.log.length && isProgress(job.log.at(-1)!)) job.log[job.log.length - 1] = line;
      else { job.log.push(line); if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES); }
      notifySoon();
    };
    const done = (async () => {
      try {
        const message = await plan.run({ signal: controller.signal, log }, input);
        controller.signal.throwIfAborted();
        Object.assign(job, { state: 'done', message });
      } catch (error) {
        if (controller.signal.aborted) Object.assign(job, { state: 'cancelled', message: `취소됨${plan.cancelNote ?? ''}` });
        else Object.assign(job, { state: 'failed', message: error instanceof SetupFailure || error instanceof FeatureError ? error.message : `준비 작업 실패: ${(error as Error).message}` });
      } finally {
        job.finishedAt = new Date().toISOString();
        cache = undefined;
        notify();
      }
      if (job.state === 'done' && ENGINE_STEPS[target.id] && !closed) engine.imagesReady?.();
      return cloneJob(job);
    })();
    const entry = { job, controller, done };
    jobs.set(target.id, entry);
    notify();
    return entry;
  };
  const runSteps = async (state: SetupRun, signal: AbortSignal, automatic: boolean): Promise<Pick<SetupRun, 'state' | 'message' | 'needsLogin'>> => {
    const restarts: string[] = [];
    let deferred = false;
    for (const id of automatic ? AUTO_PREPARE_ORDER : FIX_ALL_ORDER) {
      // Re-check right before each step: an earlier step may have fixed this one, or it may still be blocked.
      const current = await evaluateSetup(deps, new Set([id]));
      if (signal.aborted) break;
      const target = current.items.find(entry => entry.id === id);
      const plan = current.plans[id];
      if (!target || !plan || target.state === 'ok' || !target.fix || target.fix.kind === 'manual' || target.fix.needsPath) continue;
      if (automatic && target.fix.kind !== 'auto') continue;
      // Another install that needs a restart waits for it too: Docker Desktop's installer turns the WSL features on itself
      // and fails while the WSL install still waits for a restart.
      if (restarts.length && plan.restartAfter) { deferred = true; continue; }
      if (restarts.length && ENGINE_STEPS[id]) continue;
      Object.assign(state, { current: id, message: `${target.label}: ${target.fix.label} 진행 중…` });
      state.ran.push(id);
      const entry = startJob(target, plan, {});
      const stop = () => entry.controller.abort();
      signal.addEventListener('abort', stop, { once: true });
      const job = await entry.done.finally(() => signal.removeEventListener('abort', stop));
      if (job.state === 'cancelled') return { state: 'cancelled', message: `${target.label} 단계에서 중지됨\n${job.message}` };
      if (job.state === 'failed') return { state: 'failed', message: `${target.label}: ${job.message}` };
      if (plan.restartAfter) restarts.push(target.label);
    }
    if (signal.aborted) return { state: 'cancelled', message: '한 번에 준비 중지됨' };
    if (restarts.length) return { state: 'restart', message: deferred
      ? `${restarts.join(', ')} 설치 완료\n① PC 다시 시작 ② My-bot 실행 ③ [한 번에 준비] 한 번 더 클릭\n※ 다시 시작해야 설치할 수 있는 단계가 남아 있음`
      : `${restarts.join(', ')} 설치 완료\nPC를 다시 시작(또는 로그아웃 후 다시 로그인) → My-bot 실행 시 남은 준비 자동 진행` };
    let final = await evaluateSetup(deps);
    // A step that just succeeded can read as not ok for a while (right after loading the images the engine was busy
    // and the closing check listed Docker and the images as left): re-check before reporting it as left.
    for (let attempt = 0; attempt < RECHECKS && final.items.some(entry => state.ran.includes(entry.id) && entry.state !== 'ok'); attempt++) {
      try { await deps.sleep(RECHECK_MS, signal); } catch { return { state: 'cancelled', message: '한 번에 준비 중지됨' }; }
      final = await evaluateSetup(deps);
    }
    cache = { at: Date.now(), value: final };
    return { state: 'done', ...runSummary(final.items, state.ran) };
  };
  const startRun = (automatic: boolean): SetupRun => {
    assertIdle();
    const controller = new AbortController();
    const state: SetupRun = { state: 'running', ran: [], message: automatic ? '이 컴퓨터를 자동으로 준비하는 중…' : '이 컴퓨터를 확인하는 중…', startedAt: new Date().toISOString() };
    const done = (async () => {
      let result: Pick<SetupRun, 'state' | 'message' | 'needsLogin'>;
      try { result = await runSteps(state, controller.signal, automatic); }
      catch (error) { result = { state: 'failed', message: `${automatic ? '자동 준비' : '한 번에 준비'} 실패: ${(error as Error).message}` }; }
      Object.assign(state, result, { current: undefined, finishedAt: new Date().toISOString() });
      notify();
      runEnded();
      return cloneRun(state);
    })();
    run = { state, controller, done };
    notify();
    return cloneRun(state);
  };
  return {
    async status(fresh = false) {
      const { items } = await evaluated(fresh);
      return { items, jobs: [...jobs.values()].map(entry => cloneJob(entry.job)), ...run ? { run: cloneRun(run.state) } : {}, checkedAt: new Date(cache?.at ?? Date.now()).toISOString() };
    },
    async fix(id, input = {}) {
      if (!SETUP_IDS.includes(id)) throw new FeatureError(400, '알 수 없는 준비 항목');
      assertIdle();
      starting = true;
      try {
        const current = await evaluateSetup(deps, new Set([id]));
        const target = current.items.find(entry => entry.id === id);
        const plan = current.plans[id];
        if (!target || !plan || target.fix?.kind === 'manual') throw new FeatureError(409, target?.state === 'ok' ? '이미 준비됨' : '자동 해결 불가 항목 · 화면의 안내 참고');
        plan.validate?.(input);
        if (closed) throw new FeatureError(503, '앱 종료 중');
        return cloneJob(startJob(target, plan, input).job);
      } finally { starting = false; }
    },
    async fixAll() { return startRun(false); },
    async autoPrepare() {
      const { items } = await evaluated(true);
      const pending = AUTO_PREPARE_ORDER.some(id => items.some(entry => entry.id === id && entry.state !== 'ok' && entry.fix?.kind === 'auto'));
      return pending ? startRun(true) : undefined;
    },
    cancel(id) {
      const entry = jobs.get(id);
      if (!entry || entry.job.state !== 'running') return undefined;
      entry.controller.abort();
      return cloneJob(entry.job);
    },
    cancelRun() {
      if (run?.state.state !== 'running') return undefined;
      run.controller.abort();
      return cloneRun(run.state);
    },
    async pick(id) {
      if (id !== 'hancom-security' || deps.platform !== 'win32') throw new FeatureError(409, '이 항목은 파일 선택을 지원하지 않습니다.');
      return deps.pickFile();
    },
    async settled(id) { return jobs.get(id)?.done; },
    async runSettled() { return run?.done; },
    refresh() {
      if (closed) return;
      cache = undefined;
      notifySoon();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(watchTimer);
      run?.controller.abort();
      for (const entry of jobs.values()) entry.controller.abort();
    },
  };
}

// ---- Real process plumbing ------------------------------------------------------------------------------------------

/** Windows console tools (wsl.exe, reg.exe on some locales) may answer in UTF-16LE; everything else is UTF-8. */
export function decodeOutput(bytes: Buffer): string {
  let zeros = 0;
  for (let index = 1; index < bytes.length; index += 2) if (bytes[index] === 0) zeros++;
  if (bytes.length >= 4 && zeros * 4 >= bytes.length) return bytes.toString('utf16le').replace(/^\uFEFF/, '');
  return bytes.toString('utf8');
}
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
export function cleanLine(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(ANSI, '').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 400);
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
  } else child.kill('SIGTERM');
}

const OUTPUT_CAP = 512 * 1024;
export function runProcess(command: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const { promise, resolve } = Promise.withResolvers<RunResult>();
  let child: ChildProcess;
  try { child = spawn(command, [...args], { env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
  catch (error) { return Promise.resolve({ code: null, stdout: '', stderr: (error as Error).message }); }
  const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const sizes = { stdout: 0, stderr: 0 };
  const collect = (name: 'stdout' | 'stderr') => {
    const decoder = new StringDecoder('utf8');
    let partial = '';
    const emit = (text: string) => {
      const parts = (partial + text).split(/\r\n|\r|\n/);
      partial = parts.pop() ?? '';
      for (const part of parts) { const line = cleanLine(part); if (line) options.onLine?.(line); }
    };
    child[name]!.on('data', (chunk: Buffer) => {
      streams[name].push(chunk); sizes[name] += chunk.length;
      while (sizes[name] > OUTPUT_CAP && streams[name].length > 1) sizes[name] -= streams[name].shift()!.length;
      if (options.onLine) emit(decoder.write(chunk));
    });
    return () => { if (options.onLine) { emit(decoder.end()); const line = cleanLine(partial); partial = ''; if (line) options.onLine(line); } };
  };
  const flushOut = collect('stdout');
  const flushErr = collect('stderr');
  let failed: string | undefined;
  let killed = false;
  const stop = () => { killed = true; killTree(child); };
  const timer = options.timeout ? setTimeout(stop, options.timeout) : undefined;
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  child.on('error', error => { failed = error.message; });
  child.on('close', code => {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
    flushOut(); flushErr();
    const stderr = decodeOutput(Buffer.concat(streams.stderr));
    resolve({ code: failed !== undefined || killed ? null : code, stdout: decodeOutput(Buffer.concat(streams.stdout)), stderr: failed ? `${failed}\n${stderr}` : stderr });
  });
  return promise;
}

/**
 * Starts an app the way a double-click does. On Windows Explorer launches it, so it is not a descendant of My-bot: a
 * Docker Desktop started as our child did not survive the My-bot process tree being stopped.
 */
function launchDetached(command: string): void {
  try {
    // macOS: `open -a` is the double-click; the .app is a folder and cannot be spawned itself.
    const child = process.platform === 'win32' ? spawn('explorer.exe', [command], { detached: true, stdio: 'ignore' })
      : process.platform === 'darwin' ? spawn('open', ['-a', command], { detached: true, stdio: 'ignore' })
      : spawn(command, [], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch { /* startDocker reports the engine never came up. */ }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal.aborted) { reject(signal.reason); return promise; }
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
}

/** A topmost Windows Forms file dialog (PowerShell, UTF-8 output) for the security module DLL. */
async function pickDllWindows(): Promise<string | undefined> {
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    "$dialog.Title = '한글 보안 모듈 DLL 선택'",
    "$dialog.Filter = 'DLL (*.dll)|*.dll'",
    'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $dialog.FileName }',
  ].join('\n');
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout: 15 * 60_000 });
  const file = result.code === 0 ? result.stdout.trim().split(/\r?\n/).pop()?.trim() : undefined;
  return file || undefined;
}

export interface SetupOptions {
  accounts: () => Promise<ProviderReadiness[]>;
  images: Record<ImageKind, string>;
  /** The 서류함 location and the startup write check; the app server passes it, so the checklist shows the item. */
  cabinet?: SetupDeps['cabinet'];
  /** Test seam: replaces the real platform effects. */
  deps?: Partial<SetupDeps>;
  /** Run the no-prompt steps (AUTO_PREPARE_ORDER) right away: the app server sets it, tests do not. */
  autoPrepare?: boolean;
  /** The Docker engine answers (again): the app server cleans up what could not be cleaned while it was off and retries held mail. */
  onDockerReady?: () => void;
  /** A docker/images/computer setup job finished: held mail is retried because the missing image may now exist. */
  onImagesReady?: () => void;
}

export function systemSetupDeps(options: SetupOptions): SetupDeps {
  const platform = process.platform;
  return {
    platform, env: process.env, run: runProcess, launch: launchDetached, exists: existsSync, list: dir => readdirSync(dir), remove: file => rmSync(file, { force: true }), resources: resourcePath,
    pythons: DEFAULT_PYTHONS, bundledPython: platform === 'win32' ? resourcePath('python', 'python.exe') : undefined,
    accounts: options.accounts, images: options.images, cabinet: options.cabinet, pickFile: pickDllWindows, sleep,
    ...options.deps,
  };
}

/** The JSON body of a setup request (express leaves it untyped). */
function requestBody(req: { body?: unknown }): { id: SetupId; path?: string } {
  const body: Record<string, unknown> = req.body && typeof req.body === 'object' ? { ...req.body } : {};
  const id = SETUP_IDS.find(candidate => candidate === body.id);
  if (!id) throw new FeatureError(400, '알 수 없는 준비 항목');
  if (body.path !== undefined && typeof body.path !== 'string') throw new FeatureError(400, 'path must be a string.');
  return { id, path: body.path };
}

/**
 * Feature topics: `setup` for every checklist, job and run change (several a second while a step logs), `setup-run` once
 * when a run ends, which is what the desktop app turns into a native notification.
 */
export function installSetup(context: FeatureContext, options: SetupOptions): FeatureService & Pick<SetupController, 'refresh'> {
  const deps = systemSetupDeps(options);
  pruneStaleImageArchives(deps);
  const setup = createSetup(deps, () => context.changed('setup'), () => context.changed('setup-run'), { ready: options.onDockerReady, imagesReady: options.onImagesReady });
  if (options.autoPrepare) setup.autoPrepare().catch(error => console.warn(`Automatic setup did not start: ${(error as Error).message}`));
  context.app.get('/api/setup/status', route(async (req, res) => { res.json(await setup.status(req.query.fresh === '1')); }));
  context.app.post('/api/setup/fix', route(async (req, res) => {
    const { id, path: file } = requestBody(req);
    res.status(202).json({ job: await setup.fix(id, { path: file }) });
  }));
  context.app.post('/api/setup/cancel', route(async (req, res) => {
    const job = setup.cancel(requestBody(req).id);
    if (!job) throw new FeatureError(409, '진행 중인 준비 작업이 없습니다.');
    res.json({ job });
  }));
  context.app.post('/api/setup/pick', route(async (req, res) => {
    res.json({ path: await setup.pick(requestBody(req).id) ?? null });
  }));
  context.app.post('/api/setup/fix-all', route(async (_req, res) => { res.status(202).json({ run: await setup.fixAll() }); }));
  context.app.post('/api/setup/fix-all/cancel', route(async (_req, res) => {
    const run = setup.cancelRun();
    if (!run) throw new FeatureError(409, '진행 중인 한 번에 준비가 없습니다.');
    res.json({ run });
  }));
  return { close: () => setup.close(), refresh: () => setup.refresh() };
}
