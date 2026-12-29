// Runs before npm ci. Use only Node built-ins and the same fingerprints as the app updater.
import { readFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fingerprint, lockHash } from '../server/build-fingerprint.ts';

const root = process.cwd();
const install = path.join(root, 'dist/native/My-bot-win32-x64');
const app = path.join(install, 'resources/app');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const stamp = dir => json(path.join(dir, 'dist/local-build.json')).catch(() => null);

async function current(lock) {
  const saved = await stamp(app);
  if (!saved || saved.lock !== lock || !saved.source || !saved.build) return false;
  const metadata = await json(path.join(app, 'package.json'));
  if (metadata.version !== (await json('package.json')).version || metadata.main !== 'dist/desktop/main.cjs') return false;
  const { base } = await json(path.join(app, 'source.json'));
  if (!/^[a-f0-9]{40}$/.test(base)) return false;
  for (const file of ['My-bot.exe', 'icudtl.dat', 'resources.pak', 'resources/app/frame.sha256',
    'resources/app/python/python.exe', 'resources/app/python/my-bot-python.sha256',
    'resources/app/docker-contexts/runner/Dockerfile', 'resources/app/docker-contexts/computer/Dockerfile',
    'resources/app/server/office-form/engine.py', 'resources/app/server/hwp-report/kist-report.hwpx',
    'resources/app/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe',
    'resources/app/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe']) {
    const info = await lstat(path.join(install, file));
    if (!info.isFile() || !info.size) return false;
  }
  for (const dependency of Object.keys(metadata.dependencies)) {
    if (!(await lstat(path.join(app, 'node_modules', dependency, 'package.json'))).isFile()) return false;
  }
  return saved.source === await fingerprint(root, false) && saved.build === await fingerprint(app, true);
}

const lock = await lockHash(root);
if (await current(lock).catch(() => false)) console.log('current');
else if ((await stamp(root))?.lock === lock && (await lstat('node_modules').catch(() => null))?.isDirectory()) console.log('check-packages');
else console.log('install');
