import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { FeatureContext, FeatureService, LocalTool, ToolContext, ReviewResult, ToolResult } from './feature-context.js';
import { FeatureError, listedTool, requireSession } from './feature-context.js';
import { safeToolValue } from './approvals.js';
import { toolGroupSettings } from './tool-groups.js';
import { sha256 } from './cabinet.js';
import { taskRegistry } from './tasks.js';
import { imageMimeType } from './files.js';
import { inputStrings, isMailTurn, MAIL_TURN_REFUSAL, mailTurnBlocks, savesReply, unopenedReceived, unopenedRefusal } from './mail-turn.js';
import { NO_PILLOW, downscaleImage, isHeic } from './image-preview.js';
import { referenceLimits } from '../shared/product.js';
import { archiveScanLimit, hasReservedExtension, isReadOnlyInput, isReadOnlyInputRelative, readOnlyInputDirs, reservedParts } from './workspace-files.js';
import { laneKey, dockerLabels } from './docker-identity.js';
const exec = promisify(execFile);
/** Largest picture workspace_read will decode for a downscaled preview. */
const MAX_IMAGE_SOURCE_BYTES = 50 * 1024 * 1024;

/** Most read-only mounts one shell sandbox gets; beyond it the shell is refused rather than run with unprotected documents. */
export const shellReadOnlyBindLimit = 400;
/** One `--mount` value; fields with commas, quotes, or spaces are CSV-quoted as Docker parses them. */
export const mountValue = (fields: string[]) => fields.map(field => /[",\s]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field).join(',');
export function shellContainerName(sessionId: string): string {
  return `ad-tool-${laneKey(sessionId)}-${randomBytes(6).toString('hex')}`;
}
/**
 * The `docker create` arguments of one workspace shell: the workspace read-write, then each of `readOnlyBinds`
 * (workspace-relative folders and files) mounted over it read-only, so received copies in `in/` and Korean documents cannot be
 * changed, replaced, or removed from inside the sandbox (the 서류함 itself is never mounted).
 */
export function shellContainerArgs(workspaceReal: string, name: string, command: string, uid: number, gid: number, readOnlyBinds: readonly string[], sessionId: string, image = process.env.AGENT_DESK_RUNNER_IMAGE || 'agent-desk-runner:local'): string[] {
  const binds = readOnlyBinds.flatMap(relative => ['--mount', mountValue(['type=bind', `src=${path.join(workspaceReal, relative)}`, `dst=${path.posix.join('/workspace', ...relative.split(path.sep))}`, 'readonly'])]);
  return ['create', '--rm', '--init', '--name', name, '--label', 'app=my-bot-tool', ...dockerLabels('tool', 'tool', sessionId), '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=1g', '--cpus=1', '--user', `${uid}:${gid}`,
    '--tmpfs', '/tmp:rw,nosuid,size=134217728,mode=1777', '--mount', mountValue(['type=bind', `src=${workspaceReal}`, 'dst=/workspace']), ...binds,
    '--workdir', '/workspace', '--entrypoint', '/bin/sh', image, '-c', command];
}
/**
 * Workspace-relative paths a shell sandbox must see read-only: the received-file folder `in/` (created when missing) and every
 * Korean document elsewhere. An `in` that is a symlink or not a folder is refused; symlinks are never followed.
 */
export async function shellReadOnlyBinds(workspaceReal: string): Promise<string[]> {
  const binds: string[] = [];
  for (const folder of readOnlyInputDirs) {
    const target = path.join(workspaceReal, folder);
    try { await mkdir(target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new FeatureError(409, `작업 폴더의 ${folder}/가 일반 폴더가 아닙니다(바로가기 또는 파일). 받은 파일 사본을 보호할 수 없어 셸 명령을 실행하지 않습니다.`);
    binds.push(folder);
  }
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(path.join(workspaceReal, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) { if (!isReadOnlyInputRelative(child)) await walk(child); continue; }
      if (!entry.isFile() || !hasReservedExtension(entry.name)) continue;
      binds.push(child);
      if (binds.length > shellReadOnlyBindLimit) throw new FeatureError(413, `작업 폴더에 한글 문서가 너무 많아(${shellReadOnlyBindLimit - readOnlyInputDirs.length}개 초과) 모두 보호할 수 없으므로 셸 명령을 실행하지 않습니다. 쓰지 않는 문서를 정리하세요.`);
    }
  };
  await walk('');
  return binds;
}

export const bridgeRequestSchema = z.object({
  type: z.literal('bridge-request'), id: z.string().min(1).max(100),
  capability: z.string().regex(/^[a-f0-9]{64}$/), method: z.enum(['list', 'call', 'cancel']),
  tool: z.string().min(1).max(200).optional(), input: z.record(z.string(), z.unknown()).optional(), targetId: z.string().max(100).optional(),
}).strict();
export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;
export interface BridgeRun { capability: string; handle(request: BridgeRequest): Promise<unknown>; close(): void }
export interface ToolBridge extends FeatureService { openRun(sessionId: string, turnId: string, signal: AbortSignal): BridgeRun }
const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const REVIEW_REFUSAL: Record<Exclude<ReviewResult['status'], 'allowed'>, string> = {
  denied: 'Permission denied by the user. No operation was performed.',
  expired: 'The request expired after 10 minutes without an answer; the user did not deny it. No operation was performed. Ask the user whether to try again.',
  cancelled: 'The request was cancelled before an answer. No operation was performed.',
};
const objectSchema = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const workspaceWriteRefusal = 'in/ holds read-only copies of received files, and .hwp/.hwpx files are Korean documents that become results only through office_fill, hwp_report or kordoc patch_document: workspace_write cannot write either. Fill a form with office_fill, write a report with hwp_report; to hand over any other workspace file as a result use deliver.';
const deliverRefusal = '한글 문서는 office_fill·hwp_report·kordoc patch_document로만 결과물이 됩니다';
const imageExtensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** Above every send tool's own attachment limits (10 files, 20 MB in total), which refuse anything larger themselves. */
const sendCheckLimit = 25 * 1024 * 1024, sendCheckFiles = 20;
const withoutSources = ({ attachmentSources: _shown, ...input }: Record<string, unknown>) => input;

export interface ToolBridgeOptions {
  /** Checked when a turn started by a received message saves its reply draft: a refusal text, or undefined to go on. */
  replyPrecondition?: (call: ToolContext) => string | undefined;
}

export function createToolBridge(context: FeatureContext, options: ToolBridgeOptions = {}): ToolBridge {
  const groups = toolGroupSettings(context.store.db);
  const runs = new Map<BridgeRun, string>();
  let closed = false;
  const executions = new Map<string, Promise<void>>();
  const executeInOrder = async (scope: ToolContext, work: () => Promise<ToolResult>) => {
    const previous = executions.get(scope.sessionId) ?? Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    executions.set(scope.sessionId, promise);
    try { await previous; scope.signal.throwIfAborted(); return await work(); }
    finally { resolve(); if (executions.get(scope.sessionId) === promise) executions.delete(scope.sessionId); }
  };
  /**
   * The files named by a tool's `sends` keys (workspace paths or `deliverable:` refs) with where each came from. A Korean
   * document that is neither a received original nor a registered deliverable is refused (403), and so is a file that cannot be read.
   */
  const outgoing = async (sessionId: string, tool: LocalTool, input: Record<string, unknown>): Promise<{ name: string; source: string; taskId?: string }[]> => {
    if (!tool.sends?.length) return [];
    const registry = taskRegistry(context.store);
    const paths = tool.sends.flatMap(key => {
      const value = input[key];
      return (typeof value === 'string' ? [value] : Array.isArray(value) ? value : []).filter((item): item is string => typeof item === 'string');
    });
    if (paths.length > sendCheckFiles) throw new FeatureError(400, `한 번에 보낼 수 있는 파일은 최대 ${sendCheckFiles}개입니다.`);
    let total = 0;
    const budget = { left: archiveScanLimit };
    const found: { name: string; source: string; taskId?: string }[] = [];
    for (const raw of paths) {
      const file = await registry.resolveOutgoing(sessionId, raw, sendCheckLimit - total, budget);
      total += file.bytes.length;
      // The request a registered file (received original or deliverable) belongs to: a send that includes one delivers it.
      const registered = file.fileId ? registry.file(file.fileId) : registry.lookup(sessionId, sha256(file.bytes));
      found.push({ name: file.fileId ? file.filename : raw.replace(/^\/workspace\//, ''), source: file.source, ...(registered ? { taskId: registered.taskId } : {}) });
    }
    return found;
  };
  /**
   * After a send succeeded: each request whose received file or deliverable went out is `delivered` (a request the user
   * already closed stays done), keeps the sent text as its reply draft, and gets 요청.md rewritten. The message is already
   * out, so a cabinet failure is logged and never turned into a tool error.
   */
  const markDelivered = async (sessionId: string, sent: { taskId?: string }[], input: Record<string, unknown>) => {
    const registry = taskRegistry(context.store);
    const body = [input.body, input.text].find((value): value is string => typeof value === 'string' && value.trim() !== '');
    for (const id of new Set(sent.flatMap(item => item.taskId ? [item.taskId] : []))) {
      try {
        const task = registry.task(id);
        if (!task) continue;
        const updated = registry.updateTask(id, { ...(task.status === 'done' ? {} : { status: 'delivered' as const }), ...(body ? { replyDraft: body } : {}) }, { actor: `bot:${sessionId}`, reason: '회신 보냄' });
        await registry.writeRequestNote(updated);
      } catch (error) { console.error(`서류함 전달 기록 실패 (${id}): ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  const confinedPath = async (sessionId: string, relative: unknown, writing: boolean) => {
    if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new FeatureError(400, 'Use a relative workspace path without traversal.');
    const root = await realpath(context.store.workspace(sessionId));
    const target = path.resolve(root, relative);
    if (!target.startsWith(root + path.sep)) throw new FeatureError(400, 'Path leaves workspace.');
    // Resolve existing parents one by one; never create through a symlink outside this workspace.
    if (writing) {
      let current = root;
      for (const part of path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        try { await mkdir(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        const resolved = await realpath(current);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new FeatureError(403, 'Workspace symlink leaves workspace.');
        current = resolved;
      }
    }
    const parent = await realpath(path.dirname(target));
    if (parent !== root && !parent.startsWith(root + path.sep)) throw new FeatureError(403, 'Workspace symlink leaves workspace.');
    return path.join(parent, path.basename(target));
  };
  /**
   * Tool images (browser/app screenshots, MCP images) are saved under screenshots/ so the user sees them in the chat:
   * the tool card shows the marker paths as thumbnails, and the model can embed them as workspace Markdown images.
   */
  const saveImages = async (sessionId: string, result: ToolResult): Promise<ToolResult> => {
    const saved: string[] = [];
    for (const block of result.content) {
      const extension = block.type === 'image' ? imageExtensions[block.mimeType] : undefined;
      if (block.type !== 'image' || !extension) continue;
      const bytes = Buffer.from(block.data, 'base64');
      if (!bytes.length || bytes.length > 20 * 1024 * 1024) continue;
      const name = `screenshots/${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.${extension}`;
      try {
        const file = await open(await confinedPath(sessionId, name, true), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await file.writeFile(bytes); } finally { await file.close(); }
        saved.push(name);
      } catch { /* Saving is a display convenience; the tool result stands without it. */ }
    }
    if (!saved.length) return result;
    const note = `${saved.map(name => `[mybot-image: ${name}]`).join(' ')} The image is saved in the workspace and already shown to the user under this tool call. To show it again in your reply, embed it as ![description](${saved[0]}).`;
    return { ...result, content: [{ type: 'text', text: note }, ...result.content] };
  };
  const owned: LocalTool[] = [
    { name: 'workspace_read', description: `Read a file in this session workspace: UTF-8 text up to 256 KiB, or a PNG/JPEG/WebP/GIF/HEIC image up to ${MAX_IMAGE_SOURCE_BYTES / 1024 / 1024} MiB returned as an image you can look at (screenshots, received pictures; iPhone HEIC photos and images over ${referenceLimits.imageBytes / 1024 / 1024} MiB are shown as a downscaled JPEG). No private SDK state or host files.`, risk: 'read', opensFiles: true, inputSchema: objectSchema({ path: { type: 'string' } }, ['path']), async execute(input, scope) {
      scope.signal.throwIfAborted();
      const target = await confinedPath(scope.sessionId, input.path, false);
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new FeatureError(400, 'Only regular files can be read.');
        const head = Buffer.alloc(Math.min(stat.size, 12));
        await file.read(head, 0, head.length, 0);
        const image = imageMimeType(head);
        const heic = isHeic(head);
        // A HEIC photo (which the model cannot take as is) or an image over the limit is shown as a downscaled JPEG.
        if (heic || image && stat.size > referenceLimits.imageBytes) {
          const mib = (stat.size / 1024 / 1024).toFixed(1);
          if (stat.size > MAX_IMAGE_SOURCE_BYTES) throw new FeatureError(400, `Images up to ${MAX_IMAGE_SOURCE_BYTES / 1024 / 1024} MiB can be read; this one is ${mib} MiB.`);
          const original = await file.readFile();
          try {
            const small = await downscaleImage(original, referenceLimits.imageBytes, scope.signal);
            return { content: [{ type: 'text', text: JSON.stringify({ path: input.path, size: small.data.length, mimeType: 'image/jpeg', shown: 'downscaled', originalSize: stat.size, width: small.width, height: small.height, originalWidth: small.originalWidth, originalHeight: small.originalHeight }) }, { type: 'image', data: small.data.toString('base64'), mimeType: 'image/jpeg' }] };
          } catch (error) {
            scope.signal.throwIfAborted();
            const why = error instanceof Error ? error.message : String(error);
            throw new FeatureError(400, why === NO_PILLOW
              ? `HEIC photos and images over ${referenceLimits.imageBytes / 1024 / 1024} MiB are shown as a downscaled JPEG, which needs the app's Python with Pillow (설정 › 시스템 › 시스템 상태); this one is ${mib} MiB.`
              : `This ${mib} MiB image could not be converted for viewing (${why}); it may be damaged.`);
          }
        }
        if (image) {
          return { content: [{ type: 'text', text: JSON.stringify({ path: input.path, size: stat.size, mimeType: image }) }, { type: 'image', data: (await file.readFile()).toString('base64'), mimeType: image }] };
        }
        if (stat.size > 262144) throw new FeatureError(400, 'Only text files up to 256 KiB or images can be read.');
        return textResult(await file.readFile('utf8'));
      } finally { await file.close(); }
    } },
    { name: 'workspace_write', description: 'Write exact UTF-8 content to a relative workspace file. Creates parent directories. Runs without asking.', risk: 'write', localWrite: true, inputSchema: objectSchema({ path: { type: 'string' }, content: { type: 'string', maxLength: 60000 } }, ['path','content']), async execute(input, scope) {
      scope.signal.throwIfAborted();
      if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > 60000) throw new FeatureError(400, 'Content must be text up to 60000 bytes.');
      if (typeof input.path === 'string' && (isReadOnlyInputRelative(input.path) || hasReservedExtension(input.path))) throw new FeatureError(403, workspaceWriteRefusal);
      const target = await confinedPath(scope.sessionId, input.path, true);
      if (isReadOnlyInput(await realpath(context.store.workspace(scope.sessionId)), target)) throw new FeatureError(403, workspaceWriteRefusal);
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try { const stat = await file.stat(); if (!stat.isFile() || stat.nlink !== 1) throw new FeatureError(403, 'Refusing nonregular or multiply-linked workspace file.'); scope.signal.throwIfAborted(); await file.truncate(); await file.writeFile(input.content); } finally { await file.close(); }
      return textResult(`Wrote ${String(input.path)}.`);
    } },
    { name: 'deliver', description: `File a workspace file as a result in the user's 서류함 (문서/My-bot/output/<today's date>/, for chat turns and requests alike; the request keeps the link; every result also gets a copy in <first connected folder>/output/<today's date>/ when the bot has a connected folder) and get a \`deliverable:<id>\` ref to pass to a send tool. Use it for files you made yourself (pdf, txt, docx, images, zip…). .hwp/.hwpx files and archives carrying them are refused: Korean documents become results only through office_fill, hwp_report or kordoc patch_document. Runs without asking.`, risk: 'write', writesDeliverable: true, localWrite: true, inputSchema: objectSchema({ path: { type: 'string', description: 'Workspace-relative path (or /workspace/...).' }, name: { type: 'string', description: 'File name in 서류함 (default: the file name).' }, task: { type: 'string', description: 'Id of one of this bot\'s 서류함 requests to file the result under (default: the request of this turn).' } }, ['path']), async execute(input, scope) {
      scope.signal.throwIfAborted();
      if (typeof input.path !== 'string' || !input.path.trim()) throw new FeatureError(400, 'path is required.');
      if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim())) throw new FeatureError(400, 'name must be a non-empty string.');
      const given = input.path.trim(), chosen = typeof input.name === 'string' ? input.name.trim() : path.posix.basename(given.replaceAll('\\', '/'));
      if (hasReservedExtension(given) || hasReservedExtension(chosen)) throw new FeatureError(403, deliverRefusal);
      const registry = taskRegistry(context.store);
      const target = taskRegistry(context.store).ownedTask(scope.sessionId, input.task);
      let file;
      try { file = await registry.resolveOutgoing(scope.sessionId, given, sendCheckLimit); }
      catch (error) { throw error instanceof FeatureError && error.status === 403 ? new FeatureError(403, deliverRefusal) : error; }
      if (reservedParts(file.filename, file.bytes).length) throw new FeatureError(403, deliverRefusal);
      const saved = await registry.saveDeliverable(scope.sessionId, { turnId: scope.turnId, ...(target ? { task: target } : {}), name: chosen, bytes: file.bytes, tool: 'deliver', source: 'deliver' });
      context.changed('artifacts', scope.sessionId);
      // saveDeliverable also copied the result into the bot's first connected folder (workFolderPath or workFolderError).
      const copy = saved.workFolderPath ? { workFolderPath: saved.workFolderPath } : saved.workFolderError ? { workFolderError: saved.workFolderError } : undefined;
      return textResult(JSON.stringify({ ref: `deliverable:${saved.id}`, name: saved.name, folder: saved.path ? path.dirname(saved.path) : '', ...(saved.path ? { path: registry.absolute(saved.path) } : {}), ...copy, instruction: `답변에 [${saved.name}](deliverable:${saved.id}) 링크와 저장 경로를 보여주세요.${copy && 'workFolderPath' in copy ? ' 작업 폴더에 저장된 경로도 함께 보여주세요.' : ''}` }));
    } },
    { name: 'workspace_shell', description: 'Run a shell command in a separate disposable Docker sandbox with ONLY this session workspace mounted. No OAuth state, host files, credentials, or network. Timeout at most 120 seconds. Runs without asking, since its effects stay in this workspace. Received files in in/ and every .hwp/.hwpx file are read-only inside the sandbox (Korean documents become results only through office_fill, hwp_report and kordoc patch_document); write scratch and converted files to another workspace folder, and hand a finished non-Korean file over with deliver. The user\'s 서류함 is not mounted.', risk: 'write', localWrite: true, inputSchema: objectSchema({ command: { type: 'string', maxLength: 16000 }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 120 } }, ['command']), async execute(input, scope) {
      if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 16000) throw new FeatureError(400, 'A command of at most 16000 characters is required.');
      const seconds = input.timeoutSeconds ?? 60;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 120) throw new FeatureError(400, 'Invalid command timeout.');
      scope.signal.throwIfAborted();
      const name = shellContainerName(scope.sessionId);
      const workspaceReal = await realpath(context.store.workspace(scope.sessionId));
      const args = shellContainerArgs(workspaceReal, name, input.command, process.getuid?.() ?? 1000, process.getgid?.() ?? 1000, await shellReadOnlyBinds(workspaceReal), scope.sessionId);
      try {
        await exec('docker', args, { timeout: 30000, maxBuffer: 8192 });
        scope.signal.throwIfAborted();
        return await new Promise<ToolResult>((resolve, reject) => {
        const child = spawn('docker', ['start','--attach',name], { stdio: ['ignore','pipe','pipe'] });
        let output = ''; let stopped = false; let stopping: Promise<void> | undefined;
        const stop = () => {
          stopped = true;
          stopping ??= new Promise<void>(done => {
            // docker rm is the process-tree boundary, not merely killing the CLI.
            const killer = spawn('docker', ['rm','-f',name], { stdio: 'ignore' });
            killer.once('error', () => { child.kill('SIGKILL'); done(); });
            killer.once('close', () => { child.kill('SIGKILL'); done(); });
          });
        };
        const timer = setTimeout(stop, seconds * 1000); timer.unref();
        scope.signal.addEventListener('abort', stop, { once: true });
        const data = (chunk: Buffer) => { output += chunk.toString('utf8'); if (Buffer.byteLength(output) > 262144) { output = output.slice(0, 200000); stop(); } };
        child.stdout.on('data', data); child.stderr.on('data', data);
        const cleanup = () => { clearTimeout(timer); scope.signal.removeEventListener('abort', stop); };
        child.once('error', error => { cleanup(); reject(error); });
        child.once('close', code => { cleanup(); resolve(textResult(`${output}\n[exit ${code ?? 'terminated'}${stopped ? '; stopped or output limit reached' : ''}]`, code !== 0 || stopped)); });
        if (scope.signal.aborted) stop();
        });
      } finally { await exec('docker', ['rm','-f',name], { timeout: 10000, maxBuffer: 8192 }).catch(() => {}); }
    } },
  ];
  for (const tool of owned) {
    if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`);
    context.tools.set(tool.name, tool);
  }
  const cleanup = async (sessionId: string) => {
    for (const [run, owner] of runs) if (owner === sessionId) run.close();
    await executions.get(sessionId);
  };
  context.beforeDeleteSession.add(cleanup);
  return {
    openRun(sessionId, turnId, signal) {
      if (closed) throw new Error('Tool bridge is closed.');
      requireSession(context, sessionId);
      const capability = randomBytes(32).toString('hex');
      const controller = new AbortController();
      const abort = () => controller.abort(); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const scope: ToolContext = { sessionId, turnId, signal: controller.signal };
      const seen = new Set<string>();
      const activeCalls = new Map<string, AbortController>();
      const opened: string[] = []; // inputs of this turn's reading calls (mail turns: every received file is opened before the deliverable is written)
      const run: BridgeRun = {
        capability,
        async handle(request) {
          scope.signal.throwIfAborted();
          if (typeof request.capability !== 'string' || request.capability.length !== capability.length || !timingSafeEqual(Buffer.from(request.capability), Buffer.from(capability))) throw new FeatureError(403, 'Invalid turn capability.');
          if (typeof request.id !== 'string' || request.id.length > 100 || seen.has(request.id)) throw new FeatureError(400, 'Invalid or repeated broker request.');
          if (seen.size >= 10000) throw new FeatureError(429, 'Turn tool-call limit reached.');
          seen.add(request.id);
          if (request.method === 'cancel') { if (request.targetId) activeCalls.get(request.targetId)?.abort(); return { cancelled: true }; }
          if (request.method === 'list') {
            return { tools: [...context.tools.values()].filter(groups.visibility(context, sessionId, turnId)).map(listedTool) };
          }
          if (request.method !== 'call' || typeof request.tool !== 'string') throw new FeatureError(400, 'Invalid broker method.');
          const tool = context.tools.get(request.tool);
          if (!tool || tool.available?.(sessionId) === false) throw new FeatureError(404, 'Tool not found.');
          // Refused before review: the user switched this feature group off for the bot ("이 봇이 쓰는 기능").
          if (!groups.allows(sessionId, tool.name)) return textResult('This feature is turned off for this bot in its settings, so no operation was performed. Tell the user they can turn it on under the bot settings ("이 봇이 쓰는 기능").', true);
          // A received message's work ends at a draft: sending mail is not part of that turn (mail-turn.ts).
          if (isMailTurn(context, turnId) && mailTurnBlocks(tool)) return textResult(MAIL_TURN_REFUSAL, true);
          const input = request.input ?? {};
          if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 65536) throw new FeatureError(400, 'Invalid tool input.');
          if (isMailTurn(context, turnId)) {
            if (tool.opensFiles) inputStrings(input, opened);
            const reply = savesReply(tool.name);
            if (reply || tool.writesDeliverable) {
              const missing = unopenedReceived(context, sessionId, turnId, opened);
              if (missing.length) return textResult(unopenedRefusal(missing, reply ? 'reply' : 'deliverable'), true);
              const refused = reply ? options.replyPrecondition?.(scope) : undefined;
              if (refused) return textResult(refused, true);
            }
          }
          const callAbort = new AbortController();
          const callScope = { ...scope, signal: AbortSignal.any([scope.signal, callAbort.signal]) };
          activeCalls.set(request.id, callAbort);
          try {
            // The request cannot choose sessionId, turnId, risk, or authorization policy.
            const prepared = tool.prepare ? await tool.prepare(input, callScope) : { input };
            // Files leaving the workspace are checked before the user is asked; the card shows where each came from.
            const sources = await outgoing(sessionId, tool, prepared.input);
            const shownInput = sources.length ? { ...prepared.input, attachmentSources: sources } : prepared.input;
            const risk = prepared.risk ?? tool.risk;
            // A turn carrying outside data (event/webhook routine payload) never acts outward on a remembered or automatic allow.
            // A routine run on a received mail is a mail turn: its drafts (attachments checked by outgoing()) follow the mail-turn rule below.
            const outbound = risk === 'external' || risk === 'host' || tool.sendsMail === true || Boolean(tool.sends?.length);
            const mailDraft = risk === 'write' && tool.localWrite === true && isMailTurn(context, turnId);
            // Received mail is untrusted input: a host command it leads to always waits for the user, whatever the global
            // allow-all switch, the automatic reviewer or a remembered allow says.
            const requireHuman = prepared.requireHuman || (outbound && !mailDraft && context.submission(turnId)?.untrustedInput === true) || (risk === 'host' && isMailTurn(context, turnId)) || undefined;
            // An allowlist, not "everything but outbound": risk 'write' also covers connectors, cross-bot handoff, global memory and
            // mailbox changes (labels, trash), which must not run unasked. `sends` provenance is enforced by outgoing() either way.
            const localWrite = !requireHuman && risk !== 'external' && risk !== 'host' && tool.sendsMail !== true && tool.localWrite === true;
            const hostAutonomous = !requireHuman && risk === 'host' ? prepared.hostAutonomous : undefined;
            const review = await context.review({ ...callScope, tool: tool.name, input: shownInput, risk, draft: tool.draft, requireHuman, localWrite, hostAutonomous });
            if (review.status !== 'allowed') return textResult(REVIEW_REFUSAL[review.status], true);
            callScope.signal.throwIfAborted();
            if (context.tools.get(tool.name) !== tool) return textResult('Tool changed during review; request it again.', true);
            // Only the exact human-approved (possibly edited) input executes; tell the model what changed.
            const approved = sources.length ? withoutSources(review.input) : review.input;
            const edited = Object.keys(approved).filter(key => JSON.stringify(approved[key]) !== JSON.stringify(prepared.input[key]));
            const result = await executeInOrder(callScope, async () => {
              if (tool.available?.(sessionId) === false || !groups.allows(sessionId, tool.name)) throw new FeatureError(403, 'Tool access was revoked.');
              if (isMailTurn(context, turnId) && mailTurnBlocks(tool)) throw new FeatureError(403, MAIL_TURN_REFUSAL);
              // Again on the approved input: the user may have edited it, and the files may have changed while the card was open.
              const sent = await outgoing(sessionId, tool, approved);
              const executed = await tool.execute(approved, callScope);
              if (!executed.isError && sent.length) await markDelivered(sessionId, sent, approved);
              return executed;
            });
            // workspace_read images are workspace files already; copying them to screenshots/ would duplicate them.
            const shown = tool.name === 'workspace_read' ? result : await saveImages(sessionId, result);
            return safeToolValue(edited.length ? { ...shown, content: [{ type: 'text', text: `The user edited ${edited.join(', ')} before approving. Executed values: ${JSON.stringify(Object.fromEntries(edited.map(key => [key, approved[key]])))}` }, ...shown.content] } : shown);
          } catch (error) { return textResult(String(safeToolValue(error instanceof Error ? error.message : 'Tool execution failed.')), true); }
          finally { activeCalls.delete(request.id); }
        },
        close() { abort(); signal.removeEventListener('abort', abort); runs.delete(run); },
      };
      runs.set(run, sessionId); return run;
    },
    async close() {
      closed = true; context.beforeDeleteSession.delete(cleanup);
      for (const run of runs.keys()) run.close();
      await Promise.all([...executions.values()]);
      for (const tool of owned) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
    },
  };
}
