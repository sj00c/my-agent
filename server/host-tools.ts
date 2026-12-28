import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool, type PreparedCall, type ToolContext, type ToolResult } from './feature-context.js';
import { hostCommandModes, type HostCommandPolicy } from '../shared/host-command.js';
import { SANDBOX_EXEC, approvedSandbox, credentialHomePaths, isSecretFileName, sandboxArgs, sandboxAvailable, sandboxFailureNote, type SandboxLevel } from './host-sandbox.js';
import { hostSettings, normalizeWorkFolders, saveHostSettings } from './host-policy.js';
import { resolveSecret, redactSecrets, redactTokenPatterns } from './secrets.js';
import { copyWorkspaceFileAtomic, readWorkspaceFile } from './files.js';
import { taskRegistry } from './tasks.js';
import { isLocalUpdateBusy } from './preferences.js';
import { isReadOnlyInput, isReadOnlyInputRelative } from './workspace-files.js';

const inputTransferRefusal = 'in/ holds read-only copies of received files; host_transfer cannot copy into it. Copy into another workspace folder instead.';
const cabinetRefusal = '서류함과 My-bot 데이터 폴더는 앱만 씁니다. 서류함 파일은 deliverable:<id> 참조로 쓰세요.';

const transferLimit = 100 * 1024 * 1024;
const activeHosts = new WeakMap<FeatureContext, Map<AbortController, string>>();
export function isHostBusy(context: FeatureContext, sessionId: string): boolean {
  for (const id of activeHosts.get(context)?.values() || []) if (id === sessionId) return true;
  return false;
}

const text = (value: unknown, name: string, max = 8192): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new FeatureError(400, `Invalid ${name}.`);
  return value;
};
const integer = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = value === undefined ? fallback : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new FeatureError(400, `Limit must be an integer between ${min} and ${max}.`);
  return n;
};
const inside = (root: string, value: string): boolean => value.startsWith(`${root}${path.sep}`);
const scrub = (value: string, secrets: readonly string[] = []): string => redactTokenPatterns(redactSecrets(value, secrets));

export function installHostTools(context: FeatureContext): FeatureService {
  const controllers = new Map<AbortController, string>();
  const pending = new Set<Promise<void>>();
  let closing = false;
  /** A resolved host path inside the 서류함 or the My-bot data folder (both resolved through symlinks, e.g. ~/Documents in iCloud). */
  const appOwned = async (target: string): Promise<boolean> => {
    for (const root of [context.store.root, context.store.cabinetRoot]) {
      const real = await realpath(root).catch(() => path.resolve(root));
      if (target === real || inside(real, target)) return true;
    }
    return false;
  };
  activeHosts.set(context, controllers);
  const db = context.store.db;
  const appRoots = () => [context.store.root, context.store.cabinetRoot];
  const hostPolicy = (sessionId: string): HostCommandPolicy => ({ ...hostSettings(db, sessionId), sandboxAvailable: sandboxAvailable() });
  context.app.get('/api/host/:sessionId/policy', route((req, res) => {
    requireSession(context, req.params.sessionId);
    res.json(hostPolicy(req.params.sessionId));
  }));
  context.app.put('/api/host/:sessionId/policy', route(async (req, res) => {
    const sessionId = req.params.sessionId;
    requireSession(context, sessionId);
    const current = hostSettings(db, sessionId);
    const mode = req.body?.mode ?? current.mode;
    if (!hostCommandModes.includes(mode)) throw new FeatureError(400, 'mode must be ask, sandbox or full.');
    const folders = req.body?.folders === undefined ? current.folders : await normalizeWorkFolders(req.body.folders, appRoots());
    requireSession(context, sessionId);
    saveHostSettings(db, sessionId, { mode, folders });
    context.changed('approvals', sessionId);
    res.json(hostPolicy(sessionId));
  }));
  /**
   * Decides before review how a model's host_command call runs; the card and execute() see the result, a model-supplied
   * `sandbox` or `caution` is replaced. Without a cwd the command runs in the bot's first work folder. Sandbox mode runs
   * `workspace-write`, full mode `read-protect` (credentials unreadable either way). A command with a caution runs `read-protect`,
   * or without a sandbox when it needs what the profile blocks (push, publish, upload, keys, Apple events), as do stored
   * secrets, `outsideSandbox` and computers without a sandbox (not macOS). All of these run without asking; a person decides
   * (`approvedSandbox`) only deleting commands (rm, find -delete, discarding git changes, force push, disk erase) and every call
   * in ask mode. The bridge still asks in mail turns and turns carrying outside data; those approved runs keep the sandbox
   * shown on the card.
   */
  const prepareCommand = (raw: Record<string, unknown>, scope: ToolContext): PreparedCall => {
    const { mode, folders } = hostSettings(db, scope.sessionId);
    const secretEnv = raw.secretEnv !== undefined && raw.secretEnv !== null && (typeof raw.secretEnv !== 'object' || Object.keys(raw.secretEnv).length > 0);
    const { level, cautions, requireHuman } = approvedSandbox(typeof raw.command === 'string' ? raw.command : '', { mode, secretEnv, outsideSandbox: raw.outsideSandbox === true, available: sandboxAvailable() });
    const caution = cautions.length ? cautions.join(' · ') : undefined;
    const { sandbox: _sandbox, caution: _caution, ...rest } = raw;
    const cwd = rest.cwd === undefined || rest.cwd === '' ? folders[0] : rest.cwd;
    if (cwd === undefined) throw new FeatureError(400, 'No cwd was given and this bot has no work folder. Pass an absolute cwd, or ask the user to set a work folder for this bot (봇 설정 › 지식 › 참고 자료 › 연결된 폴더).');
    const input = { ...rest, cwd, sandbox: level ?? 'none', ...(caution ? { caution } : {}) };
    if (requireHuman) return { input, requireHuman: true };
    return { input, hostAutonomous: level === 'workspace-write' ? 'sandbox' : 'full' };
  };
  const isCredentialFile = (hostPath: string): boolean => {
    // A symlink must not hide a credential file: check the real path too.
    const real = (() => { try { return realpathSync(hostPath); } catch { return hostPath; } })();
    const home = (() => { try { return realpathSync(homedir()); } catch { return homedir(); } })();
    const roots = [...credentialHomePaths(homedir()), ...credentialHomePaths(home)];
    return [path.resolve(hostPath), real].some(file => isSecretFileName(path.basename(file)) || roots.some(root => file === root || file.startsWith(root + path.sep)));
  };
  /** A file copy between this computer and the workspace runs without asking; replacing a file that is already on this computer asks, ask mode asks every time, and so does reading a credential, .env or key file. */
  const prepareTransfer = (raw: Record<string, unknown>, scope: ToolContext): PreparedCall => {
    const replacesHostFile = raw.direction === 'from-workspace' && raw.overwrite === true && typeof raw.hostPath === 'string' && path.isAbsolute(raw.hostPath) && existsSync(raw.hostPath);
    // The UI promises credential, .env and key files are never readable without a decision, and a copy into the workspace is a read of the host file.
    const readsSecret = raw.direction === 'to-workspace' && typeof raw.hostPath === 'string' && path.isAbsolute(raw.hostPath) && isCredentialFile(raw.hostPath);
    return hostSettings(db, scope.sessionId).mode === 'ask' || replacesHostFile || readsSecret ? { input: raw, requireHuman: true } : { input: raw, hostAutonomous: 'full' };
  };
  const beforeDelete = async (sessionId: string) => { for (const [controller, id] of controllers) if (id === sessionId) controller.abort(); };
  context.beforeDeleteSession.add(beforeDelete);
  function commandInput(raw: Record<string, unknown>) {
    if (process.platform === 'win32') throw new FeatureError(501, 'host_command runs /bin/sh and is available on macOS and Linux only. On Windows use host_transfer or workspace tools.');
    const cwd = text(raw.cwd, 'absolute working directory', 4096);
    if (!path.isAbsolute(cwd)) throw new FeatureError(400, 'Working directory must be absolute.');
    const secretEnv: Record<string, string> = {};
    if (raw.secretEnv !== undefined) {
      if (!raw.secretEnv || typeof raw.secretEnv !== 'object' || Array.isArray(raw.secretEnv) || Object.keys(raw.secretEnv).length > 30) throw new FeatureError(400, 'Invalid secret environment mapping.');
      for (const [name, id] of Object.entries(raw.secretEnv)) {
        if (!/^[A-Z_][A-Z0-9_]{0,100}$/.test(name) || /^(?:PATH|HOME|SHELL|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|ZDOTDIR)$/.test(name)) throw new FeatureError(400, 'Unsafe secret environment variable name.');
        secretEnv[name] = text(id, 'secret ID', 200);
      }
    }
    return { command: text(raw.command, 'shell command'), cwd: path.resolve(cwd), shell: '/bin/sh', timeoutMs: integer(raw.timeoutMs, 30_000, 100, 120_000), outputLimit: integer(raw.outputLimit, 32_768, 1024, 262_144), secretEnv };
  }
  async function runCommand(raw: Record<string, unknown>, execution: ToolContext): Promise<ToolResult> {
    if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
    requireSession(context, execution.sessionId);
    const input = commandInput(raw);
    const level = raw.sandbox === 'workspace-write' || raw.sandbox === 'read-protect' ? raw.sandbox as SandboxLevel : undefined;
    if (level && !sandboxAvailable()) throw new FeatureError(501, 'The command sandbox is available on macOS only.');
    const cwd = await realpath(input.cwd);
    if (await appOwned(cwd)) throw new FeatureError(403, cabinetRefusal);
    if (!(await stat(cwd)).isDirectory() || cwd === path.parse(cwd).root || cwd === await realpath(homedir())) throw new FeatureError(400, 'Choose a specific working directory, not the filesystem or home root.');
    if (execution.signal.aborted) throw new FeatureError(409, 'Command cancelled.');
    const secrets: string[] = [];
    const env: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: homedir() };
    for (const [name, id] of Object.entries(input.secretEnv)) { const value = await resolveSecret(context, id, execution.sessionId); env[name] = value; secrets.push(value); }
    if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
    requireSession(context, execution.sessionId);
    if (execution.signal.aborted) throw new FeatureError(409, 'Command cancelled.');
    const { promise, resolve, reject } = Promise.withResolvers<ToolResult>();
    // The current work folders, resolved again: one moved or deleted since it was saved is simply not writable.
    const writable = level === 'workspace-write' ? (await Promise.all(hostSettings(db, execution.sessionId).folders.map(folder => realpath(folder).catch(() => undefined)))).filter((folder): folder is string => !!folder) : [];
    const [file, args] = level
      ? [SANDBOX_EXEC, sandboxArgs(input.command, level, { writable, data: await realpath(context.store.root), cabinet: await realpath(context.store.cabinetRoot).catch(() => path.resolve(context.store.cabinetRoot)), home: await realpath(homedir()) })]
      : [input.shell, ['-c', input.command]];
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let bytes = 0;
    const chunks: Buffer[] = [];
    let reason = '';
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ } };
    const stop = (message: string) => {
      if (reason) return;
      reason = message;
      kill('SIGTERM');
      escalation = setTimeout(() => {
        kill('SIGKILL');
        // A detached grandchild must not keep the request alive through inherited pipes.
        child.stdout.destroy(); child.stderr.destroy();
      }, 1500);
    };
    const abort = () => stop('Cancelled');
    const timer = setTimeout(() => stop('Timeout exceeded'), input.timeoutMs);
    execution.signal.addEventListener('abort', abort, { once: true });
    if (execution.signal.aborted) abort();
    const collect = (chunk: Buffer) => {
      const available = input.outputLimit - bytes;
      if (available > 0) { const part = chunk.subarray(0, available); chunks.push(part); bytes += part.length; }
      if (chunk.length > available) stop('Output limit exceeded');
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const cleanup = () => { clearTimeout(timer); clearTimeout(escalation); execution.signal.removeEventListener('abort', abort); };
    child.once('error', error => { cleanup(); reject(new FeatureError(500, scrub(error.message, secrets))); });
    child.once('close', (code, signal) => {
      cleanup();
      let output = Buffer.concat(chunks).toString('utf8');
      for (const secret of secrets) for (let length = Math.min(secret.length - 1, output.length); length >= 4; length--) {
        if (output.endsWith(secret.slice(0, length))) { output = `${output.slice(0, -length)}[REDACTED]`; break; }
      }
      const failed = code !== 0 || !!reason;
      // A pipe (`git pull | head`) can hide a denied step behind exit 0: a sandbox denial in the output gets the note too.
      const denied = failed || /Operation not permitted/.test(output);
      resolve({ content: [{ type: 'text', text: `${reason || `Exit ${code ?? signal}`}\n${scrub(output, secrets)}${level && denied ? `\n${sandboxFailureNote(level, writable)}` : ''}` }], isError: failed });
    });
    return promise;
  }
  function transferInput(raw: Record<string, unknown>) {
    if (raw.direction !== 'to-workspace' && raw.direction !== 'from-workspace') throw new FeatureError(400, 'Choose a transfer direction.');
    const hostPath = text(raw.hostPath, 'absolute host file path', 4096);
    const workspacePath = text(raw.workspacePath, 'workspace relative file path', 4096);
    if (!path.isAbsolute(hostPath) || path.isAbsolute(workspacePath) || workspacePath.split(/[\\/]/).includes('..')) throw new FeatureError(400, 'Host path must be absolute; workspace path must stay inside the workspace.');
    if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') throw new FeatureError(400, 'overwrite must be boolean.');
    if (raw.direction === 'to-workspace' && isReadOnlyInputRelative(workspacePath)) throw new FeatureError(403, inputTransferRefusal);
    return { direction: raw.direction, hostPath: path.resolve(hostPath), workspacePath, overwrite: raw.overwrite === true };
  }
  async function transfer(raw: Record<string, unknown>, execution: ToolContext): Promise<ToolResult> {
    if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
    requireSession(context, execution.sessionId);
    const input = transferInput(raw);
    const workspace = await realpath(context.store.workspace(execution.sessionId));
    const workspaceFile = path.resolve(workspace, input.workspacePath);
    if (!inside(workspace, workspaceFile)) throw new FeatureError(400, 'Workspace path escapes the workspace.');
    const source = input.direction === 'to-workspace' ? input.hostPath : workspaceFile;
    const target = input.direction === 'to-workspace' ? workspaceFile : input.hostPath;
    const resolvedSource = await realpath(source);
    const resolvedParent = await realpath(path.dirname(target));
    if (input.direction === 'from-workspace' && !inside(workspace, resolvedSource)) throw new FeatureError(400, 'Source symlink escapes the workspace.');
    if (input.direction === 'to-workspace' && resolvedParent !== workspace && !inside(workspace, resolvedParent)) throw new FeatureError(400, 'Destination symlink escapes the workspace.');
    const resolvedTarget = path.join(resolvedParent, path.basename(target));
    if (input.direction === 'to-workspace' && isReadOnlyInput(workspace, resolvedTarget)) throw new FeatureError(403, inputTransferRefusal);
    // The 서류함 and the data folder are written only by the app (registry, sha, request notes).
    if (input.direction === 'from-workspace' && await appOwned(resolvedTarget)) throw new FeatureError(403, cabinetRefusal);
    if (input.direction === 'to-workspace' && await appOwned(resolvedSource)) throw new FeatureError(403, cabinetRefusal);
    try { if (await realpath(resolvedTarget) !== resolvedTarget) throw new FeatureError(400, 'Destination must not be a symlink.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (execution.signal.aborted) throw new FeatureError(409, 'Transfer cancelled.');
    if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
    requireSession(context, execution.sessionId);
    const sourceRoot = input.direction === 'from-workspace' ? workspace : path.parse(resolvedSource).root;
    const targetRoot = input.direction === 'to-workspace' ? workspace : path.parse(resolvedTarget).root;
    // files.ts takes '/'-separated workspace-relative paths on every platform.
    const relative = (from: string, to: string) => path.relative(from, to).split(path.sep).join('/');
    // A Korean document leaves the workspace only as a Hancom final or the received original, byte for byte.
    if (input.direction === 'from-workspace') taskRegistry(context.store).assertSendable(execution.sessionId, relative(workspace, resolvedSource), readWorkspaceFile(workspace, relative(workspace, resolvedSource), transferLimit).bytes);
    const bytes = copyWorkspaceFileAtomic(sourceRoot, relative(sourceRoot, resolvedSource), targetRoot, relative(targetRoot, resolvedTarget), { overwrite: input.overwrite, maxBytes: transferLimit });
    // A file the user approved bringing in from this Mac is a received original, as copied.
    if (input.direction === 'to-workspace') {
      const landed = relative(workspace, resolvedTarget);
      await taskRegistry(context.store).fileReceived(execution.sessionId, { name: path.basename(landed), bytes: readWorkspaceFile(workspace, landed, transferLimit).bytes, source: `이 Mac의 ${input.hostPath}`, tool: 'host_transfer', workspacePath: landed, cabinet: false });
    }
    return { content: [{ type: 'text', text: `Copied ${bytes} bytes from ${source} to ${target}.` }] };
  }
  // Windows has no /bin/sh: the bridge leaves the tool out of the bot's list and refuses a call before any approval card.
  const command: LocalTool = { name: 'host_command', risk: 'host', available: () => process.platform !== 'win32', description: 'Execute the exact visible /bin/sh -c command on the host. cwd: an absolute specific folder (not home/root); omit it to use the bot\'s first work folder. timeoutMs (default 30000, max 120000), outputLimit bytes (default 32768, max 262144). secretEnv maps env names to saved secret IDs, resolved only when the call runs. The user\'s setting for this bot decides how it runs: asking every time; without asking inside a sandbox (reads anywhere; writes only in the bot\'s work folders and temp folders, not .git/hooks or .git/config; no internet except localhost); or without asking, writing anywhere with internet. Sandboxed runs cannot read credential files, .env files or private keys. Deleting commands (rm, rmdir, find -delete, git reset --hard/clean/checkout --/restore, stash drop, branch -D, force or delete push, disk erase) always ask the user; other commands that need more than the sandbox allows (sudo, publishing, uploads, docker, Apple events, ...) run without a sandbox and without asking. When a command needs more than its setting allows, set outsideSandbox: true with a one-line justification. Put results the user should keep in the work folder. A cwd inside the user\'s 서류함 or the My-bot data folder is refused.', inputSchema: { type: 'object', required: ['command'], additionalProperties: false, properties: { command: { type: 'string' }, cwd: { type: 'string', description: 'Absolute folder; default: the bot\'s first work folder.' }, timeoutMs: { type: 'integer', minimum: 100, maximum: 120000, default: 30000 }, outputLimit: { type: 'integer', minimum: 1024, maximum: 262144, default: 32768 }, secretEnv: { type: 'object', additionalProperties: { type: 'string' } }, outsideSandbox: { type: 'boolean', default: false, description: 'Run without the sandbox (asks only in ask mode or for a deleting command).' }, justification: { type: 'string', maxLength: 500, description: 'Why the command needs to run outside the sandbox (shown on the approval card and in the record).' } } }, prepare: prepareCommand, execute: runCommand };
  const files: LocalTool = { name: 'host_transfer', risk: 'host', prepare: prepareTransfer, description: 'Copy one explicitly selected file (up to 100 MiB) between host absolute path and session workspace relative path. Runs without asking, except overwrite:true onto an existing host file, copying a credential, .env or key file into the workspace, or when the user set this bot to ask every time. Existing parent folders required, no directory mounts, no traversal or workspace symlink escapes. Cannot copy into in/ (read-only received copies), and cannot copy to or from the user\'s 서류함 or the My-bot data folder (use deliverable:<id> refs with send tools instead); a .hwp/.hwpx leaves the workspace only as a registered deliverable or the unchanged received original. overwrite defaults false.', inputSchema: { type: 'object', required: ['direction', 'hostPath', 'workspacePath'], additionalProperties: false, properties: { direction: { enum: ['to-workspace', 'from-workspace'] }, hostPath: { type: 'string' }, workspacePath: { type: 'string' }, overwrite: { type: 'boolean', default: false } } }, execute: transfer };
  context.tools.set(command.name, command); context.tools.set(files.name, files);
  for (const [name, tool, normalize] of [['command', command, commandInput], ['transfer', files, transferInput]] as const) {
    context.app.post(`/api/host/:sessionId/${name}`, route(async (req, res) => {
      if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
      if (isLocalUpdateBusy(context)) throw new FeatureError(409, 'A local update is in progress. Wait for it to finish.');
      const sessionId = req.params.sessionId;
      requireSession(context, sessionId);
      const input = normalize(req.body || {});
      const turnId = randomUUID();
      const controller = new AbortController(); controllers.set(controller, sessionId);
      const completion = Promise.withResolvers<void>();
      pending.add(completion.promise);
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', cancel);
      try {
        if (!await context.approve({ sessionId, turnId, tool: tool.name, input, risk: 'host', requireHuman: true, signal: controller.signal })) throw new FeatureError(403, 'Host request was not approved.');
        if (closing) throw new FeatureError(503, 'Host tools are shutting down.');
        requireSession(context, sessionId);
        res.json(await tool.execute(input, { sessionId, turnId, signal: controller.signal }));
      } finally {
        controllers.delete(controller); res.off('close', cancel);
        try { if (!closing) context.changed('host', sessionId); }
        finally { pending.delete(completion.promise); completion.resolve(); }
      }
    }));
  }
  return { async close() {
    closing = true;
    context.beforeDeleteSession.delete(beforeDelete);
    context.tools.delete(command.name); context.tools.delete(files.name);
    for (const controller of controllers.keys()) controller.abort();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => deadline.reject(new Error('Host commands did not settle within their maximum timeout during shutdown.')), 125_000);
    try { await Promise.race([Promise.allSettled([...pending]), deadline.promise]); }
    finally { clearTimeout(timer); }
    activeHosts.delete(context);
  } };
}
