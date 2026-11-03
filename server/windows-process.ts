import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import koffi from 'koffi';

/**
 * Windows-only process helpers for the official provider CLIs: PATH/PATHEXT lookup, command-line quoting, a minimal
 * environment, tree termination, and a ConPTY pseudo console (kernel32 via koffi). `claude setup-token` renders
 * nothing without a terminal, so on Windows it runs inside a pseudo console exactly like `/usr/bin/script` on macOS.
 */

/** Variables Windows programs need to start, resolve the profile and reach the network. Secrets are never copied. */
const WINDOWS_BASE_ENV = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN',
  'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'CLAUDE_CODE_GIT_BASH_PATH',
];

export function windowsLoginEnvironment(source: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  const lookup = new Map(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]));
  for (const key of [...WINDOWS_BASE_ENV, 'PATH']) {
    const value = lookup.get(key.toUpperCase());
    if (value) env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * PATH search with PATHEXT, plus the official installers' default folders (Start-menu apps may miss user PATH edits,
 * and a server started before a WinGet install never sees the PATH entry WinGet adds for its Links folder).
 */
export function findWindowsExecutable(name: string, env: NodeJS.ProcessEnv, isFile: (file: string) => boolean = file => {
  try { return statSync(file).isFile(); } catch { return false; }
}): string | undefined {
  const lookup = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  // Extensionless npm shims are POSIX shell scripts; only PATHEXT launchers can be started.
  const extensions = (lookup.get('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim().toLowerCase()).filter(ext => /^\.[a-z0-9]+$/.test(ext));
  const profile = lookup.get('USERPROFILE'), appData = lookup.get('APPDATA'), localAppData = lookup.get('LOCALAPPDATA');
  const directories = [
    ...(lookup.get('PATH') || '').split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')),
    ...(profile ? [path.win32.join(profile, '.local', 'bin')] : []),
    ...(appData ? [path.win32.join(appData, 'npm')] : []),
    ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links')] : []),
  ];
  for (const directory of directories) {
    if (!directory || !path.win32.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.win32.join(directory, name + extension);
      if (isFile(candidate)) return candidate;
    }
  }
}

/** One argument quoted for CommandLineToArgvW / the MSVC runtime. */
export function quoteWindowsArgument(value: string): string {
  if (value && !/[\s"]/.test(value)) return value;
  let quoted = '"';
  for (let index = 0; index < value.length; index++) {
    let slashes = 0;
    while (value[index] === '\\') { slashes++; index++; }
    if (index === value.length) { quoted += '\\'.repeat(slashes * 2); break; }
    quoted += value[index] === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${value[index]}`;
  }
  return `${quoted}"`;
}

export interface WindowsLaunch {
  application: string;
  /** For child_process.spawn; `verbatim` maps to windowsVerbatimArguments. */
  args: string[];
  verbatim: boolean;
  /** For CreateProcessW. */
  commandLine: string;
}

/**
 * How to start `file`. Batch launchers (npm's `claude.cmd`/`codex.cmd`) need cmd.exe; their arguments are fixed by
 * this app and contain no cmd metacharacters, so only the MSVC quoting rules apply.
 */
export function windowsLaunch(file: string, args: string[], env: NodeJS.ProcessEnv): WindowsLaunch {
  const line = [file, ...args].map(quoteWindowsArgument).join(' ');
  if (!/\.(cmd|bat)$/i.test(file)) return { application: file, args, verbatim: false, commandLine: line };
  const lookup = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  const comspec = lookup.get('COMSPEC') || path.win32.join(lookup.get('SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe');
  const shellArgs = ['/d', '/s', '/c', `"${line}"`];
  return { application: comspec, args: shellArgs, verbatim: true, commandLine: [quoteWindowsArgument(comspec), ...shellArgs].join(' ') };
}

/** CREATE_UNICODE_ENVIRONMENT block: sorted case-insensitively, NUL-separated, double-NUL terminated. */
export function windowsEnvironmentBlock(env: Record<string, string>): Buffer {
  const entries = Object.entries(env).filter(([key]) => key && !key.includes('=') && !key.includes('\0'))
    .sort(([a], [b]) => a.toUpperCase() < b.toUpperCase() ? -1 : a.toUpperCase() > b.toUpperCase() ? 1 : 0);
  return Buffer.from(`${entries.map(([key, value]) => `${key}=${value.replaceAll('\0', '')}\0`).join('')}\0`, 'utf16le');
}

/** Ends the process and every descendant (`taskkill /T /F`); resolves even when the tree already exited. */
export function killWindowsTree(pid: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve());
  return promise;
}

export interface PseudoConsole {
  readonly pid: number;
  /** Process exit code, after the console closed and its final output was delivered. */
  readonly exit: Promise<number | null>;
  readonly running: boolean;
  write(text: string): void;
  terminate(): void;
}

const COORD = koffi.struct({ X: 'int16_t', Y: 'int16_t' });
const STARTUPINFOW = koffi.struct({
  cb: 'uint32_t', lpReserved: 'void *', lpDesktop: 'void *', lpTitle: 'void *', dwX: 'uint32_t', dwY: 'uint32_t',
  dwXSize: 'uint32_t', dwYSize: 'uint32_t', dwXCountChars: 'uint32_t', dwYCountChars: 'uint32_t', dwFillAttribute: 'uint32_t',
  dwFlags: 'uint32_t', wShowWindow: 'uint16_t', cbReserved2: 'uint16_t', lpReserved2: 'void *', hStdInput: 'void *',
  hStdOutput: 'void *', hStdError: 'void *',
});
/** STARTUPINFOEXW: 112 bytes on 64-bit Windows. */
export const STARTUPINFOEXW = koffi.struct({ StartupInfo: STARTUPINFOW, lpAttributeList: 'void *' });
const PROCESS_INFORMATION = koffi.struct({ hProcess: 'void *', hThread: 'void *', dwProcessId: 'uint32_t', dwThreadId: 'uint32_t' });

const STILL_ACTIVE = 259;
const STARTF_USESTDHANDLES = 0x100;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000, CREATE_UNICODE_ENVIRONMENT = 0x400;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x20016;

type Native = ReturnType<typeof bindKernel32>;
function bindKernel32() {
  const kernel32 = koffi.load('kernel32.dll');
  const handleOut = koffi.out(koffi.pointer('void *'));
  const u32Out = koffi.out(koffi.pointer('uint32_t'));
  return {
    GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
    CreatePipe: kernel32.func('__stdcall', 'CreatePipe', 'int', [handleOut, handleOut, 'void *', 'uint32_t']),
    CreatePseudoConsole: kernel32.func('__stdcall', 'CreatePseudoConsole', 'int32_t', [COORD, 'void *', 'void *', 'uint32_t', handleOut]),
    ClosePseudoConsole: kernel32.func('__stdcall', 'ClosePseudoConsole', 'void', ['void *']),
    InitializeProcThreadAttributeList: kernel32.func('__stdcall', 'InitializeProcThreadAttributeList', 'int', ['void *', 'uint32_t', 'uint32_t', koffi.inout(koffi.pointer('size_t'))]),
    UpdateProcThreadAttribute: kernel32.func('__stdcall', 'UpdateProcThreadAttribute', 'int', ['void *', 'uint32_t', 'uintptr_t', 'void *', 'size_t', 'void *', 'void *']),
    DeleteProcThreadAttributeList: kernel32.func('__stdcall', 'DeleteProcThreadAttributeList', 'void', ['void *']),
    CreateProcessW: kernel32.func('__stdcall', 'CreateProcessW', 'int', ['str16', 'void *', 'void *', 'void *', 'int', 'uint32_t', 'void *', 'str16', koffi.pointer(STARTUPINFOEXW), koffi.out(koffi.pointer(PROCESS_INFORMATION))]),
    PeekNamedPipe: kernel32.func('__stdcall', 'PeekNamedPipe', 'int', ['void *', 'void *', 'uint32_t', 'void *', u32Out, 'void *']),
    ReadFile: kernel32.func('__stdcall', 'ReadFile', 'int', ['void *', 'void *', 'uint32_t', u32Out, 'void *']),
    WriteFile: kernel32.func('__stdcall', 'WriteFile', 'int', ['void *', 'void *', 'uint32_t', u32Out, 'void *']),
    GetExitCodeProcess: kernel32.func('__stdcall', 'GetExitCodeProcess', 'int', ['void *', u32Out]),
    TerminateProcess: kernel32.func('__stdcall', 'TerminateProcess', 'int', ['void *', 'uint32_t']),
    CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['void *']),
  };
}
let native: Native | undefined;

/**
 * Starts `application` with `commandLine` attached to a new pseudo console. Output is polled with PeekNamedPipe so no
 * libuv worker thread blocks on ReadFile; ClosePseudoConsole runs asynchronously while output keeps draining, which
 * avoids the documented hang when the console flushes into a full pipe.
 */
export function spawnPseudoConsole(application: string, commandLine: string, options: { cwd: string; env: Record<string, string>; cols: number; rows: number; onData(text: string): void }): PseudoConsole {
  if (process.platform !== 'win32') throw new Error('Pseudo consoles exist only on Windows.');
  const k = native ??= bindKernel32();
  const handles: unknown[] = [];
  const close = (handle: unknown) => { if (handle) k.CloseHandle(handle); };
  const inRead: unknown[] = [null], inWrite: unknown[] = [null], outRead: unknown[] = [null], outWrite: unknown[] = [null];
  const pseudoConsole: unknown[] = [null];
  let attributes: unknown;
  let started = false, listReady = false;
  try {
    // A large output pipe keeps the console from blocking between polls.
    if (!k.CreatePipe(inRead, inWrite, null, 0) || !k.CreatePipe(outRead, outWrite, null, 1024 * 1024)) throw new Error(`CreatePipe failed (${k.GetLastError()})`);
    handles.push(inRead[0], inWrite[0], outRead[0], outWrite[0]);
    const result = k.CreatePseudoConsole({ X: options.cols, Y: options.rows }, inRead[0], outWrite[0], 0, pseudoConsole) as number;
    if (result !== 0) throw new Error(`CreatePseudoConsole failed (0x${(result >>> 0).toString(16)})`);
    // The console owns duplicates of its pipe ends.
    close(inRead[0]); close(outWrite[0]); handles.splice(0, handles.length, inWrite[0], outRead[0]);
    const size = [0];
    k.InitializeProcThreadAttributeList(null, 1, 0, size);
    attributes = koffi.alloc('uint8_t', size[0]!);
    if (!k.InitializeProcThreadAttributeList(attributes, 1, 0, size)) throw new Error(`InitializeProcThreadAttributeList failed (${k.GetLastError()})`);
    listReady = true;
    if (!k.UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pseudoConsole[0], 8, null, null)) throw new Error(`UpdateProcThreadAttribute failed (${k.GetLastError()})`);
    const information: Record<string, unknown> = {};
    // STARTF_USESTDHANDLES with null handles stops the child from using this server's redirected stdio instead of the console.
    const startup = {
      StartupInfo: { cb: koffi.sizeof(STARTUPINFOEXW), lpReserved: null, lpDesktop: null, lpTitle: null, dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, dwXCountChars: 0, dwYCountChars: 0, dwFillAttribute: 0, dwFlags: STARTF_USESTDHANDLES, wShowWindow: 0, cbReserved2: 0, lpReserved2: null, hStdInput: null, hStdOutput: null, hStdError: null },
      lpAttributeList: attributes,
    };
    const created = k.CreateProcessW(application, Buffer.from(`${commandLine}\0`, 'utf16le'), null, null, 0, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
      windowsEnvironmentBlock(options.env), options.cwd, startup, information);
    if (!created) throw new Error(`CreateProcessW failed (${k.GetLastError()})`);
    close(information.hThread);
    started = true;
    return attach(k, information.hProcess, information.dwProcessId as number, pseudoConsole[0], inWrite[0], outRead[0], options.onData);
  } finally {
    if (attributes) {
      if (listReady) k.DeleteProcThreadAttributeList(attributes);
      koffi.free(attributes);
    }
    if (!started) {
      if (pseudoConsole[0]) k.ClosePseudoConsole(pseudoConsole[0]);
      for (const handle of handles) close(handle);
    }
  }
}

function attach(k: Native, processHandle: unknown, pid: number, pseudoConsole: unknown, input: unknown, output: unknown, onData: (text: string) => void): PseudoConsole {
  const decoder = new TextDecoder('utf-8');
  const buffer = Buffer.alloc(65536);
  const exit = Promise.withResolvers<number | null>();
  let code: number | null | undefined, closing = false, finished = false;
  const drain = () => {
    for (;;) {
      const available = [0], read = [0];
      if (!k.PeekNamedPipe(output, null, 0, null, available, null) || !available[0]) return;
      if (!k.ReadFile(output, buffer, Math.min(available[0], buffer.length), read, null) || !read[0]) return;
      onData(decoder.decode(buffer.subarray(0, read[0]), { stream: true }));
    }
  };
  const poll = setInterval(() => {
    if (finished) return;
    drain();
    if (closing) return;
    const status = [0];
    const exited = k.GetExitCodeProcess(processHandle, status);
    if (exited && status[0] === STILL_ACTIVE) return;
    code = exited ? status[0]! : null;
    closing = true;
    // Closing the console flushes its last frame and breaks the output pipe.
    k.ClosePseudoConsole.async(pseudoConsole, () => {
      drain();
      const tail = decoder.decode();
      if (tail) onData(tail);
      finished = true;
      clearInterval(poll);
      for (const handle of [input, output, processHandle]) k.CloseHandle(handle);
      exit.resolve(code ?? null);
    });
  }, 50);
  return {
    pid, exit: exit.promise,
    get running() { return !closing; },
    write(text) {
      if (closing) return;
      const bytes = Buffer.from(text, 'utf8'), written = [0];
      k.WriteFile(input, bytes, bytes.length, written, null);
    },
    terminate() { if (!closing) k.TerminateProcess(processHandle, 1); },
  };
}
