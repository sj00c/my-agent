import test from 'node:test';
import assert from 'node:assert/strict';
import { findWindowsExecutable, quoteWindowsArgument, windowsEnvironmentBlock, windowsLaunch, windowsLoginEnvironment } from './windows-process.js';

/** Reference CommandLineToArgvW / MSVC parser for the arguments after argv[0]. */
function parseArguments(line: string): string[] {
  const args: string[] = [];
  let current = '', quoted = false, started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '\\') {
      let slashes = 0;
      while (line[index] === '\\') { slashes++; index++; }
      if (line[index] === '"') {
        current += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) current += '"'; else { quoted = !quoted; }
      } else { current += '\\'.repeat(slashes); index--; }
      started = true;
    } else if (char === '"') {
      if (quoted && line[index + 1] === '"') { current += '"'; index++; } else quoted = !quoted;
      started = true;
    } else if (!quoted && (char === ' ' || char === '\t')) {
      if (started) { args.push(current); current = ''; started = false; }
    } else { current += char; started = true; }
  }
  if (started) args.push(current);
  return args;
}

test('arguments survive Windows command-line quoting, including Korean paths and embedded quotes', () => {
  const samples = ['plain', '', 'two words', 'cli_auth_credentials_store="file"', 'C:\\Program Files\\', 'C:\\Users\\홍 길동\\.local\\bin\\claude.exe',
    'trailing\\\\', 'a\\"b', '"', '\\\\server\\share dir\\', 'tab\there'];
  for (const sample of samples) assert.deepEqual(parseArguments(quoteWindowsArgument(sample)), [sample], sample);
  assert.equal(quoteWindowsArgument('setup-token'), 'setup-token');
  assert.equal(quoteWindowsArgument('cli_auth_credentials_store="file"'), '"cli_auth_credentials_store=\\"file\\""');
});

test('native executables start directly; npm batch shims run through cmd.exe', () => {
  const exe = windowsLaunch('C:\\Users\\홍 길동\\.local\\bin\\claude.exe', ['setup-token'], {});
  assert.deepEqual(exe, { application: 'C:\\Users\\홍 길동\\.local\\bin\\claude.exe', args: ['setup-token'], verbatim: false, commandLine: '"C:\\Users\\홍 길동\\.local\\bin\\claude.exe" setup-token' });
  const cmd = windowsLaunch('C:\\Users\\kim\\AppData\\Roaming\\npm\\codex.cmd', ['-c', 'cli_auth_credentials_store="file"', 'login'], { ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' });
  assert.equal(cmd.application, 'C:\\WINDOWS\\system32\\cmd.exe');
  assert.equal(cmd.verbatim, true);
  assert.deepEqual(cmd.args, ['/d', '/s', '/c', '"C:\\Users\\kim\\AppData\\Roaming\\npm\\codex.cmd -c "cli_auth_credentials_store=\\"file\\"" login"']);
  assert.equal(cmd.commandLine, `C:\\WINDOWS\\system32\\cmd.exe ${cmd.args.join(' ')}`);
  // cmd /s /c strips only the outer quotes; the batch file then receives MSVC-quoted arguments.
  const inner = cmd.args[3]!.slice(1, -1);
  assert.deepEqual(parseArguments(inner), ['C:\\Users\\kim\\AppData\\Roaming\\npm\\codex.cmd', '-c', 'cli_auth_credentials_store="file"', 'login']);
  assert.equal(windowsLaunch('x.BAT', [], { SystemRoot: 'D:\\Win' }).application, 'D:\\Win\\System32\\cmd.exe');
});

test('executable lookup honours PATH and PATHEXT order, skips extensionless shims and knows installer folders', () => {
  const files = new Set(['C:\\npm\\claude', 'C:\\npm\\claude.cmd', 'C:\\tools\\codex.exe', 'C:\\Users\\kim\\.local\\bin\\claude.exe', 'C:\\Users\\kim\\AppData\\Roaming\\npm\\codex.cmd']);
  const isFile = (file: string) => files.has(file);
  const env = { Path: '"C:\\npm";relative;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\kim', APPDATA: 'C:\\Users\\kim\\AppData\\Roaming' };
  assert.equal(findWindowsExecutable('claude', env, isFile), 'C:\\npm\\claude.cmd');
  assert.equal(findWindowsExecutable('codex', env, isFile), 'C:\\tools\\codex.exe');
  assert.equal(findWindowsExecutable('claude', { ...env, Path: '' }, isFile), 'C:\\Users\\kim\\.local\\bin\\claude.exe');
  assert.equal(findWindowsExecutable('codex', { ...env, Path: '' }, isFile), 'C:\\Users\\kim\\AppData\\Roaming\\npm\\codex.cmd');
  assert.equal(findWindowsExecutable('missing', env, isFile), undefined);
  const winget = 'C:\\Users\\kim\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe';
  assert.equal(findWindowsExecutable('claude', { Path: '', LOCALAPPDATA: 'C:\\Users\\kim\\AppData\\Local' }, file => file === winget), winget);
});

test('login environment keeps Windows system variables only', () => {
  const env = windowsLoginEnvironment({
    Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\홍길동', APPDATA: 'C:\\A', ComSpec: 'C:\\Windows\\cmd.exe',
    ANTHROPIC_API_KEY: 'sk-ant-api', OPENAI_API_KEY: 'sk-openai', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://proxy', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
  }, { CLAUDE_CONFIG_DIR: 'C:\\data\\auth\\attempt' });
  assert.deepEqual(env, { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe', USERPROFILE: 'C:\\Users\\홍길동', APPDATA: 'C:\\A', PATH: 'C:\\Windows', CLAUDE_CONFIG_DIR: 'C:\\data\\auth\\attempt' });
});

test('environment blocks are sorted case-insensitively and double-NUL terminated UTF-16', () => {
  const block = windowsEnvironmentBlock({ b: '2', A: '한글', 'bad=key': 'x', c: 'x\0y' });
  assert.equal(block.toString('utf16le'), 'A=한글\0b=2\0c=xy\0\0');
});
