import { recoverWindowsInstall, releaseBase, replaceWindowsInstall } from './windows-install.mjs';
import { packageWithElectron } from './electron-download.mjs';
import { packager } from '@electron/packager';
import { unzipSync } from 'fflate';
import { builtinModules, createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The self-signed certificate My-bot is sealed with on this Mac; codesign needs no trust for it. */
const SIGNING_NAME = 'My-bot Local Signing';
/**
 * A keychain of its own holds only that key. Its random password lives in the login keychain (SIGNING_SERVICE), so only
 * this user's session can unlock it; it is unlocked solely while codesign runs and the partition list lets codesign use
 * the key without the login-keychain prompt (a hidden prompt stalls the build).
 */
const SIGNING_KEYCHAIN = path.join(homedir(), 'Library/Keychains/my-bot-signing.keychain-db');
const SIGNING_SERVICE = 'My-bot local signing keychain';
/** Password of keychains created before the random one existed; used once to migrate them, never for a new keychain. */
const LEGACY_SIGNING_PASSWORD = 'my-bot-signing';

const security = (...args) => execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The keychain password stored in the login keychain, or undefined when none is stored. */
function storedSigningPassword() {
  try { return security('find-generic-password', '-a', SIGNING_NAME, '-s', SIGNING_SERVICE, '-w').trim() || undefined; } catch { return undefined; }
}

function storeSigningPassword(password) {
  security('add-generic-password', '-U', '-a', SIGNING_NAME, '-s', SIGNING_SERVICE, '-w', password);
}

/**
 * Creates SIGNING_KEYCHAIN when missing, or migrates one made with the legacy password, and unlocks it. Returns its
 * password. A migrated keychain keeps its key and certificate, so the identity (and the privacy grants bound to it) stays.
 * The new password is stored before it is applied: a failure in between leaves the stored one wrong and the legacy one
 * valid, which the next run migrates again.
 */
async function unlockSigningKeychain() {
  let exists = true;
  try { await access(SIGNING_KEYCHAIN); } catch { exists = false; }
  if (!exists) {
    const password = randomBytes(32).toString('base64');
    storeSigningPassword(password);
    security('create-keychain', '-p', password, SIGNING_KEYCHAIN);
    security('set-keychain-settings', SIGNING_KEYCHAIN); // never locks itself; it is locked explicitly after signing
    security('unlock-keychain', '-p', password, SIGNING_KEYCHAIN);
    return { password, created: true };
  }
  const stored = storedSigningPassword();
  if (stored) {
    try { security('unlock-keychain', '-p', stored, SIGNING_KEYCHAIN); return { password: stored, created: false }; } catch { /* legacy keychain or stale stored password */ }
  }
  const password = randomBytes(32).toString('base64');
  storeSigningPassword(password);
  try {
    security('unlock-keychain', '-p', LEGACY_SIGNING_PASSWORD, SIGNING_KEYCHAIN);
    security('set-keychain-password', '-o', LEGACY_SIGNING_PASSWORD, '-p', password, SIGNING_KEYCHAIN);
  } catch (error) {
    throw new Error(`The My-bot signing keychain ${SIGNING_KEYCHAIN} cannot be unlocked with the stored or the legacy password; delete it to create a new identity (privacy grants must then be given again). ${String(error.stderr || error.message).trim()}`);
  }
  security('unlock-keychain', '-p', password, SIGNING_KEYCHAIN);
  return { password, created: false };
}

/** Creates the certificate in the unlocked SIGNING_KEYCHAIN when it is not there yet (openssl key + certificate). */
async function ensureSigningCertificate(password) {
  if (security('find-identity', '-p', 'codesigning', SIGNING_KEYCHAIN).includes(`"${SIGNING_NAME}"`)) return;
  const dir = await mkdtemp(path.join(tmpdir(), 'mybot-signing-'));
  try {
    const config = path.join(dir, 'cert.cnf');
    await writeFile(config, [
      '[req]', 'distinguished_name=dn', 'x509_extensions=ext', 'prompt=no',
      '[dn]', `CN=${SIGNING_NAME}`,
      '[ext]', 'basicConstraints=critical,CA:false', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=critical,codeSigning', '',
    ].join('\n'));
    const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem'), bundle = path.join(dir, 'id.p12');
    const transfer = randomBytes(16).toString('hex'); // protects the temporary .p12 only
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '7300', '-config', config], { stdio: 'pipe' });
    // SHA1-3DES: the PKCS#12 encryption macOS `security import` reads; both LibreSSL (/usr/bin) and OpenSSL 3+ accept it.
    execFileSync('openssl', ['pkcs12', '-export', '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1', '-inkey', key, '-in', cert, '-out', bundle, '-passout', `pass:${transfer}`, '-name', SIGNING_NAME], { stdio: 'pipe' });
    security('import', bundle, '-k', SIGNING_KEYCHAIN, '-P', transfer, '-T', '/usr/bin/codesign');
    security('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, SIGNING_KEYCHAIN);
    console.log(`Created the code signing certificate "${SIGNING_NAME}" in ${SIGNING_KEYCHAIN}; grant Screen Recording to My-bot once more after this build.`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Seals the bundle with SIGNING_NAME. The keychain is unlocked and in the user search list only for the duration of this
 * call (codesign looks identities up only in the search list, even with --keychain) and locked and removed afterwards.
 */
async function signBundle(bundle) {
  const searched = [...security('list-keychains', '-d', 'user').matchAll(/"([^"]+)"/g)].map(match => match[1]).filter(entry => entry !== SIGNING_KEYCHAIN);
  try {
    const { password } = await unlockSigningKeychain();
    security('list-keychains', '-d', 'user', '-s', ...searched, SIGNING_KEYCHAIN);
    await ensureSigningCertificate(password);
    execFileSync('/usr/bin/codesign', ['--force', '--keychain', SIGNING_KEYCHAIN, '--sign', SIGNING_NAME, bundle], { stdio: 'pipe', timeout: 120_000 });
  } finally {
    for (const step of [
      () => security('list-keychains', '-d', 'user', '-s', ...searched),
      () => security('lock-keychain', SIGNING_KEYCHAIN),
    ]) {
      try { step(); } catch (error) { console.warn(`Signing keychain cleanup failed: ${String(error.stderr || error.message).trim()}`); }
    }
  }
}
const require = createRequire(import.meta.url);
const launch = process.argv.includes('--launch');
// Windows package only: also export the linux/amd64 runner and computer images (docker buildx) into resources/app/images.
const withImages = process.argv.includes('--with-images');
const option = name => process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3);

/**
 * Windows package: python.org's embeddable CPython as resources/app/python (found first by server/hwp-report.ts on
 * win32). x64 for both Windows architectures: Windows 11 on Arm runs it through x64 emulation.
 */
const WINDOWS_PYTHON = { version: '3.12.10', sha256: '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3' };
/**
 * The office-form/hwp_report engine dependencies with their full dependency closure, as win_amd64 or pure wheels from
 * PyPI: `pip download --require-hashes` fails when a pin is missing a wheel or gains an unpinned dependency. Versions
 * follow the build Mac's Python where installed. comtypes is the COM binding (no pywin32 post-install step).
 */
const WINDOWS_WHEELS = [
  'cffi==2.0.0 --hash=sha256:da68248800ad6320861f129cd9c1bf96ca849a2771a59e0344e88681905916f5',
  'comtypes==1.4.17 --hash=sha256:4e0a221dde2c589b82977bed802efd71cd5eb67a380347b732e02735e597f586',
  'cryptography==46.0.5 --hash=sha256:38946c54b16c885c72c4f59846be9743d699eee2b69b6988e0a00a01f46a61a4',
  'et-xmlfile==2.0.0 --hash=sha256:7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa',
  'fonttools==4.62.0 --hash=sha256:658ab837c878c4d2a652fcbb319547ea41693890e6434cf619e66f79387af3b8',
  'lxml==6.0.2 --hash=sha256:72c87e5ee4e58a8354fb9c7c84cbf95a1c8236c127a5d1b7683f04bed8361e1f',
  'olefile==0.47 --hash=sha256:543c7da2a7adadf21214938bb79c83ea12b473a4b6ee4ad4bf854e7715e13d1f',
  'openpyxl==3.1.5 --hash=sha256:5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2',
  'pillow==12.1.0 --hash=sha256:d70534cea9e7966169ad29a903b99fc507e932069a881d0965a1a84bb57f6c6d',
  'pycparser==3.0 --hash=sha256:b727414169a36b7d524c1c3e31839a521725078d7b2ff038656844266160a992',
  'pypdfium2==5.7.0 --hash=sha256:a33d2c190042ae09c5512f599a540f88b07be956f18c4bb49c027e8c5118ce44',
  'python-hwpx==6.8.0 --hash=sha256:3fcd5ce75a2c33afc792c57e9cec3fd162cd0b7f0bbb9da168725821ae960252',
  'python-pptx==1.0.2 --hash=sha256:160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba',
  'typing-extensions==4.16.0 --hash=sha256:481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8',
  'xlsxwriter==3.2.9 --hash=sha256:9a5db42bc5dff014806c58a20b9eae7322a134abb6fce3c92c181bfb275ec5b3',
];
/**
 * Pure-Python packages PyPI publishes only as an sdist, built here into a py3-none-any wheel (a platform-specific
 * result fails the build). pyhwp (hwp5, AGPL-3.0-or-later) needs cryptography, lxml and olefile, pinned above.
 */
const WINDOWS_SDISTS = ['pyhwp==0.1b15 --hash=sha256:85146a1d0ef2a4bd356b2f15f78d172fbe85f9f1fc8c2d8d2a9f65ed23113328'];
/** Import names the engines use; each must be a package or module in the bundled site-packages. */
const WINDOWS_IMPORTS = ['hwpx', 'hwp5', 'lxml', 'pptx', 'openpyxl', 'fontTools', 'comtypes', 'pypdfium2', 'PIL', 'cryptography', 'olefile', 'xlsxwriter'];
/** Marks a bundled Python with pythonKey(), so an in-app update can reuse an unchanged one. */
const PYTHON_KEY_FILE = 'my-bot-python.sha256';
/** resources/app/<FRAME_FILE> holds frameKey() of the package; an in-app update with the same key writes only APP_LAYER. */
const FRAME_FILE = 'frame.sha256';
/** dist/native/<APP_LAYER>: the app layer of an in-app update (desktop/main.ts swaps it into resources/app). */
const APP_LAYER = 'My-bot-app-layer';

/** Bot images: build contexts (always) and, with --with-images, `docker save`-format linux/amd64 archives. */
const DOCKER_IMAGES = [{ name: 'runner', tag: 'agent-desk-runner:local' }, { name: 'computer', tag: 'agent-desk-computer:local' }];
/** Chromium UI locales kept in the Windows package: the app's language plus en-US, Chromium's fallback. */
const WINDOWS_LOCALES = new Set(['ko.pak', 'en-US.pak']);

// `--platform=win32 [--arch=x64]` builds the self-contained Windows folder app (also cross-built from macOS); without
// it this script builds the macOS launcher .app on a Mac.
const targetPlatform = option('platform');
const main = path.join(root, 'dist/desktop/main.cjs');
await access(main);
// Resolving electron itself runs its synchronous host installer when dist/ is missing.
// A package (including an app-layer update) never needs that development executable.
let executable;
let args = [main];

if (withImages && targetPlatform !== 'win32') throw new Error('--with-images applies to the Windows package (--platform=win32) only.');

if (targetPlatform === 'win32') {
  const bundle = await packageWindows(option('arch') || 'x64');
  if (process.platform === 'win32') { executable = path.join(bundle, 'My-bot.exe'); args = []; }
  else if (launch) throw new Error('A Windows package cannot be launched on this computer; copy the folder to a Windows PC.');
} else if (targetPlatform && targetPlatform !== process.platform) {
  throw new Error(`Packaging for ${targetPlatform} from ${process.platform} is not supported.`);
} else if (process.platform === 'darwin') {
  const staging = await mkdtemp(path.join(tmpdir(), 'my-bot-package-'));
  try {
    const appDirectory = path.join(staging, 'app');
    const iconset = path.join(staging, 'my-bot.iconset');
    await mkdir(appDirectory);
    await mkdir(iconset);
    const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    await writeFile(path.join(appDirectory, 'package.json'), JSON.stringify({
      name: 'my-bot', productName: 'My-bot', version: metadata.version, main: 'bootstrap.cjs',
    }));
    // This local launcher uses the existing project, never copies account data or workspaces.
    await writeFile(path.join(appDirectory, 'bootstrap.cjs'), [
      `process.env.PATH = [${JSON.stringify(process.env.PATH || '')}, process.env.PATH].filter(Boolean).join(require('node:path').delimiter);`,
      `require(${JSON.stringify(main)});`,
      '',
    ].join('\n'));
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = String(size * scale);
        const filename = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
        execFileSync('/usr/bin/sips', ['-z', pixels, pixels, path.join(root, 'web/public/my-bot.png'), '--out', path.join(iconset, filename)], { stdio: 'pipe' });
      }
    }
    const icon = path.join(staging, 'my-bot.icns');
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', '-o', icon, iconset], { stdio: 'pipe' });
    const [output] = await packager({
      dir: appDirectory,
      name: 'My-bot',
      // Must match bundleId in desktop/main.ts (notification settings deep link).
      appBundleId: 'local.my-bot.desktop',
      appVersion: metadata.version,
      executableName: 'My-bot',
      electronVersion: require('electron/package.json').version,
      platform: 'darwin',
      arch: process.arch,
      icon,
      darwinDarkModeSupport: true,
      protocols: [{ name: 'My-bot Link', schemes: ['mybot'] }],
      extendInfo: {
        NSAppleEventsUsageDescription: 'My-bot sends Apple Events only from host commands or app actions you approve in a conversation.',
        NSDocumentsFolderUsageDescription: 'My-bot files received attachments and finished documents in Documents/My-bot (서류함) so you can open them in Hancom or Finder.',
      },
      out: path.join(root, 'dist/native'),
      overwrite: true,
      prune: false,
      quiet: true,
    });
    const bundle = path.join(output, 'My-bot.app');
    executable = path.join(bundle, 'Contents/MacOS/My-bot');
    // Notification permission probe: lives in Contents/MacOS so UserNotifications resolves My-bot's bundle identity.
    try {
      execFileSync('xcrun', ['swiftc', '-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos12.0`, '-o', path.join(bundle, 'Contents/MacOS/notification-status'), path.join(root, 'desktop/notification-status.swift')], { stdio: 'pipe' });
    } catch (error) {
      console.warn(`Notification permission probe not built (Swift toolchain unavailable?): ${String(error.stderr || error.message).trim().split('\n')[0]}. Preferences will show the permission as unknown.`);
    }
    // Seal the outer bundle (nested code keeps its own signature) so macOS binds Info.plist and the bundle identifier;
    // UserNotifications delivery and permission state require a signed bundle. A local signing certificate keeps the
    // designated requirement (identifier + certificate) the same across builds, so Screen Recording and other privacy
    // grants survive a rebuild; an ad-hoc seal pins them to one build's cdhash and silently voids them on the next.
    await signBundle(bundle);
    args = [];
    console.log(`My-bot app: ${bundle}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
} else if (!launch) {
  throw new Error('The branded .app launcher is macOS-only. Use npm run desktop on this platform, or npm run desktop:package:win for Windows.');
}

if (launch) {
  const child = spawn(executable ?? require('electron'), args, { cwd: root, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}

/**
 * Self-contained Windows folder app: Electron runs dist/server.js itself (ELECTRON_RUN_AS_NODE), so the target PC needs
 * no Node.js. resources/app holds the built server, desktop and web bundles, the server's read-only assets, the
 * production packages the server bundle imports (installed for the target OS/CPU from package-lock.json), a Python
 * with the engine dependencies (python/) and the bot images' build contexts (docker-contexts/; images/ with
 * --with-images) so the PC needs no manual Python, pip or `docker load`.
 */
async function packageWindows(arch) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported Windows architecture: ${arch}`);
  const outFolder = path.join(root, 'dist/native', `My-bot-win32-${arch}`);
  const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const dependencies = serverDependencies(await readFile(path.join(root, 'dist/server.js'), 'utf8'), metadata);
  const frame = await frameKey(arch, dependencies);
  // An in-app update (--installed=<running resources/app>) whose frame is unchanged needs only the app's own files.
  // The desktop moves the layer into place by renaming, so the checkout and the app must be on the same drive; otherwise
  // the whole folder app is made, which the update helper copies across drives.
  const installed = option('installed');
  const sameDrive = installed && path.parse(path.resolve(installed)).root.toLowerCase() === path.parse(root).root.toLowerCase();
  if (sameDrive && await readFile(path.join(installed, FRAME_FILE), 'utf8').catch(() => '') === frame) {
    const layer = path.join(root, 'dist/native', APP_LAYER);
    await rm(layer, { recursive: true, force: true });
    await writeAppLayer(layer, metadata, dependencies);
    console.log(`My-bot for Windows (${arch}): app files only in ${layer} (Electron, packages and Python unchanged)`);
    return layer;
  }
  // The one-click installer opts into a same-volume, staged full replacement. Exclude --installed so in-app updates
  // retain their existing layer/full-package behavior even if their parent process has the variable set.
  const installRebuild = !installed && process.env.MYBOT_INSTALL_REBUILD === '1' && process.env.npm_lifecycle_event === 'desktop:package:win';
  const stagingParent = installRebuild ? path.dirname(outFolder) : tmpdir();
  if (installRebuild) await mkdir(stagingParent, { recursive: true });
  if (installRebuild) await recoverWindowsInstall(outFolder);
  else stopRunning(outFolder);
  const staging = await mkdtemp(path.join(stagingParent, 'my-bot-win-'));
  try {
    const appDirectory = path.join(staging, 'app');
    await writeAppLayer(appDirectory, metadata, dependencies);
    await cp(path.join(root, 'package-lock.json'), path.join(appDirectory, 'package-lock.json'));
    // Locked versions, target-platform optional binaries (e.g. @koromix/koffi-win32-x64), no install scripts: the
    // packages ship prebuilt binaries and a cross-build cannot run Windows install steps anyway.
    console.log('Preparing Windows runtime dependencies');
    const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : [process.platform === 'win32' ? 'npm.cmd' : 'npm'];
    execFileSync(npm[0], [...npm.slice(1), 'install', '--omit=dev', '--os=win32', `--cpu=${arch}`, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save'], { cwd: appDirectory, stdio: 'inherit', shell: npm.length === 1 && process.platform === 'win32' });
    await rm(path.join(appDirectory, 'package-lock.json'));
    // Declaration-only packages pulled in by dependencies (→ @types/node, …) are never loaded at run time.
    await rm(path.join(appDirectory, 'node_modules', '@types'), { recursive: true, force: true });
    // The agent SDKs are here only for the login CLIs they ship (server/auth.ts); the bots run inside Docker. Codex's
    // code-mode helper is never used by `codex login`.
    const codexTarget = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' }[arch];
    await rm(path.join(appDirectory, 'node_modules', '@openai', `codex-win32-${arch}`, 'vendor', codexTarget, 'bin', 'codex-code-mode-host.exe'), { force: true });
    await access(path.join(appDirectory, 'node_modules', '@anthropic-ai', `claude-agent-sdk-win32-${arch}`, 'claude.exe'));
    await access(path.join(appDirectory, 'node_modules', '@openai', `codex-win32-${arch}`, 'vendor', codexTarget, 'bin', 'codex.exe'));
    if (dependencies.koffi) await access(path.join(appDirectory, 'node_modules', '@koromix', `koffi-win32-${arch}`));
    // The server only extracts PDF text (server/source-check.ts); pdf.js's optional canvas binary is for rendering.
    await rm(path.join(appDirectory, 'node_modules', '@napi-rs'), { recursive: true, force: true });
    for (const resource of ['legacy/build/pdf.mjs', 'cmaps', 'standard_fonts']) await access(path.join(appDirectory, 'node_modules', 'pdfjs-dist', resource));
    // An in-app update reuses the installed Python when its pins are unchanged.
    if (installed && await readFile(path.join(installed, 'python', PYTHON_KEY_FILE), 'utf8').catch(() => '') === pythonKey()) {
      await cp(path.join(installed, 'python'), path.join(appDirectory, 'python'), { recursive: true });
    } else await bundleWindowsPython(path.join(appDirectory, 'python'), path.join(buildCacheDir(), 'python'));
    await bundleDockerImages(appDirectory, staging);
    await writeFile(path.join(appDirectory, FRAME_FILE), frame);
    const icon = await windowsIcon(staging);
    const packageOutput = installRebuild ? path.join(staging, 'package') : path.join(root, 'dist/native');
    if (!installRebuild) {
      // Existing behavior for non-installer full builds; the installer mode never kills processes here.
      stopRunning(outFolder);
      await rm(outFolder, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }).catch(error => {
        throw new Error(`The previous app folder could not be removed (${error.code ?? error.message}: ${error.path ?? outFolder}). Close every window or program using it (an Explorer window or terminal inside it counts), then build again.`);
      });
    }
    console.log(`Preparing Electron ${require('electron/package.json').version} for Windows ${arch} (checking cache first)`);
    const [output] = await packageWithElectron({
      dir: appDirectory,
      name: 'My-bot',
      executableName: 'My-bot',
      appVersion: metadata.version,
      electronVersion: require('electron/package.json').version,
      platform: 'win32',
      arch,
      icon,
      win32metadata: { CompanyName: 'My-bot', FileDescription: 'My-bot', ProductName: 'My-bot', InternalName: 'My-bot', OriginalFilename: 'My-bot.exe' },
      appCopyright: 'My-bot',
      afterExtract: [async ({ buildPath }) => {
        console.log('Packaging My-bot for Windows');
        const locales = path.join(buildPath, 'locales');
        for (const file of await readdir(locales)) if (!WINDOWS_LOCALES.has(file)) await rm(path.join(locales, file));
      }],
      // Unpacked: the server spawns Python on bundled scripts and loads native modules by path.
      asar: false,
      out: packageOutput,
      overwrite: true,
      prune: false,
      // The packager's default ignores minus lock files: docker-contexts/runner needs package-lock.json for `npm ci`
      // (the app's own lock file was removed above).
      ignore: file => /(^|\/)(\.git|node_modules\/\.bin|node_gyp_bins)($|\/)|\.o(bj)?$/.test(file),
      quiet: true,
    });
    if (installRebuild) {
      if (path.resolve(path.dirname(output)) !== path.resolve(packageOutput)) throw new Error(`Windows package was built outside its staging folder: ${output}`);
      await replaceWindowsInstall(output, outFolder, { version: metadata.version, frame, python: pythonKey() });
      console.log(`Installed My-bot ${metadata.version} for Windows (${arch})`);
      return outFolder;
    }
    console.log(`My-bot for Windows (${arch}): ${output}\nCopy this folder to the PC and run My-bot.exe. An installer (MSI/NSIS) is not produced.`);
    return output;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * The part of resources/app an in-app update can replace while Electron, node_modules, python/ and images/ stay: the
 * built bundles, the server's assets, the bot images' build contexts, package.json and source.json.
 */
async function writeAppLayer(appDirectory, metadata, dependencies) {
  for (const entry of ['dist/server.js', 'dist/desktop', 'dist/web', 'server/office-form', 'server/hwp-report']) {
    await cp(path.join(root, entry), path.join(appDirectory, entry), { recursive: true, filter: source => !/(^|[\\/])__pycache__$|\.(ts|swift)$/.test(source) });
  }
  for (const required of ['dist/web/index.html', 'dist/web/task-complete.png', 'server/office-form/engine.py', 'server/hwp-report/kist-report.hwpx', 'server/hwp-report/kist-style.json']) await access(path.join(appDirectory, required));
  // Pin the trusted release history, never a path on the builder's PC. A staged build has no .git of its own.
  await cp(path.join(root, 'dist/local-build.json'), path.join(appDirectory, 'dist/local-build.json'));
  const base = releaseBase(option('source-checkout') ?? root);
  await writeFile(path.join(appDirectory, 'source.json'), `${JSON.stringify({ base })}\n`);
  await writeFile(path.join(appDirectory, 'package.json'), `${JSON.stringify({ name: 'my-bot', productName: 'My-bot', version: metadata.version, private: true, type: 'module', main: 'dist/desktop/main.cjs', dependencies }, null, 2)}\n`);
  await writeDockerContexts(appDirectory);
}

/**
 * Everything of the Windows package that is not the app layer: the Electron build and its packaging options (this
 * script), the icon in My-bot.exe, the installed packages and the bundled Python. An update with the same key replaces
 * only the app layer. The app version is not part of it: the app reads it from the layer's package.json (only the
 * exe's file properties keep the version it was packaged with).
 */
async function frameKey(arch, dependencies) {
  // The installed packages as the build stamp records them (lockHash: package-lock.json without the app's own version).
  const { lock } = JSON.parse(await readFile(path.join(root, 'dist/local-build.json'), 'utf8'));
  if (!lock) throw new Error('dist/local-build.json has no lock hash; run npm run build first.');
  const hash = createHash('sha256').update(JSON.stringify([require('electron/package.json').version, arch, dependencies, pythonKey(), lock]));
  for (const file of ['desktop/package.mjs', 'web/public/my-bot.png']) hash.update(await readFile(path.join(root, file)));
  return hash.digest('hex');
}

/**
 * The packager deletes the previous output folder file by file. Windows refuses for files a running program holds (My-bot,
 * its tray, server or crash reporter), which leaves a half-deleted app that no longer starts ("Invalid file descriptor
 * to ICU data"). The build replaces that app, so whatever still runs from the folder (the app, its tray and server, or
 * a copy that failed to start and hangs) is stopped first; a build stops before touching anything if one survives.
 */
function stopRunning(folder) {
  if (process.platform !== 'win32') return;
  const script = [
    '$inside = $env:MYBOT_PACKAGE_OUT.TrimEnd("\\") + "\\"',
    // Path is read once: a process that exits between two reads returns null the second time.
    'function Holders { @(Get-Process | Where-Object { $p = $null; try { $p = $_.Path } catch {}; $p -and $p.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase) }) }',
    '$found = Holders',
    'if ($found.Count) { $found | ForEach-Object { "stopped $($_.ProcessName) ($($_.Id))" }; $found | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }',
    'Holders | ForEach-Object { "left $($_.ProcessName) ($($_.Id))" }',
  ].join('\n');
  let lines;
  try { lines = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, MYBOT_PACKAGE_OUT: folder }, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean); }
  catch { return; } // Without PowerShell the removal below reports a locked file itself.
  const listed = kind => lines.filter(line => line.startsWith(`${kind} `)).map(line => line.slice(kind.length + 1)).join(', ');
  if (listed('stopped')) console.log(`Stopped My-bot running from ${folder}: ${listed('stopped')}`);
  if (listed('left')) throw new Error(`My-bot keeps running from ${folder}: ${listed('left')}. A copy started as administrator can only be stopped from an administrator PowerShell (or restart Windows); then build again.`);
}

/** Downloads cached across builds, outside the repository: the app cache folder of server/files.ts appCacheDir(), /build. */
function buildCacheDir() {
  if (process.env.MYBOT_BUILD_CACHE) return path.resolve(process.env.MYBOT_BUILD_CACHE);
  const app = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Caches', 'My-bot')
    : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'My-bot')
      : path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'my-bot');
  return path.join(app, 'build');
}

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** `url` saved as `file` unless a copy with the pinned SHA-256 is already cached. */
async function cachedDownload(url, file, expected) {
  try { if (await sha256(file) === expected) return file; } catch { /* Not cached yet. */ }
  console.log(`Downloading ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(5 * 60_000) });
  if (!response.ok) throw new Error(`Download failed: ${url} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`Download ${url} has SHA-256 ${actual}, expected ${expected}.`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, bytes);
  await rename(`${file}.part`, file);
  return file;
}

/** Writes zip entries below `destination`; `place` maps an entry name to its relative path (undefined skips it). */
async function extractZip(bytes, destination, place = name => name) {
  const base = path.resolve(destination);
  for (const [name, data] of Object.entries(unzipSync(bytes))) {
    if (name.endsWith('/')) continue;
    const relative = place(name);
    if (relative === undefined) continue;
    const target = path.resolve(base, relative);
    if (name.includes('\\') || !target.startsWith(base + path.sep)) throw new Error(`Unsafe archive entry: ${name}`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }
}

/** PEP 503 name normalization (wheel filenames and requirement lines spell names differently). */
function normalizedName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/** Name, version and compatibility tags of a wheel filename (PEP 427); undefined for other files. */
function wheelTags(file) {
  if (!file.endsWith('.whl')) return undefined;
  const parts = path.basename(file, '.whl').split('-');
  if (parts.length !== 5 && parts.length !== 6) return undefined;
  const [python, abi, platform] = parts.slice(-3).map(tag => tag.split('.'));
  return { name: normalizedName(parts[0]), version: parts[1], python, abi, platform };
}

/** Loadable by the bundled CPython on Windows x64: win_amd64 or any platform; py3, its own cp tag or the stable ABI. */
function windowsCompatible({ python, abi, platform }) {
  const minor = Number(WINDOWS_PYTHON.version.split('.')[1]);
  const cpython = python.some(tag => tag === `cp3${minor}` || (abi.includes('abi3') && /^cp3\d+$/.test(tag) && Number(tag.slice(3)) <= minor));
  const generic = abi.includes('none') && python.some(tag => tag === 'py3' || tag === `py3${minor}`);
  return platform.some(tag => tag === 'win_amd64' || tag === 'any') && (cpython || generic);
}

/** The wheel file in `directory` for a `name==version` requirement line, a Windows-compatible one if several match. */
async function pinnedWheel(directory, requirement) {
  const [, name, version] = /^([\w.-]+)==(\S+)/.exec(requirement);
  const wheels = (await readdir(directory)).filter(file => {
    const tags = wheelTags(file);
    return tags && tags.name === normalizedName(name) && tags.version === version;
  });
  const wheel = wheels.find(file => windowsCompatible(wheelTags(file))) ?? wheels[0];
  return wheel && path.join(directory, wheel);
}

/**
 * The locked wheels for the bundled Python, cached under `cache`: binary wheels via `pip download` for the target
 * interpreter, sdist-only pure packages built once with `pip wheel`. pip runs on the build host's Python
 * (MYBOT_BUILD_PYTHON, else python3); nothing is installed there.
 */
async function windowsWheels(cache) {
  const python = process.env.MYBOT_BUILD_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pip = (args, what) => {
    try { execFileSync(python, ['-m', 'pip', '--disable-pip-version-check', '--no-input', '--quiet', ...args], { stdio: 'inherit' }); }
    catch (error) {
      throw new Error(`${what} failed (${String(error.message).split('\n')[0]}); see the pip output above. Every bundled package needs a CPython ${WINDOWS_PYTHON.version} win_amd64 or pure-Python (none-any) wheel. Set MYBOT_BUILD_PYTHON to a Python with pip if ${python} has none.`);
    }
  };
  const [major, minor] = WINDOWS_PYTHON.version.split('.');
  const downloads = path.join(cache, `wheels-cp${major}${minor}-win_amd64`), built = path.join(cache, 'wheels-built');
  await mkdir(downloads, { recursive: true });
  await mkdir(built, { recursive: true });
  const binaries = path.join(cache, 'wheels.txt'), sources = path.join(cache, 'sdists.txt');
  await writeFile(binaries, `${WINDOWS_WHEELS.join('\n')}\n`);
  await writeFile(sources, `${WINDOWS_SDISTS.join('\n')}\n`);
  // Without --no-deps: a pinned package gaining an unpinned dependency fails --require-hashes instead of shipping broken.
  pip(['download', '--require-hashes', '--only-binary=:all:', '--platform', 'win_amd64', '--python-version', `${major}.${minor}`,
    '--implementation', 'cp', '--abi', `cp${major}${minor}`, '--dest', downloads, '-r', binaries], 'pip download of the win_amd64 wheels');
  const unbuilt = [];
  for (const requirement of WINDOWS_SDISTS) if (!await pinnedWheel(built, requirement)) unbuilt.push(requirement);
  if (unbuilt.length) {
    const names = unbuilt.map(requirement => /^[\w.-]+/.exec(requirement)[0]).join(',');
    pip(['wheel', '--no-deps', '--require-hashes', `--no-binary=${names}`, '--wheel-dir', built, '-r', sources], `pip wheel of ${names}`);
  }
  const wheels = [];
  for (const [directory, requirements] of [[downloads, WINDOWS_WHEELS], [built, WINDOWS_SDISTS]]) {
    for (const requirement of requirements) {
      const wheel = await pinnedWheel(directory, requirement);
      if (!wheel) throw new Error(`No wheel for ${requirement.split(' ')[0]} in ${directory} after pip; the Windows Python cannot be bundled.`);
      if (!windowsCompatible(wheelTags(wheel))) throw new Error(`${path.basename(wheel)} is not a win_amd64 or none-any wheel for CPython ${WINDOWS_PYTHON.version}; the Windows Python cannot be bundled.`);
      wheels.push(wheel);
    }
  }
  return wheels;
}

/**
 * python.org's Windows embeddable CPython in `target` with the locked wheels unpacked into Lib\site-packages (a wheel
 * install without an installer: purelib/platlib data go to site-packages, `data` to the prefix; console-script
 * launchers and headers are not needed). Its ._pth adds site-packages and enables `import site`; a ._pth also keeps
 * PYTHONPATH and user site-packages out (engine.py puts its own folder on sys.path).
 */
/** Identifies the bundled Python's content: the CPython build and every pinned package. */
function pythonKey() {
  return createHash('sha256').update(JSON.stringify([WINDOWS_PYTHON, WINDOWS_WHEELS, WINDOWS_SDISTS, WINDOWS_IMPORTS])).digest('hex');
}

async function bundleWindowsPython(target, cache) {
  const { version, sha256: expected } = WINDOWS_PYTHON;
  console.log(`Preparing Python ${version} and document packages`);
  const zip = `python-${version}-embed-amd64.zip`;
  await extractZip(await readFile(await cachedDownload(`https://www.python.org/ftp/python/${version}/${zip}`, path.join(cache, zip), expected)), target);
  const stem = `python${version.split('.').slice(0, 2).join('')}`;
  try { await access(path.join(target, `${stem}._pth`)); } catch { throw new Error(`${zip} has no ${stem}._pth; the embeddable layout changed.`); }
  await writeFile(path.join(target, `${stem}._pth`), [`${stem}.zip`, '.', 'Lib\\site-packages', 'import site', ''].join('\r\n'));
  const sitePackages = path.join('Lib', 'site-packages');
  for (const wheel of await windowsWheels(cache)) {
    await extractZip(await readFile(wheel), target, name => {
      const data = /^[^/]+\.data\/([^/]+)\/(.+)$/.exec(name);
      if (!data) return path.join(sitePackages, name);
      if (data[1] === 'purelib' || data[1] === 'platlib') return path.join(sitePackages, data[2]);
      return data[1] === 'data' ? data[2] : undefined;
    });
  }
  const installed = new Set(await readdir(path.join(target, sitePackages)));
  const missing = [];
  for (const name of WINDOWS_IMPORTS) {
    if (installed.has(`${name}.py`)) continue;
    try { if ((await stat(path.join(target, sitePackages, name, '__init__.py'))).isFile()) continue; } catch { /* Reported below. */ }
    missing.push(name);
  }
  if (missing.length) throw new Error(`The bundled Python lacks ${missing.join(', ')} in site-packages.`);
  await writeFile(path.join(target, PYTHON_KEY_FILE), pythonKey());
}

/**
 * resources/app/docker-contexts/<name>: the image's Dockerfile at the context root plus exactly the repository files
 * its COPY instructions name, at their repository paths (`docker build -t <tag> <context>` on the PC).
 */
async function writeDockerContexts(appDirectory) {
  for (const { name } of DOCKER_IMAGES) {
    const dockerfile = await readFile(path.join(root, name, 'Dockerfile'), 'utf8');
    const context = path.join(appDirectory, 'docker-contexts', name);
    await mkdir(context, { recursive: true });
    await writeFile(path.join(context, 'Dockerfile'), dockerfile);
    for (const source of dockerCopySources(dockerfile)) await cp(path.join(root, source), path.join(context, source), { recursive: true });
  }
}

/**
 * With --with-images, resources/app/images/<repository>-v<image version>.tar.gz: the linux/amd64 image built from its
 * docker-contexts/ folder, as a gzipped `docker save` archive keeping its tag (`docker load -i`).
 */
async function bundleDockerImages(appDirectory, staging) {
  if (!withImages) return;
  for (const { name, tag } of DOCKER_IMAGES) {
    const dockerfile = await readFile(path.join(root, name, 'Dockerfile'), 'utf8');
    const context = path.join(appDirectory, 'docker-contexts', name);
    const archive = path.join(staging, `${name}.tar`);
    try {
      execFileSync('docker', ['buildx', 'build', '--platform', 'linux/amd64', '--build-arg', 'AGENT_DESK_APT_MIRROR', '--tag', tag, '--output', `type=docker,dest=${archive}`, context], { stdio: 'inherit' });
    } catch (error) {
      throw new Error(`docker buildx build of ${tag} for linux/amd64 failed (${String(error.message).split('\n')[0]}); --with-images needs Docker with buildx and linux/amd64 emulation.`);
    }
    const images = path.join(appDirectory, 'images');
    await mkdir(images, { recursive: true });
    // The name carries the image version (server/setup.ts imageArchiveName), so an app only loads an archive of its own version.
    const version = /^LABEL my-bot\.image-version="([^"]+)"$/m.exec(dockerfile)?.[1];
    if (!version) throw new Error(`${name}/Dockerfile has no my-bot.image-version LABEL.`);
    await pipeline(createReadStream(archive), createGzip(), createWriteStream(path.join(images, `${tag.split(':')[0]}-v${version}.tar.gz`)));
    await rm(archive);
  }
}

/** Build-context sources of a Dockerfile's COPY/ADD instructions (not stage copies), relative to the repository root. */
function dockerCopySources(dockerfile) {
  return dockerfile.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(?:COPY|ADD)\s+(.+)$/i.exec(line);
    if (!match) return [];
    const words = match[1].trim().split(/\s+/);
    if (words.some(word => /^--from=/i.test(word))) return [];
    const sources = words.filter(word => !word.startsWith('--')).slice(0, -1);
    for (const source of sources) {
      if (/[*?[\]]|^\/|^[a-z]+:|(^|\/)\.\.(\/|$)/i.test(source)) throw new Error(`Dockerfile source ${source} cannot be copied into the package's build context; name repository files explicitly.`);
    }
    return sources;
  });
}

/**
 * Root dependencies the server bundle imports (esbuild --packages=external). A static import of a package missing
 * from `dependencies` fails the build; dynamic imports of devDependencies (vite in dev mode) are left out.
 */
function serverDependencies(source, metadata) {
  const builtins = new Set(builtinModules);
  const result = {};
  const specifier = '([@\\w][\\w@./-]*)';
  // esbuild prints static imports one per line; dynamic and createRequire loads may appear anywhere.
  const patterns = [
    [new RegExp(`^import\\s[^;\\n]*?\\bfrom\\s*"${specifier}";?$`, 'gm'), true],
    [new RegExp(`^import\\s*"${specifier}";?$`, 'gm'), true],
    [new RegExp(`\\bimport\\(\\s*"${specifier}"\\s*\\)`, 'g'), false],
    [new RegExp(`\\brequire\\(\\s*"${specifier}"\\s*\\)`, 'g'), false],
    [new RegExp(`\\(import\\.meta\\.url\\)\\(\\s*"${specifier}"\\s*\\)`, 'g'), false],
    // import.meta.resolve locates a package's files without loading it (server/auth.ts: the SDK-shipped login CLIs).
    [new RegExp(`\\bimport\\.meta\\.resolve\\(\\s*"${specifier}"\\s*\\)`, 'g'), false],
  ];
  for (const [pattern, required] of patterns) {
    for (const [, imported] of source.matchAll(pattern)) {
      if (imported.startsWith('.') || imported.startsWith('node:') || builtins.has(imported)) continue;
      const name = imported.split('/').slice(0, imported.startsWith('@') ? 2 : 1).join('/');
      if (metadata.dependencies[name]) result[name] = metadata.dependencies[name];
      else if (required) throw new Error(`dist/server.js imports ${name}, which is not a production dependency in package.json.`);
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

/** A PNG-entry .ico of web/public/my-bot.png, resized by Electron's nativeImage so any build host can produce it. */
async function windowsIcon(staging) {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const script = path.join(staging, 'icon-sizes.cjs');
  await writeFile(script, [
    "const { app, nativeImage } = require('electron');",
    "const { writeFileSync } = require('node:fs');",
    'app.whenReady().then(() => {',
    `  const image = nativeImage.createFromPath(${JSON.stringify(path.join(root, 'web/public/my-bot.png'))});`,
    "  if (image.isEmpty()) { console.error('web/public/my-bot.png could not be decoded.'); app.exit(1); return; }",
    `  for (const size of ${JSON.stringify(sizes)}) writeFileSync(${JSON.stringify(staging)} + '/icon-' + size + '.png', image.resize({ width: size, height: size, quality: 'best' }).toPNG());`,
    '  app.exit(0);',
    '});',
    '',
  ].join('\n'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(require('electron'), [script], { env, stdio: 'inherit' });
  const images = [];
  for (const size of sizes) images.push({ size, png: await readFile(path.join(staging, `icon-${size}.png`)) });
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(size % 256, entry);
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  const icon = path.join(staging, 'my-bot.ico');
  await writeFile(icon, Buffer.concat([header, ...images.map(image => image.png)]));
  return icon;
}
