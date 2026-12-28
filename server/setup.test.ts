import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { OAuthStatus, ProviderReadiness } from '../shared/types.js';
import { blockerSummary, blockingItems, environmentBlocker, loginNotification, setupNotification, setupStage, type SetupId, type SetupItem, type SetupRun, type SetupStatus } from '../shared/setup.js';
import type { FeatureContext } from './feature-context.js';
import {
  createSetup, decodeOutput, imageArchiveName, imageSource, ENGINE_MODULES, HANCOM_DEVELOPER_URL, HWP_MODULES_KEY, IMAGE_VERSION, IMAGE_VERSION_FORMAT, installSetup, parseRegValues, pickSecurityModule, probeImage,
  runProcess, SECURITY_MODULE_NAME, WINGET_DOCKER_ARGS, type RunOptions, type RunResult, type SetupDeps,
} from './setup.js';
import { dockerHealth, imageProblem } from './runtime.js';

type Handler = (args: readonly string[], options?: RunOptions) => RunResult | Promise<RunResult>;
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const fail = (code: number | null = 1, stderr = ''): RunResult => ({ code, stdout: '', stderr });
const WIN_APP = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
const WIN_DOCKER_BIN = 'C:\\Program Files\\Docker\\Docker\\resources\\bin';
const signedIn = (configured: boolean): ProviderReadiness[] => [
  { id: 'claude', name: 'Claude Agent', configured, auth: configured ? 'oauth' : 'missing', detail: '' },
  { id: 'codex', name: 'Codex', configured: false, auth: 'missing', detail: '' },
];

/** Python fake: `pythons` maps interpreter → modules it lacks (undefined: cannot run). */
function python(missing: Record<string, string[] | undefined>, exe = (name: string) => `/abs/${name}`): Record<string, Handler> {
  return Object.fromEntries(Object.entries(missing).map(([name, lacks]) => [name, (args: readonly string[]) => {
    if (args.includes('pip')) return ok('Successfully installed');
    if (!lacks) return fail(null);
    const modules = args.slice(args.indexOf('-c') + 2);
    return ok(`noise\n${JSON.stringify({ exe: exe(name), version: '3.12.7', missing: modules.filter(module => lacks.includes(module)) })}`);
  }]));
}

const RUNNER_ARCHIVE = `/res/images/${imageArchiveName('runner')}`, COMPUTER_ARCHIVE = `/res/images/${imageArchiveName('computer')}`;

function fake(platform: NodeJS.Platform, handlers: Record<string, Handler>, extra: Partial<SetupDeps> & { files?: string[] } = {}) {
  const calls: { command: string; args: string[] }[] = [];
  const launched: string[] = [];
  const removed: string[] = [];
  const files = new Set(extra.files ?? []);
  const deps: SetupDeps = {
    platform,
    env: { PATH: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
    run: async (command, args, options) => {
      calls.push({ command, args: [...args] });
      const handler = handlers[command];
      return handler ? handler(args, options) : fail(null, 'ENOENT');
    },
    launch: command => { launched.push(command); },
    exists: file => files.has(file),
    list: dir => [...files].filter(file => file.startsWith(`${dir}/`) && !file.slice(dir.length + 1).includes('/')).map(file => file.slice(dir.length + 1)),
    remove: file => { removed.push(file); files.delete(file); },
    resources: (...parts) => ['/res', ...parts].join('/'),
    pythons: ['python'],
    accounts: async () => signedIn(true),
    images: { runner: 'agent-desk-runner:local', computer: 'agent-desk-computer:local' },
    pickFile: async () => undefined,
    sleep: async () => undefined,
    ...extra,
  };
  const notified: number[] = [];
  const ended: number[] = [];
  const setup = createSetup(deps, () => { notified.push(Date.now()); }, () => { ended.push(Date.now()); });
  const of = (command: string) => calls.filter(call => call.command === command).map(call => call.args);
  return { deps, setup, calls, of, launched, removed, files, notified, ended };
}

const byId = (items: SetupItem[], id: SetupId) => {
  const found = items.find(entry => entry.id === id);
  assert.ok(found, `item ${id}`);
  return found;
};
const dockerRunning: Handler = args => args[0] === 'version' ? ok('27.3.1\n') : args[0] === 'image' ? ok(`${IMAGE_VERSION[args[2]!.includes('computer') ? 'computer' : 'runner']}\n`) : fail();
const allPython = python({ python: [] });

test('fresh Windows PC: Docker/WSL missing with consent installs, bundled Python ok, optional Hancom/Office', async () => {
  const { setup } = fake('win32', {
    winget: () => ok('v1.9'),
    wsl: () => fail(1, 'Windows Subsystem for Linux is not installed.'),
    reg: () => fail(),
    ...python({ 'C:\\My-bot\\resources\\python\\python.exe': [] }, name => name),
  }, { pythons: ['C:\\My-bot\\resources\\python\\python.exe', 'python'], bundledPython: 'C:\\My-bot\\resources\\python\\python.exe', accounts: async () => signedIn(false), });
  const { items } = await setup.status(true);
  assert.deepEqual(items.map(entry => [entry.id, entry.state]), [
    ['docker', 'missing'], ['wsl', 'missing'], ['images', 'missing'], ['computer', 'missing'], ['python', 'ok'],
    ['hancom', 'missing'], ['office', 'missing'], ['accounts', 'action'],
  ]);
  assert.deepEqual(byId(items, 'docker').fix, { kind: 'consent', label: 'Docker Desktop 설치 (winget)' });
  assert.equal(byId(items, 'wsl').fix?.kind, 'consent');
  assert.equal(byId(items, 'images').fix, undefined, 'images wait for Docker');
  assert.equal(byId(items, 'computer').optional, true);
  assert.deepEqual(byId(items, 'accounts').fix, { kind: 'manual', label: '로그인 화면 열기', target: 'accounts' });
  assert.deepEqual(blockingItems(items).map(entry => entry.id), ['docker', 'wsl', 'images', 'accounts'], 'the computer image never blocks');
});

test('Windows without winget falls back to the official Docker download guide', async () => {
  const { setup } = fake('win32', { wsl: () => fail(), reg: () => fail(), ...allPython });
  const docker = byId((await setup.status(true)).items, 'docker');
  assert.equal(docker.fix?.kind, 'manual');
  assert.match(docker.fix?.url ?? '', /^https:\/\/docs\.docker\.com\//);
});

test('winget missing from PATH is found in the App Installer alias folder', async () => {
  const apps = 'C:\\Users\\kim\\AppData\\Local\\Microsoft\\WindowsApps';
  const env = { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\kim\\AppData\\Local' };
  const { setup } = fake('win32', { winget: () => env.PATH.includes(apps) ? ok('v1.29') : fail(null, 'ENOENT'), wsl: () => fail(), reg: () => fail(), ...allPython },
    { env, files: [`${apps}\\winget.exe`], });
  const { items } = await setup.status(true);
  assert.deepEqual(byId(items, 'docker').fix, { kind: 'consent', label: 'Docker Desktop 설치 (winget)' });
});

test('Docker Desktop install runs the exact winget command and accepts reboot-required as installed', async () => {
  const { setup, of } = fake('win32', { winget: args => args[0] === '--version' ? ok('v1.9') : { code: 0x8A150109, stdout: '', stderr: '' }, wsl: () => fail(), reg: () => fail(), ...allPython });
  const started = await setup.fix('docker');
  assert.equal(started.state, 'running');
  const job = await setup.settled('docker');
  assert.equal(job?.state, 'done');
  assert.match(job?.message ?? '', /다시 시작/);
  assert.deepEqual(of('winget').at(-1), [...WINGET_DOCKER_ARGS]);
  assert.deepEqual(WINGET_DOCKER_ARGS, ['install', '-e', '--id', 'Docker.DockerDesktop', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements']);
});

test('a failed winget install reports the code; a cancelled one notes the installer may continue', async () => {
  const failing = fake('win32', { winget: args => args[0] === '--version' ? ok() : fail(0x8A150011), wsl: () => fail(), reg: () => fail(), ...allPython });
  await failing.setup.fix('docker');
  const failed = await failing.setup.settled('docker');
  assert.equal(failed?.state, 'failed');
  assert.match(failed?.message ?? '', /0x8A150011/);

  const hanging = fake('win32', {
    winget: (args, options) => {
      if (args[0] === '--version') return ok();
      const { promise, resolve } = Promise.withResolvers<RunResult>();
      options?.signal?.addEventListener('abort', () => resolve(fail(null)));
      return promise;
    },
    wsl: () => fail(), reg: () => fail(), ...allPython,
  });
  await hanging.setup.fix('docker');
  await assert.rejects(hanging.setup.fix('docker'), /진행 중/);
  assert.equal(hanging.setup.cancel('docker')?.id, 'docker');
  const cancelled = await hanging.setup.settled('docker');
  assert.equal(cancelled?.state, 'cancelled');
  assert.match(cancelled?.message ?? '', /설치 프로그램/);
});

test('installed but stopped Docker Desktop starts on click and waits for the engine', async () => {
  let polls = 0;
  const { setup, launched } = fake('win32', {
    docker: args => args[0] === 'version' ? (polls++ >= 2 ? ok('27.0') : fail(1)) : fail(),
    wsl: args => ok(args[0] === '--version' ? 'WSL version: 2.3.26.0\n' : 'Default Version: 2'),
    reg: () => fail(), ...allPython,
  }, { files: [WIN_APP] });
  const { items } = await setup.status(true);
  assert.deepEqual(byId(items, 'docker').fix, { kind: 'auto', label: 'Docker Desktop 시작' });
  assert.equal(byId(items, 'wsl').state, 'ok');
  await setup.fix('docker');
  const job = await setup.settled('docker');
  assert.equal(job?.state, 'done');
  assert.deepEqual(launched, [WIN_APP]);
});

test('Docker start can be cancelled while waiting for the engine', async () => {
  const { setup } = fake('win32', { docker: () => fail(1), wsl: () => ok(), reg: () => fail(), ...allPython }, {
    files: [WIN_APP],
    sleep: (_ms, signal) => {
      const { promise, reject } = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => reject(signal.reason));
      return promise;
    },
  });
  await setup.fix('docker');
  setup.cancel('docker');
  assert.equal((await setup.settled('docker'))?.state, 'cancelled');
});

test('Docker installed after start-up is found through Docker Desktop\'s own CLI folder', async () => {
  let pathSeen = '';
  const { setup, deps } = fake('win32', { docker: (args) => { pathSeen = deps.env.PATH ?? ''; return dockerRunning(args); }, reg: () => fail(), ...allPython }, { files: [`${WIN_DOCKER_BIN}\\docker.exe`] });
  // The first docker call fails to start: no docker on PATH yet.
  let first = true;
  const run = deps.run;
  deps.run = async (command, args, options) => command === 'docker' && first ? (first = false, fail(null)) : run(command, args, options);
  const { items } = await setup.status(true);
  assert.equal(byId(items, 'docker').state, 'ok');
  assert.ok(pathSeen.startsWith(`${WIN_DOCKER_BIN};`));
});

test('outdated WSL offers wsl --update; missing WSL offers wsl --install --no-distribution', async () => {
  const outdated = fake('win32', { docker: () => fail(1), wsl: args => args[0] === '--status' ? ok('Default Version: 2') : fail(-1), reg: () => fail(), ...allPython }, { files: [WIN_APP] });
  assert.equal(byId((await outdated.setup.status(true)).items, 'wsl').fix?.label, 'WSL 업데이트');
  await outdated.setup.fix('wsl');
  await outdated.setup.settled('wsl');
  assert.deepEqual(outdated.of('wsl').at(-1), ['--update']);

  const missing = fake('win32', { docker: () => fail(1), wsl: args => args[0] === '--status' ? fail(1) : ok(), reg: () => fail(), ...allPython }, { files: [WIN_APP] });
  await missing.setup.fix('wsl');
  const job = await missing.setup.settled('wsl');
  assert.deepEqual(missing.of('wsl').at(-1), ['--install', '--no-distribution']);
  assert.match(job?.message ?? '', /다시 시작/);
});

function dockerWithImages(...initial: string[]): Handler {
  const images = new Set(initial);
  return args => {
    if (args[0] === 'version') return ok('27.0');
    if (args[0] === 'image') return images.has(args[2]) ? dockerRunning(args) : fail();
    if (args[0] === 'load') images.add(args[2] === RUNNER_ARCHIVE ? 'agent-desk-runner:local' : 'agent-desk-computer:local');
    if (args[0] === 'build') images.add(args[args.indexOf('-t') + 1]);
    if (args[0] === 'tag' && images.has(args[1])) images.add(args[2]);
    return ok();
  };
}

test('a broken archive offers a consent-based rebuild without reinstalling', async () => {
  const docker = dockerWithImages();
  const { setup, of } = fake('win32', {
    docker: args => args[0] === 'load' ? fail(1, 'archive/tar: invalid tar header') : docker(args),
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE, '/res/docker-contexts/runner/Dockerfile'] });
  await setup.fix('images');
  assert.match((await setup.settled('images'))!.message, /이미지 만들기/);
  assert.equal(byId((await setup.status(true)).items, 'images').fix?.kind, 'consent');
  assert.ok(!of('docker').some(args => args[0] === 'build'));
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'done');
  assert.equal(byId((await setup.status(true)).items, 'images').state, 'ok');
});

test('Docker exit zero alone does not prove a missing runner is ready', async () => {
  const { setup } = fake('win32', { docker: args => args[0] === 'image' ? fail() : ok('27.0'), ...allPython }, { files: [RUNNER_ARCHIVE] });
  await setup.fix('images');
  const result = await setup.settled('images');
  assert.equal(result?.state, 'failed');
  assert.match(result!.message, /찾지 못했습니다/);
  assert.equal(byId((await setup.status(true)).items, 'images').fix?.kind, 'auto');
});

test('runner build errors give specific advice without echoing private Docker logs', async () => {
  for (const [reason, hint] of [['no space left on device', '저장 공간'], ['x509: certificate signed by unknown authority', '인증서'], ['429 Too Many Requests', '다운로드 한도'], ['no such host', '인터넷 연결'], ['no matching manifest for windows/amd64', 'Linux 컨테이너']] as const) {
    const { setup } = fake('win32', {
      docker: args => args[0] === 'version' ? ok('27.0') : fail(1, `private-url ${reason}`), ...allPython,
    }, { files: ['/res/docker-contexts/runner/Dockerfile'] });
    await setup.fix('images');
    const job = await setup.settled('images');
    assert.equal(job?.state, 'failed');
    assert.ok(job!.message.includes(hint));
    assert.doesNotMatch(job!.message, /private-url/);
  }
});

test('bot images load bundled archives first, then build from bundled contexts', async () => {
  const { setup, of } = fake('win32', {
    docker: dockerWithImages(),
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE, '/res/docker-contexts/computer/Dockerfile'] });
  const { items } = await setup.status(true);
  assert.equal(byId(items, 'images').state, 'missing');
  assert.deepEqual(byId(items, 'images').fix, { kind: 'auto', label: '이미지 불러오기' });
  assert.equal(byId(items, 'computer').state, 'missing');
  assert.deepEqual(byId(items, 'computer').fix, { kind: 'consent', label: '이미지 만들기' });
  assert.match(byId(items, 'computer').detail, /두레이 메일/);
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'done');
  await setup.fix('computer');
  assert.equal((await setup.settled('computer'))?.state, 'done');
  assert.deepEqual(of('docker').filter(args => args[0] === 'load' || args[0] === 'build'), [
    ['load', '-i', RUNNER_ARCHIVE],
    ['build', '-t', 'agent-desk-computer:local', '/res/docker-contexts/computer'],
  ]);
});

test('image builds pass AGENT_DESK_APT_MIRROR as a build arg; loads ignore it', async () => {
  const env = { PATH: 'C:\\Windows', AGENT_DESK_APT_MIRROR: ' ftp.kr.debian.org ' };
  const { setup, of } = fake('win32', {
    docker: dockerWithImages(),
    reg: () => fail(), ...allPython,
  }, { env, files: [RUNNER_ARCHIVE, '/res/docker-contexts/computer/Dockerfile'] });
  await setup.fix('images');
  await setup.settled('images');
  await setup.fix('computer');
  await setup.settled('computer');
  assert.deepEqual(of('docker').filter(args => args[0] === 'load' || args[0] === 'build'), [
    ['load', '-i', RUNNER_ARCHIVE],
    ['build', '--build-arg', 'AGENT_DESK_APT_MIRROR=ftp.kr.debian.org', '-t', 'agent-desk-computer:local', '/res/docker-contexts/computer'],
  ]);

  const dev = fake('darwin', { docker: dockerWithImages('agent-desk-runner:local'), ...allPython },
    { env, files: ['/res/computer/Dockerfile', '/res/package.json'] });
  await dev.setup.fix('computer');
  assert.equal((await dev.setup.settled('computer'))?.state, 'done');
  assert.deepEqual(dev.of('docker').find(args => args[0] === 'build'), ['build', '--build-arg', 'AGENT_DESK_APT_MIRROR=ftp.kr.debian.org', '-t', 'agent-desk-computer:local', '-f', '/res/computer/Dockerfile', '/res']);
});

test('a loaded archive is retagged when the image name is overridden', async () => {
  const { setup, of } = fake('win32', {
    docker: dockerWithImages('agent-desk-computer:local'),
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE], images: { runner: 'my/runner:1', computer: 'agent-desk-computer:local' } });
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'done');
  assert.deepEqual(of('docker').find(args => args[0] === 'tag'), ['tag', 'agent-desk-runner:local', 'my/runner:1']);
});

test('IMAGE_VERSION equals the my-bot.image-version LABEL of both Dockerfiles', () => {
  for (const kind of ['runner', 'computer'] as const) {
    const dockerfile = readFileSync(new URL(`../${kind}/Dockerfile`, import.meta.url), 'utf8');
    assert.equal(/^LABEL my-bot\.image-version="([^"]*)"$/m.exec(dockerfile)?.[1], IMAGE_VERSION[kind], kind);
  }
});

test('an image without the current version label is outdated: rebuilt through the same fix, a current one is ok', async () => {
  const versions: Record<string, string | undefined> = { 'agent-desk-runner:local': '', 'agent-desk-computer:local': IMAGE_VERSION.computer };
  const loaded: string[] = [];
  const { setup, of } = fake('win32', {
    docker: args => {
      if (args[0] === 'version') return ok('27.0');
      if (args[0] === 'image') return versions[args[2]] === undefined ? fail() : ok(`${versions[args[2]]}\n`);
      if (args[0] === 'load') { loaded.push(args[2]); versions['agent-desk-runner:local'] = IMAGE_VERSION.runner; return ok(); }
      return fail();
    },
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE] });
  const outdated = byId((await setup.status(true)).items, 'images');
  assert.equal(outdated.state, 'missing');
  assert.match(outdated.detail, /봇 실행 이미지가 이 버전의 My-bot과 맞지 않음\n다시 만들어야 봇 실행 가능/);
  assert.doesNotMatch(outdated.detail, /컴퓨터 사용/);
  assert.deepEqual(outdated.fix, { kind: 'auto', label: '이미지 불러오기' });
  assert.equal(outdated.optional, undefined, 'the runner image blocks bots');
  assert.ok(of('docker').filter(args => args[0] === 'image').every(args => args.at(-1) === IMAGE_VERSION_FORMAT));
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'done');
  assert.deepEqual(loaded, [RUNNER_ARCHIVE], 'only the outdated image is replaced');
  assert.equal(byId((await setup.status(true)).items, 'images').state, 'ok');

  versions['agent-desk-computer:local'] = '1';
  const { items } = await setup.status(true);
  assert.equal(byId(items, 'images').state, 'ok');
  const computer = byId(items, 'computer');
  assert.equal(computer.state, 'action', 'only the computer image is outdated');
  assert.equal(computer.optional, true);
  assert.equal(computer.fix?.kind, 'manual', 'no bundled source for it here');
});

test('a bundled archive of another image version (carried over by a Windows update) is never loaded: the build context is used', async () => {
  const { deps } = fake('win32', {}, { files: [
    '/res/images/agent-desk-runner.tar.gz', `/res/images/${imageArchiveName('runner', String(Number(IMAGE_VERSION.runner) - 1))}`,
    '/res/docker-contexts/runner/Dockerfile',
  ] });
  assert.deepEqual(imageSource(deps, 'runner'), { kind: 'build', args: ['build', '-t', 'agent-desk-runner:local', '/res/docker-contexts/runner'] });
  assert.equal(imageSource(deps, 'computer'), undefined, 'nothing of this version for it');
  const current = fake('win32', {}, { files: [RUNNER_ARCHIVE, '/res/docker-contexts/runner/Dockerfile'] });
  assert.deepEqual(imageSource(current.deps, 'runner'), { kind: 'load', archive: RUNNER_ARCHIVE });
});

test('the package names each image archive by its Dockerfile LABEL version, the name the app looks for', () => {
  const script = readFileSync(new URL('../desktop/package.mjs', import.meta.url), 'utf8');
  assert.match(script, /`\$\{tag\.split\(':'\)\[0\]\}-v\$\{version\}\.tar\.gz`/);
  assert.equal(imageArchiveName('runner'), `agent-desk-runner-v${IMAGE_VERSION.runner}.tar.gz`);
});

test('an outdated image is not loaded again once its bundled archive proved old, and building stays a click', async () => {
  const { setup, of } = fake('win32', {
    docker: args => args[0] === 'version' ? ok('27.0') : args[0] === 'image' ? ok('1\n') : ok(), // the archive restores the old image
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE, COMPUTER_ARCHIVE] });
  assert.equal(byId((await setup.status(true)).items, 'images').fix?.kind, 'auto');
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'failed');
  const images = byId((await setup.status(true)).items, 'images');
  assert.deepEqual(images.fix, { kind: 'manual', label: '앱 다시 설치' });
  assert.match(images.detail, /최신 My-bot 다시 설치 필요/);
  assert.equal(of('docker').filter(args => args[0] === 'load').length, 1);

  const builds = fake('win32', {
    docker: args => args[0] === 'version' ? ok('27.0') : args[0] === 'image' ? ok('') : ok(),
    reg: () => fail(), ...allPython,
  }, { files: ['/res/docker-contexts/runner/Dockerfile', '/res/docker-contexts/computer/Dockerfile'] });
  assert.deepEqual(byId((await builds.setup.status(true)).items, 'images').fix, { kind: 'consent', label: '이미지 만들기' });
  assert.equal(await builds.setup.autoPrepare(), undefined);
  assert.ok(!builds.of('docker').some(args => args[0] === 'build'));
});

test('the version label is checked on an overridden image name too', async () => {
  const labels: Record<string, string> = { 'my/runner:1': '1', 'agent-desk-computer:local': IMAGE_VERSION.computer };
  const { setup } = fake('win32', {
    docker: args => args[0] === 'version' ? ok('27.0') : args[0] === 'image' ? ok(labels[args[2]]) : ok(),
    reg: () => fail(), ...allPython,
  }, { files: [RUNNER_ARCHIVE], images: { runner: 'my/runner:1', computer: 'agent-desk-computer:local' } });
  const images = byId((await setup.status(true)).items, 'images');
  assert.equal(images.state, 'missing');
  assert.match(images.detail, /봇 실행 이미지가 이 버전의 My-bot과 맞지 않음/);
  labels['my/runner:1'] = IMAGE_VERSION.runner;
  assert.equal(byId((await setup.status(true)).items, 'images').state, 'ok');
});

test('health: imageReady is false for an outdated or unlabeled runner image, true for the current one', async () => {
  const health = (version: string | undefined) => dockerHealth(async args => {
    if (args[0] === 'version') return '27.0';
    if (version === undefined) throw new Error('No such image');
    assert.deepEqual(args.slice(-2), ['--format', IMAGE_VERSION_FORMAT]);
    return `${version}\n`;
  });
  assert.deepEqual(await health(IMAGE_VERSION.runner), { available: true, imageReady: true, detail: 'Docker 실행 환경 준비됨' });
  for (const old of ['', '1']) {
    const outdated = await health(old);
    assert.equal(outdated.available, true);
    assert.equal(outdated.imageReady, false);
    assert.match(outdated.detail, /맞지 않습니다.*설정 → 시스템 → 시스템 상태/);
  }
  assert.match((await health(undefined)).detail, /이미지가 없습니다/);
});

test('the engine probe is `docker version`, never `docker info` (it runs every CLI plugin: 7–12 s on Windows)', async () => {
  const engine = ['version', '--format', '{{.Server.Version}}'];
  const { setup, of } = fake('win32', { docker: dockerRunning, reg: () => fail(), ...allPython });
  assert.equal(byId((await setup.status(true)).items, 'docker').state, 'ok');
  assert.deepEqual(of('docker')[0], engine);

  const asked: string[][] = [];
  const unreachable = await dockerHealth(async args => { asked.push([...args]); throw new Error('engine unreachable'); });
  assert.equal(unreachable.available, false);
  assert.deepEqual(asked.at(-1), engine);
});

test('macOS development: repository Dockerfiles, Docker download page, Windows-only items not listed', async () => {
  const dev = fake('darwin', { docker: dockerWithImages('agent-desk-runner:local'), ...allPython },
    { files: ['/res/computer/Dockerfile', '/res/package.json'] });
  const { items } = await dev.setup.status(true);
  assert.deepEqual(items.map(entry => entry.id), ['docker', 'images', 'computer', 'python', 'accounts']);
  assert.equal(byId(items, 'images').state, 'ok');
  assert.equal(byId(items, 'computer').state, 'missing', 'only the computer image is missing');
  await dev.setup.fix('computer');
  assert.equal((await dev.setup.settled('computer'))?.state, 'done');
  assert.deepEqual(dev.of('docker').find(args => args[0] === 'build'), ['build', '-t', 'agent-desk-computer:local', '-f', '/res/computer/Dockerfile', '/res']);

  const bare = fake('darwin', { ...allPython });
  const docker = byId((await bare.setup.status(true)).items, 'docker');
  assert.equal(docker.state, 'missing');
  assert.equal(docker.fix?.kind, 'manual');
  assert.equal(docker.fix?.url, 'https://www.docker.com/products/docker-desktop/');
  await assert.rejects(bare.setup.fix('docker'), /안내/);

  let running = false;
  const stopped = fake('darwin', { docker: args => running ? dockerRunning(args) : fail(1), ...allPython }, { files: ['/Applications/Docker.app'], launch: command => { stopped.launched.push(command); running = true; } });
  const item = byId((await stopped.setup.status(true)).items, 'docker');
  assert.equal(item.state, 'action');
  assert.deepEqual(item.fix, { kind: 'auto', label: 'Docker Desktop 시작' }, 'macOS starts the installed app the same way');
  await stopped.setup.fix('docker');
  assert.equal((await stopped.setup.settled('docker'))?.state, 'done');
  assert.deepEqual(stopped.launched, ['/Applications/Docker.app']);
});

test('images without any bundled source ask to reinstall instead of offering a fix', async () => {
  const { setup } = fake('win32', { docker: args => args[0] === 'version' ? ok('27.0') : fail(), reg: () => fail(), ...allPython });
  const images = byId((await setup.status(true)).items, 'images');
  assert.equal(images.fix?.kind, 'manual');
  await assert.rejects(setup.fix('images'), (error: Error & { status?: number }) => error.status === 409);
});

test('Python: the interpreter with python-hwpx is chosen and its missing packages install with pip --user', async () => {
  const { setup, of } = fake('darwin', { docker: dockerRunning, ...python({ a: ['hwpx', 'lxml'], b: ['pypdfium2', 'PIL'], c: [] }), '/abs/b': () => ok() }, { pythons: ['missing', 'a', 'b', 'c'] });
  const item = byId((await setup.status(true)).items, 'python');
  assert.equal(item.state, 'action');
  assert.match(item.detail, /pypdfium2, pillow/);
  assert.match(item.detail, /AGPL/);
  assert.deepEqual(item.fix, { kind: 'auto', label: '패키지 설치 (pip)' });
  await setup.fix('python');
  assert.equal((await setup.settled('python'))?.state, 'done');
  assert.deepEqual(of('/abs/b'), [['-m', 'pip', 'install', '--user', 'pypdfium2', 'pillow']], 'pip runs the chosen sys.executable');
  assert.equal(of('c').length, 0, 'probing stops at the first interpreter with python-hwpx');
});

test('Python pip fix runs the resolved executable and probes every engine module (comtypes on Windows only)', async () => {
  const handlers = python({ py: ['openpyxl', 'comtypes'] }, () => 'C:\\Python312\\python.exe');
  handlers['C:\\Python312\\python.exe'] = args => args.includes('pip') ? ok() : fail();
  const { setup, of } = fake('win32', { ...handlers, reg: () => fail() }, { pythons: ['py'] });
  const item = byId((await setup.status(true)).items, 'python');
  assert.match(item.detail, /openpyxl, comtypes/);
  const probe = of('py')[0];
  assert.deepEqual(probe.slice(0, 2), ['-3', '-c']);
  assert.deepEqual(probe.slice(3), ENGINE_MODULES.map(entry => entry.module));
  await setup.fix('python');
  await setup.settled('python');
  assert.deepEqual(of('C:\\Python312\\python.exe').at(-1), ['-m', 'pip', 'install', '--user', 'openpyxl', 'comtypes']);

  const mac = fake('darwin', { ...python({ python: [] }) });
  await mac.setup.status(true);
  assert.ok(!mac.of('python')[0].includes('comtypes'));
});

test('Python pip failures explain PEP 668; a broken bundled Python asks to reinstall; no Python links python.org', async () => {
  const handlers = python({ python: ['lxml'] });
  handlers['/abs/python'] = () => ({ code: 1, stdout: '', stderr: 'error: externally-managed-environment' });
  const managed = fake('darwin', handlers);
  await managed.setup.fix('python');
  const job = await managed.setup.settled('python');
  assert.equal(job?.state, 'failed');
  assert.match(job?.message ?? '', /시스템이 관리해 pip 설치가 막혀 있음/);

  const bundled = fake('win32', { reg: () => fail(), ...python({ 'C:\\app\\python\\python.exe': ['pptx'] }, name => name) }, { pythons: ['C:\\app\\python\\python.exe'], bundledPython: 'C:\\APP\\python\\python.exe' });
  const item = byId((await bundled.setup.status(true)).items, 'python');
  assert.equal(item.fix?.kind, 'manual');
  await assert.rejects(bundled.setup.fix('python'), /안내/);

  const none = fake('darwin', {});
  const missing = byId((await none.setup.status(true)).items, 'python');
  assert.equal(missing.state, 'missing');
  assert.equal(missing.fix?.url, 'https://www.python.org/downloads/');
});

const HWP_REG = (modules: string): Handler => args => {
  if (args[1] === 'HKCR\\HWPFrame.HwpObject\\CLSID') return args[2] === '/reg:32' ? ok('(Default) REG_SZ {x}') : fail();
  if (args[1] === 'HKCR\\PowerPoint.Application\\CLSID') return ok();
  if (args[1] === HWP_MODULES_KEY) return modules ? ok(`\r\n${HWP_MODULES_KEY}\r\n${modules}\r\n`) : fail();
  if (args[0] === 'add') return ok('The operation completed successfully.');
  return fail();
};

test('Hancom: 32-bit registration counts; a registered security module whose DLL exists is ok', async () => {
  const { setup } = fake('win32', { docker: dockerRunning, ...allPython, reg: HWP_REG(`    ${SECURITY_MODULE_NAME}    REG_SZ    %USERPROFILE%\\HwpAutomation\\FilePathCheckerModuleExample.dll`) },
    { files: ['C:\\Users\\kim\\HwpAutomation\\FilePathCheckerModuleExample.dll'], env: { USERPROFILE: 'C:\\Users\\kim', PATH: '' } });
  const { items } = await setup.status(true);
  assert.equal(byId(items, 'hancom').state, 'ok');
  assert.equal(byId(items, 'hancom-security').state, 'ok');
  const office = byId(items, 'office');
  assert.equal(office.state, 'missing');
  assert.match(office.detail, /^Excel/);
  assert.equal(office.optional, true);
  assert.equal(office.fix, undefined, 'Office is check-only');
  assert.deepEqual(blockingItems(items), []);
});

test('Hancom security module: guided registration of the DLL the user picked, HKCU only', async () => {
  const dll = 'C:\\Users\\kim\\Documents\\HwpAutomation\\FilePathCheckerModuleExample.dll';
  const { setup, of } = fake('win32', { docker: dockerRunning, ...allPython, reg: HWP_REG(`    ${SECURITY_MODULE_NAME}    REG_SZ    C:\\gone\\x.dll`) },
    { files: [dll], pickFile: async () => dll });
  const item = byId((await setup.status(true)).items, 'hancom-security');
  assert.equal(item.state, 'action');
  assert.deepEqual(item.fix, { kind: 'consent', label: '보안 모듈 등록', url: HANCOM_DEVELOPER_URL, needsPath: true });
  assert.equal(await setup.pick('hancom-security'), dll);
  await assert.rejects(setup.fix('hancom-security'), (error: Error & { status?: number }) => error.status === 400);
  await assert.rejects(setup.fix('hancom-security', { path: 'C:\\nope.dll' }), /파일 없음/);
  await assert.rejects(setup.fix('hancom-security', { path: 'relative\\x.dll' }), /전체 경로/);
  await assert.rejects(setup.fix('hancom-security', { path: `${dll}" /f` }), /전체 경로/);
  await setup.fix('hancom-security', { path: dll });
  assert.equal((await setup.settled('hancom-security'))?.state, 'done');
  assert.deepEqual(of('reg').at(-1), ['add', 'HKCU\\Software\\HNC\\HwpAutomation\\Modules', '/v', SECURITY_MODULE_NAME, '/t', 'REG_SZ', '/d', dll, '/f']);
});

test('file picking is Windows-only and only for the security module', async () => {
  const mac = fake('darwin', allPython);
  await assert.rejects(mac.setup.pick('hancom-security'), /지원하지 않습니다/);
  const win = fake('win32', allPython);
  await assert.rejects(win.setup.pick('docker'), /지원하지 않습니다/);
});

test('status is cached briefly, refreshed on request and after a job; notifications fire for job changes', async () => {
  const { setup, of, notified } = fake('darwin', { docker: dockerRunning, ...python({ python: ['lxml'] }), '/abs/python': () => ok() });
  await setup.status();
  await setup.status();
  assert.equal(of('docker').filter(args => args[0] === 'version').length, 1);
  await setup.status(true);
  assert.equal(of('docker').filter(args => args[0] === 'version').length, 2);
  await setup.fix('python');
  await setup.settled('python');
  assert.ok(notified.length >= 2, 'start and finish notify');
  const status = await setup.status();
  assert.equal(of('docker').filter(args => args[0] === 'version').length, 3, 'the python fix re-checks only its own item; the finished job invalidates the cache');
  assert.equal(status.jobs[0]?.state, 'done');
});

test('job logs keep the last lines and collapse progress bars', async () => {
  const handlers = python({ python: ['lxml'] });
  handlers['/abs/python'] = (_args, options) => {
    for (const line of ['Collecting lxml', '  10%', '  55%', '  100%', 'Installed']) options?.onLine?.(line);
    for (let index = 0; index < 250; index++) options?.onLine?.(`line ${index}`);
    return ok();
  };
  const { setup } = fake('darwin', handlers);
  await setup.fix('python');
  const job = await setup.settled('python');
  assert.equal(job?.log.length, 200);
  assert.equal(job?.log.at(-1), 'line 249');

  const short = python({ python: ['lxml'] });
  short['/abs/python'] = (_args, options) => { for (const line of ['Collecting lxml', '  10%', '  55%', '  100%', 'Installed']) options?.onLine?.(line); return ok(); };
  const second = fake('darwin', short);
  await second.setup.fix('python');
  assert.deepEqual((await second.setup.settled('python'))?.log.slice(1), ['Collecting lxml', '100%', 'Installed']);
});

test('parsers: reg values, UTF-16 console output, security module preference', () => {
  assert.deepEqual(parseRegValues('\r\nHKEY_CURRENT_USER\\Software\\HNC\\HwpAutomation\\Modules\r\n    My Module    REG_EXPAND_SZ    %APPDATA%\\a b.dll\r\n    Empty    REG_SZ\r\n    Num    REG_DWORD    0x1\r\n'), [
    { name: 'My Module', type: 'REG_EXPAND_SZ', data: '%APPDATA%\\a b.dll' },
    { name: 'Empty', type: 'REG_SZ', data: '' },
  ]);
  assert.equal(decodeOutput(Buffer.from('\uFEFFWSL 버전: 2.3', 'utf16le')), 'WSL 버전: 2.3');
  assert.equal(decodeOutput(Buffer.from('Docker 27', 'utf8')), 'Docker 27');
  assert.equal(pickSecurityModule(['Other', 'FilePathCheckerModule', SECURITY_MODULE_NAME]), SECURITY_MODULE_NAME);
  assert.equal(pickSecurityModule(['MyFilePathChecker']), 'MyFilePathChecker');
  assert.equal(pickSecurityModule(['Other']), undefined);
});

test('HTTP routes: status, fix validation and 202 job start', async t => {
  const app = express();
  app.use(express.json());
  const changes: string[] = [];
  const context = { app, changed: (topic: string) => { changes.push(topic); } } as unknown as FeatureContext;
  const deps: Partial<SetupDeps> = fake('darwin', { docker: dockerRunning, ...python({ python: ['lxml'] }), '/abs/python': () => ok() }).deps;
  const service = installSetup(context, { accounts: async () => signedIn(true), images: { runner: 'r', computer: 'c' }, deps });
  app.use((error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { void service.close(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, body: unknown) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const status = await (await fetch(`${base}/api/setup/status?fresh=1`)).json() as { items: SetupItem[] };
  assert.equal(byId(status.items, 'python').state, 'action');
  assert.equal((await post('/api/setup/fix', { id: 'nope' })).status, 400);
  assert.equal((await post('/api/setup/fix', { id: 'python', path: 3 })).status, 400);
  assert.equal((await post('/api/setup/cancel', { id: 'python' })).status, 409);
  const started = await post('/api/setup/fix', { id: 'python' });
  assert.equal(started.status, 202);
  assert.equal(((await started.json()) as { job: { state: string } }).job.state, 'running');
  assert.equal((await post('/api/setup/pick', { id: 'hancom-security' })).status, 409);
  assert.ok(changes.every(topic => topic === 'setup'));
});

test('HTTP routes: 한 번에 준비 starts with 202 and cancel needs a running run', async t => {
  const app = express();
  app.use(express.json());
  const context = { app, changed: () => undefined } as unknown as FeatureContext;
  const service = installSetup(context, { accounts: async () => signedIn(true), images: { runner: 'r', computer: 'c' }, deps: fake('darwin', { docker: dockerRunning, ...allPython }).deps });
  app.use((error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => { res.status(error.status ?? 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { void service.close(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${base}/api/setup/fix-all/cancel`, { method: 'POST' })).status, 409);
  const started = await fetch(`${base}/api/setup/fix-all`, { method: 'POST' });
  assert.equal(started.status, 202);
  assert.equal(((await started.json()) as { run: { state: string } }).run.state, 'running');
});

test('runProcess streams cleaned lines, reports exit codes, and kills on cancel', async () => {
  const lines: string[] = [];
  const result = await runProcess(process.execPath, ['-e', "process.stdout.write('a\\r\\x1b[32mb\\x1b[0m\\nc'); process.stderr.write('err\\n'); process.exitCode = 3"], { onLine: line => lines.push(line) });
  assert.equal(result.code, 3);
  assert.equal(result.stderr, 'err\n');
  assert.deepEqual(lines.toSorted(), ['a', 'b', 'c', 'err']);
  const controller = new AbortController();
  // The child idles until it is killed; the test awaits the kill, not a duration.
  const pending = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal });
  controller.abort();
  assert.equal((await pending).code, null);
  assert.equal((await runProcess('definitely-not-a-program-mybot', [])).code, null);
});

/** A Windows PC whose state changes as fixes run; `reboot()` applies what WSL/Docker installs need a restart for. */
function windowsPc(start: { wsl?: 'missing' | 'ok'; docker?: 'missing' | 'stopped' | 'running'; images?: boolean; pythonMissing?: string[]; pipFails?: boolean } = {}) {
  const pc = { wsl: start.wsl ?? 'ok', wslPending: false, docker: start.docker ?? 'running', dockerPending: false, images: start.images ?? true, computer: start.images ?? true, pythonMissing: start.pythonMissing ?? [] };
  const order: string[] = [];
  const handlers: Record<string, Handler> = {
    wsl: args => {
      if (args[0] === '--install') { order.push('wsl --install'); pc.wslPending = true; return ok(); }
      return pc.wsl === 'ok' ? ok('WSL version: 2.3') : fail(1);
    },
    winget: args => {
      if (args[0] === '--version') return ok('v1.9');
      if (args.includes('Docker.DockerDesktop')) { order.push('winget docker'); pc.dockerPending = true; return ok(); }
      return fail();
    },
    docker: args => {
      if (args[0] === 'version') return pc.docker === 'running' ? ok('27.0') : pc.docker === 'stopped' ? fail(1) : fail(null);
      if (args[0] === 'image') return (args[2].includes('computer') ? pc.computer : pc.images) ? ok(IMAGE_VERSION[args[2].includes('computer') ? 'computer' : 'runner']) : fail();
      if (args[0] === 'load') { order.push(`docker load ${args[2]}`); if (args[2].includes('computer')) pc.computer = true; else pc.images = true; return ok(); }
      return fail();
    },
    reg: () => fail(),
    python: args => ok(JSON.stringify({ exe: '/abs/python', version: '3.12.7', missing: args.slice(2).filter(module => pc.pythonMissing.includes(module)) })),
    '/abs/python': () => { order.push('pip'); if (start.pipFails) return fail(1, 'network down'); pc.pythonMissing = []; return ok(); },
  };
  const files = () => [...pc.docker === 'missing' ? [] : [WIN_APP], RUNNER_ARCHIVE, COMPUTER_ARCHIVE];
  const rig = fake('win32', handlers, {
    launch: command => { order.push(`launch ${command}`); pc.docker = 'running'; },
    accounts: async () => signedIn(false),
  });
  rig.deps.exists = file => files().includes(file);
  const reboot = () => {
    if (pc.wslPending) { pc.wsl = 'ok'; pc.wslPending = false; }
    if (pc.dockerPending) { pc.docker = 'stopped'; pc.dockerPending = false; }
  };
  return { ...rig, pc, order, reboot };
}

test('한 번에 준비 runs missing steps in dependency order, skips ok items, and summarises sign-in and the optional Hancom module', async () => {
  const { setup, order } = windowsPc({ docker: 'stopped', images: false, pythonMissing: ['lxml'] });
  assert.equal((await setup.fixAll()).state, 'running');
  await assert.rejects(setup.fix('python'), /진행 중/);
  await assert.rejects(setup.fixAll(), /진행 중/);
  const run = await setup.runSettled();
  assert.equal(run?.state, 'done');
  assert.deepEqual(run?.ran, ['docker', 'images', 'computer', 'python'], 'WSL was already ok');
  assert.deepEqual(order, [`launch ${WIN_APP}`, `docker load ${RUNNER_ARCHIVE}`, `docker load ${COMPUTER_ARCHIVE}`, 'pip']);
  assert.equal(run?.needsLogin, true);
  assert.match(run?.message ?? '', /로그인 필요/);
  const status = await setup.status();
  assert.equal(status.run?.state, 'done');
  assert.deepEqual(status.jobs.map(job => [job.id, job.state]), [['docker', 'done'], ['images', 'done'], ['computer', 'done'], ['python', 'done']]);
  for (const id of ['docker', 'images', 'computer', 'python'] as const) assert.equal(byId(status.items, id).state, 'ok');
});

test('한 번에 준비 installs WSL, restarts, then installs Docker Desktop and restarts again, and the app resumes by itself', async () => {
  const { setup, order, reboot } = windowsPc({ wsl: 'missing', docker: 'missing', images: false });
  await setup.fixAll();
  const first = await setup.runSettled();
  assert.equal(first?.state, 'restart');
  assert.deepEqual(first?.ran, ['wsl'], "Docker Desktop's installer fails while the WSL features wait for the restart");
  assert.match(first?.message ?? '', /WSL 2.*설치 완료[\s\S]*다시 시작[\s\S]*한 번에 준비\] 한 번 더/);

  reboot();
  assert.equal(await setup.autoPrepare(), undefined, 'the Docker Desktop install needs a click');
  await setup.fixAll();
  const second = await setup.runSettled();
  assert.equal(second?.state, 'restart');
  assert.deepEqual(second?.ran, ['docker']);
  assert.match(second?.message ?? '', /Docker Desktop 설치 완료[\s\S]*My-bot 실행 시 남은 준비 자동 진행/);

  reboot();
  assert.equal((await setup.autoPrepare())?.state, 'running');
  const third = await setup.runSettled();
  assert.equal(third?.state, 'done');
  assert.deepEqual(third?.ran, ['docker', 'images', 'computer'], 'WSL and the Docker install are not repeated');
  assert.deepEqual(order, ['wsl --install', 'winget docker', `launch ${WIN_APP}`, `docker load ${RUNNER_ARCHIVE}`, `docker load ${COMPUTER_ARCHIVE}`]);
});

test('the app start runs only steps without an administrator prompt, and nothing when they are ready', async () => {
  const fresh = windowsPc({ wsl: 'missing', docker: 'missing', images: false });
  assert.equal(await fresh.setup.autoPrepare(), undefined);
  assert.deepEqual(fresh.order, [], 'WSL and Docker Desktop installs wait for a click');

  const ready = windowsPc();
  assert.equal(await ready.setup.autoPrepare(), undefined);
  assert.equal((await ready.setup.status()).run, undefined);

  const builds = fake('win32', { docker: args => args[0] === 'version' ? ok('27.0') : args[0] === 'image' ? fail() : ok(), reg: () => fail(), ...allPython },
    { files: ['/res/docker-contexts/runner/Dockerfile', '/res/docker-contexts/computer/Dockerfile'] });
  assert.equal(await builds.setup.autoPrepare(), undefined, 'building images downloads for minutes: only from a click');
  assert.ok(!builds.of('docker').some(args => args[0] === 'build'));
});

test('the closing summary re-checks a step that just finished before listing it as left', async () => {
  const { setup, deps } = windowsPc({ docker: 'stopped', images: false });
  const run = deps.run;
  let busy = 0;
  deps.run = async (command, args, options) => {
    if (command === 'docker' && args[0] === 'load' && args[2].includes('computer')) busy = 2; // the engine is busy for two checks
    if (command === 'docker' && args[0] === 'version' && busy > 0) { busy--; return fail(null); }
    return run(command, args, options);
  };
  await setup.autoPrepare();
  const done = await setup.runSettled();
  assert.equal(done?.state, 'done');
  assert.deepEqual(done?.ran, ['docker', 'images', 'computer']);
  assert.doesNotMatch(done?.message ?? '', /남은 항목/);
  assert.equal(byId((await setup.status()).items, 'docker').state, 'ok');

  const broken = windowsPc({ docker: 'stopped', images: false });
  const brokenRun = broken.deps.run;
  let loaded = false;
  broken.deps.run = async (command, args, options) => {
    if (command === 'docker' && args[0] === 'load') loaded = true;
    if (command === 'docker' && args[0] === 'version' && loaded) return fail(null);
    return brokenRun(command, args, options);
  };
  await broken.setup.autoPrepare();
  assert.match((await broken.setup.runSettled())?.message ?? '', /남은 항목: Docker Desktop/, 'a step that stays down is still reported');
});

test('한 번에 준비 stops on the first failure with its message', async () => {
  const { setup, order } = windowsPc({ pythonMissing: ['lxml'], pipFails: true });
  await setup.fixAll();
  const run = await setup.runSettled();
  assert.equal(run?.state, 'failed');
  assert.match(run?.message ?? '', /^문서 엔진 \(Python\): pip 설치 실패/);
  assert.deepEqual(run?.ran, ['python']);
});

test('cancelling 한 번에 준비 stops the current step and the run', async () => {
  const { setup, deps, order } = windowsPc({ docker: 'stopped', images: false });
  deps.launch = () => undefined; // the engine never comes up: the step waits until cancelled
  deps.sleep = (_ms, signal) => {
    const { promise, reject } = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => reject(signal.reason));
    return promise;
  };
  assert.equal(setup.cancelRun(), undefined, 'nothing to cancel yet');
  await setup.fixAll();
  while ((await setup.status()).run?.current !== 'docker') await Promise.resolve();
  assert.equal(setup.cancelRun()?.state, 'running');
  const run = await setup.runSettled();
  assert.equal(run?.state, 'cancelled');
  assert.deepEqual(run?.ran, ['docker']);
  assert.equal((await setup.settled('docker'))?.state, 'cancelled');
  assert.ok(!order.some(entry => entry.startsWith('docker load')));
});

test('한 번에 준비 on macOS installs nothing new: check-only items are skipped', async () => {
  const { setup, calls } = fake('darwin', { docker: dockerRunning, ...allPython }, { });
  await setup.fixAll();
  const run = await setup.runSettled();
  assert.equal(run?.state, 'done');
  assert.deepEqual(run?.ran, []);
  assert.match(run?.message ?? '', /자동으로 준비할 항목 없음/);
  assert.ok(!calls.some(call => call.command === 'winget'));
});

test('the run summary mentions the Hancom security module as optional', async () => {
  const { setup } = fake('win32', { docker: dockerRunning, ...allPython, reg: HWP_REG('') });
  await setup.fixAll();
  const run = await setup.runSettled();
  assert.equal(run?.state, 'done');
  assert.equal(run?.needsLogin, false);
  assert.match(run?.message ?? '', /선택: 한글 보안 모듈/);
});

test('setup notice stage: the PC comes first, then the sign-in, and a fix in progress or its ending outranks both', () => {
  const entry = (id: SetupId, state: SetupItem['state'], optional?: true): SetupItem => ({ id, label: id, state, detail: '', ...optional ? { optional } : {} });
  const run = (state: SetupRun['state'], ran: SetupId[] = ['docker']): SetupRun => ({ state, ran, message: 'm', startedAt: '2026-01-01T00:00:00.000Z', ...state === 'running' ? {} : { finishedAt: '2026-01-01T00:05:00.000Z' } });
  const status = (items: SetupItem[], extra: Partial<SetupStatus> = {}): SetupStatus => ({ items, jobs: [], checkedAt: '', ...extra });
  const fresh = [entry('docker', 'missing'), entry('images', 'missing'), entry('accounts', 'action')];
  const prepared = [entry('docker', 'ok'), entry('images', 'ok'), entry('accounts', 'action')];
  const ready = [entry('docker', 'ok'), entry('images', 'ok'), entry('accounts', 'ok'), entry('hancom', 'missing', true)];

  assert.equal(setupStage(status(fresh)), 'environment');
  assert.equal(setupStage(status(prepared)), 'accounts', 'sign-in is offered only once the PC is ready');
  assert.equal(setupStage(status(ready)), 'ready', 'a missing optional item does not raise the notice');
  assert.equal(setupStage(status(fresh, { run: run('running') })), 'working');
  assert.equal(setupStage(status(ready, { jobs: [{ id: 'hancom', state: 'running', log: [], message: '', startedAt: '' }] })), 'working');
  assert.equal(setupStage(status(fresh, { run: run('restart') })), 'restart');
  assert.equal(setupStage(status(fresh, { run: run('failed') })), 'failed');
  assert.equal(setupStage(status(fresh, { jobs: [{ id: 'docker', state: 'failed', log: [], message: 'x', startedAt: '' }] })), 'failed');
  assert.equal(setupStage(status(prepared, { jobs: [{ id: 'docker', state: 'failed', log: [], message: 'x', startedAt: '' }] })), 'accounts', 'a failure of an item that is ok now is history');
  assert.equal(setupStage(status(prepared, { run: run('failed') })), 'accounts');

  assert.equal(setupNotification(status(fresh)), undefined);
  assert.equal(setupNotification(status(fresh, { run: run('running') })), undefined);
  assert.equal(setupNotification(status(fresh, { run: run('cancelled') })), undefined, 'the user stopped it');
  assert.equal(setupNotification(status(ready, { run: run('done', []) })), undefined, 'a run with nothing to do is silent');
  assert.match(setupNotification(status(ready, { run: run('done') }))!.ko, /^준비 완료: 이제 봇을 쓸 수 있음$/);
  assert.match(setupNotification(status(prepared, { run: run('done') }))!.ko, /^준비 완료: 로그인 필요\n/);
  assert.match(setupNotification(status(fresh, { run: run('done') }))!.ko, /^준비 끝, 확인 필요\ndocker, images$/);
  assert.match(setupNotification(status(fresh, { run: run('restart') }))!.ko, /다시 시작/);
  assert.match(setupNotification(status(fresh, { run: run('failed') }))!.ko, /^준비 실패\nm$/);
  assert.notEqual(setupNotification(status(ready, { run: run('done') }))!.key, setupNotification(status(ready, { run: { ...run('done'), startedAt: '2026-01-02T00:00:00.000Z' } }))!.key, 'each run is announced once');
});

test('sign-in notification: only the attempt that was pending and has now connected or failed', () => {
  const login = (state: OAuthStatus['state'], attemptId?: string): OAuthStatus => ({ provider: 'codex', state, configured: state === 'connected', canLogin: true, message: '사유', requiresCode: false, ...attemptId ? { attemptId } : {} });
  assert.match(loginNotification(login('waiting', 'a'), login('connected', 'a'))!.ko, /^Codex 로그인 완료$/);
  assert.match(loginNotification(login('starting', 'a'), login('failed', 'a'))!.ko, /^Codex 로그인 실패\n사유$/);
  assert.equal(loginNotification(login('waiting', 'a'), login('cancelled', 'a')), undefined, 'the user cancelled it');
  assert.equal(loginNotification(login('waiting', 'a'), login('waiting', 'a')), undefined);
  assert.equal(loginNotification(undefined, login('connected', 'a')), undefined, 'already connected when the app started');
  assert.equal(loginNotification(login('connected', 'a'), login('connected', 'a')), undefined);
  assert.equal(loginNotification(login('waiting', 'a'), login('connected', 'b')), undefined, 'a different attempt');
  assert.match(loginNotification({ ...login('waiting', 'a'), provider: 'claude' }, { ...login('connected', 'a'), provider: 'claude' })!.en, /^Claude signed in$/);
});

test('a run announces its ending once, and a sign-in drops the cached checklist', async () => {
  let configured = false;
  const { setup, deps, ended, notified } = windowsPc({ docker: 'stopped', images: false });
  deps.accounts = async () => signedIn(configured);
  assert.equal(setupStage(await setup.status(true)), 'environment');
  await setup.fixAll();
  assert.equal(ended.length, 0, 'not while it works');
  const run = await setup.runSettled();
  assert.equal(run?.state, 'done');
  assert.equal(ended.length, 1);
  const status = await setup.status();
  assert.equal(setupStage(status), 'accounts');
  assert.match(setupNotification(status)!.ko, /로그인하면/);

  configured = true;
  assert.equal(byId((await setup.status()).items, 'accounts').state, 'action', 'still the cached check');
  const before = notified.length;
  setup.refresh();
  assert.equal(byId((await setup.status()).items, 'accounts').state, 'ok');
  assert.equal(setupStage(await setup.status()), 'ready');
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(notified.length, before + 1, 'clients are told to reload');
  assert.equal(ended.length, 1);
  setup.close();
});

test('a missing computer image or Python never blocks; a stopped Docker does, and the summary names why', async () => {
  const pc = fake('win32', {
    docker: args => args[0] === 'version' ? ok('27.0') : args[0] === 'image' ? (args[2].includes('computer') ? fail() : ok(IMAGE_VERSION.runner)) : fail(),
    wsl: () => ok('WSL version: 2.3'), reg: () => fail(), ...python({ python: undefined }),
  });
  const status = await pc.setup.status(true);
  assert.equal(byId(status.items, 'computer').state, 'missing');
  assert.equal(byId(status.items, 'python').state, 'missing');
  assert.equal(byId(status.items, 'python').optional, true);
  assert.deepEqual(blockingItems(status.items), []);
  assert.equal(environmentBlocker(status.items), undefined);
  assert.equal(setupStage(status), 'ready');

  const stopped = fake('win32', { docker: () => fail(1), wsl: () => ok('WSL version: 2.3'), reg: () => fail(), ...allPython }, { files: [WIN_APP] });
  const { items } = await stopped.setup.status(true);
  assert.equal(environmentBlocker(items)?.id, 'docker');
  assert.match(blockerSummary(environmentBlocker(items)!), /^Docker Desktop: Docker Desktop 설치됨 · 실행 중 아님$/);
  assert.equal(environmentBlocker(items.map(entry => entry.id === 'docker' ? { ...entry, state: 'ok' as const } : entry))?.id, 'images', 'the runner image blocks next');
  const signedOut = items.filter(entry => entry.id === 'accounts').map(entry => ({ ...entry, state: 'action' as const }));
  assert.equal(environmentBlocker(signedOut), undefined, 'the sign-in is judged per bot, not as the PC');
});

test('one image probe tells ready, missing, outdated and an unreachable engine apart', async () => {
  const engine = (label: string | Error) => async (args: readonly string[]) => {
    if (args[0] === 'version') { if (label === 'down') throw new Error('engine unreachable'); return '27.0'; }
    if (label instanceof Error) throw label;
    return `${label}\n`;
  };
  assert.equal(await probeImage('runner', 'r', engine(IMAGE_VERSION.runner)), 'ready');
  assert.equal(await probeImage('computer', 'c', engine(IMAGE_VERSION.computer)), 'ready');
  assert.equal(await probeImage('runner', 'r', engine('')), 'outdated');
  assert.equal(await probeImage('runner', 'r', engine(new Error('No such image'))), 'missing');
  assert.equal(await probeImage('runner', 'r', async () => { throw new Error('engine unreachable'); }), 'engine-down');

  const run = (version: string | undefined) => async (args: readonly string[]) => { if (args[0] === 'version') return '27.0'; if (version === undefined) throw new Error('No such image'); return `${version}\n`; };
  assert.equal(await imageProblem('computer', 'c', run(IMAGE_VERSION.computer)), null);
  assert.match((await imageProblem('computer', 'c', run(undefined)))!, /두레이 메일을 열 컴퓨터 사용 이미지가 없습니다/);
  assert.match((await imageProblem('computer', 'c', run('1')))!, /맞지 않아 두레이 메일을 열 수 없습니다/);
});

test('the images-ready hook fires when an images/computer job ends done, not when it fails or for other items', async () => {
  const hooks: string[] = [];
  const pc = windowsPc({ images: false, pythonMissing: ['lxml'] });
  const setup = createSetup(pc.deps, () => undefined, undefined, { imagesReady: () => { hooks.push('ready'); } });
  await setup.fix('images');
  assert.equal((await setup.settled('images'))?.state, 'done');
  assert.deepEqual(hooks, ['ready'], 'after the runner image was loaded');
  await setup.fix('computer');
  assert.equal((await setup.settled('computer'))?.state, 'done');
  assert.deepEqual(hooks, ['ready', 'ready']);
  await setup.fix('python');
  await setup.settled('python');
  assert.equal(hooks.length, 2, 'Python is not an image');
  setup.close();

  const broken = windowsPc({ images: false });
  const failing = createSetup({ ...broken.deps, run: async (command, args, options) => command === 'docker' && args[0] === 'load' ? fail(1, 'disk full') : broken.deps.run(command, args, options) }, () => undefined, undefined, { imagesReady: () => { hooks.push('bad'); } });
  await failing.fix('images');
  assert.equal((await failing.settled('images'))?.state, 'failed');
  assert.deepEqual(hooks, ['ready', 'ready'], 'a failed job hands nothing over');
  failing.close();
});

test('Docker on/off notifies only when it changes; coming up runs the ready hook once, and close stops the watch', async () => {
  let running = false;
  const probes: number[] = [];
  const rig = fake('win32', { docker: args => { if (args[0] === 'version') probes.push(Date.now()); return running ? dockerRunning(args) : fail(1); }, wsl: () => ok('WSL version: 2.3'), reg: () => fail(), ...allPython });
  const notified: number[] = [];
  let ready = 0;
  const setup = createSetup(rig.deps, () => { notified.push(Date.now()); }, undefined, { ready: () => { ready++; }, intervalMs: 20 });
  const until = async (done: () => boolean) => { for (let wait = 0; !done() && wait < 200; wait++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(done(), 'condition reached'); };

  assert.equal(byId((await setup.status(true)).items, 'docker').state, 'action');
  await until(() => probes.length >= 5); // it keeps looking while Docker is off ...
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual([notified.length, ready], [0, 0], '... without telling anyone: nothing changed');

  running = true;
  await until(() => ready === 1);
  await until(() => notified.length === 1);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual([notified.length, ready], [1, 1], 'one change, one notice, one hook');
  assert.equal(byId((await setup.status()).items, 'docker').state, 'ok', 'the cached checklist was dropped');

  const settled = probes.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(probes.length, settled, 'no more checks while Docker is on');

  running = false;
  await setup.status(true);
  await until(() => notified.length === 2);
  setup.close();
  const closed = probes.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(probes.length, closed, 'close stops the watch');
});

function staleArchiveFiles() {
  const previous = (kind: 'runner' | 'computer') => imageArchiveName(kind, String(Number(IMAGE_VERSION[kind]) - 1));
  const names = [imageArchiveName('runner'), imageArchiveName('computer'), previous('runner'), previous('computer'), 'agent-desk-runner.tar.gz', 'notes.txt'];
  return { names, stale: [previous('runner'), previous('computer'), 'agent-desk-runner.tar.gz'], files: names.map(name => `/res/images/${name}`) };
}

function installWith(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, extra: Partial<SetupDeps> & { files?: string[] }) {
  const { deps, removed, files } = fake(platform, { docker: dockerRunning, ...allPython }, { env, ...extra });
  const context = { app: { get: () => undefined, post: () => undefined }, changed: () => undefined } as unknown as FeatureContext;
  const service = installSetup(context, { accounts: async () => signedIn(true), images: { runner: 'r', computer: 'c' }, deps });
  return { service, removed, files };
}

test('a packaged Windows app deletes image archives of other versions at start-up and keeps the current two and other files', () => {
  const { names, stale, files } = staleArchiveFiles();
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };
  try {
    const installed = installWith('win32', { MYBOT_RESOURCES_DIR: '/res' }, { files });
    installed.service.close();
    assert.deepEqual([...installed.removed].sort(), stale.map(name => `/res/images/${name}`).sort());
    assert.deepEqual(names.filter(name => installed.files.has(`/res/images/${name}`)).sort(), [imageArchiveName('runner'), imageArchiveName('computer'), 'notes.txt'].sort());
  } finally { console.log = log; }
  for (const name of stale) assert.ok(logged.some(line => line.includes(name)), `${name} is logged`);
});

test('image archives are never deleted on macOS, nor on Windows outside a packaged app', () => {
  for (const [platform, env] of [['darwin', { MYBOT_RESOURCES_DIR: '/res' }], ['win32', {}]] as const) {
    const installed = installWith(platform, env, { files: staleArchiveFiles().files });
    installed.service.close();
    assert.deepEqual(installed.removed, [], `${platform} ${JSON.stringify(env)}`);
  }
});

test('a missing images folder or a failing delete does not stop the install', () => {
  const { files } = staleArchiveFiles();
  const none = installWith('win32', { MYBOT_RESOURCES_DIR: '/res' }, { list: () => { throw new Error('ENOENT'); } });
  none.service.close();
  const failing = installWith('win32', { MYBOT_RESOURCES_DIR: '/res' }, { files, remove: () => { throw new Error('EBUSY'); } });
  failing.service.close();
});
