import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { FeatureContext, FeatureService, LocalTool, ToolContext, ToolResult } from './feature-context.js';
import { FeatureError, requireSession } from './feature-context.js';
import { safeToolValue } from './approvals.js';
import { toolGroupSettings } from './tool-groups.js';
const exec = promisify(execFile);

export const bridgeRequestSchema = z.object({
  type: z.literal('bridge-request'), id: z.string().min(1).max(100),
  capability: z.string().regex(/^[a-f0-9]{64}$/), method: z.enum(['list', 'call', 'cancel']),
  tool: z.string().min(1).max(200).optional(), input: z.record(z.string(), z.unknown()).optional(), targetId: z.string().max(100).optional(),
}).strict();
export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;
export interface BridgeRun { capability: string; handle(request: BridgeRequest): Promise<unknown>; close(): void }
export interface ToolBridge extends FeatureService { openRun(sessionId: string, turnId: string, signal: AbortSignal): BridgeRun }
const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const objectSchema = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const imageExtensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export function createToolBridge(context: FeatureContext): ToolBridge {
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
    { name: 'workspace_read', description: 'Read a UTF-8 text file in this session workspace, at most 256 KiB. No private SDK state or host files.', risk: 'read', inputSchema: objectSchema({ path: { type: 'string' } }, ['path']), async execute(input, scope) {
      scope.signal.throwIfAborted();
      const target = await confinedPath(scope.sessionId, input.path, false);
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { const stat = await file.stat(); if (!stat.isFile() || stat.size > 262144) throw new FeatureError(400, 'Only regular text files up to 256 KiB can be read.'); return textResult(await file.readFile('utf8')); } finally { await file.close(); }
    } },
    { name: 'workspace_write', description: 'Write exact UTF-8 content to a relative workspace file. Creates parent directories. Requires approval of the entire path and content.', risk: 'write', inputSchema: objectSchema({ path: { type: 'string' }, content: { type: 'string', maxLength: 60000 } }, ['path','content']), async execute(input, scope) {
      scope.signal.throwIfAborted();
      if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > 60000) throw new FeatureError(400, 'Content must be text up to 60000 bytes.');
      const target = await confinedPath(scope.sessionId, input.path, true);
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try { const stat = await file.stat(); if (!stat.isFile() || stat.nlink !== 1) throw new FeatureError(403, 'Refusing nonregular or multiply-linked workspace file.'); scope.signal.throwIfAborted(); await file.truncate(); await file.writeFile(input.content); } finally { await file.close(); }
      return textResult(`Wrote ${String(input.path)}.`);
    } },
    { name: 'workspace_shell', description: 'Run an approved shell command in a separate disposable Docker sandbox with ONLY this session workspace mounted. No OAuth state, host files, credentials, or network. Timeout at most 120 seconds. Every command requires approval; no shell command is classified read-only.', risk: 'write', inputSchema: objectSchema({ command: { type: 'string', maxLength: 16000 }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 120 } }, ['command']), async execute(input, scope) {
      if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 16000) throw new FeatureError(400, 'A command of at most 16000 characters is required.');
      const seconds = input.timeoutSeconds ?? 60;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 120) throw new FeatureError(400, 'Invalid command timeout.');
      scope.signal.throwIfAborted();
      const name = `mybot-tool-${randomBytes(12).toString('hex')}`;
      const args = ['create','--rm','--init','--name',name,'--label','app=my-bot-tool','--label',`session=${scope.sessionId}`,'--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=128','--memory=1g','--cpus=1','--user',`${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,'--tmpfs','/tmp:rw,nosuid,size=134217728,mode=1777','--mount',`type=bind,src=${context.store.workspace(scope.sessionId)},dst=/workspace`,'--workdir','/workspace','--entrypoint','/bin/sh',process.env.AGENT_DESK_RUNNER_IMAGE || 'agent-desk-runner:local','-c',input.command];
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
            const off = groups.disabled(sessionId);
            return { tools: [...context.tools.values()].filter(tool => tool.available?.(sessionId) !== false && groups.allows(sessionId, tool.name, off)).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: { readOnlyHint: tool.risk === 'read', destructiveHint: tool.risk !== 'read', openWorldHint: tool.risk === 'external' || tool.risk === 'host' } })) };
          }
          if (request.method !== 'call' || typeof request.tool !== 'string') throw new FeatureError(400, 'Invalid broker method.');
          const tool = context.tools.get(request.tool);
          if (!tool || tool.available?.(sessionId) === false) throw new FeatureError(404, 'Tool not found.');
          // Refused before review: the user switched this feature group off for the bot ("이 봇이 쓰는 기능").
          if (!groups.allows(sessionId, tool.name)) return textResult('This feature is turned off for this bot in its settings, so no operation was performed. Tell the user they can turn it on under the bot settings ("이 봇이 쓰는 기능").', true);
          const input = request.input ?? {};
          if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 65536) throw new FeatureError(400, 'Invalid tool input.');
          const callAbort = new AbortController();
          const callScope = { ...scope, signal: AbortSignal.any([scope.signal, callAbort.signal]) };
          activeCalls.set(request.id, callAbort);
          try {
            // The request cannot choose sessionId, turnId, risk, or authorization policy.
            const prepared = tool.prepare ? await tool.prepare(input, callScope) : { input };
            const review = await context.review({ ...callScope, tool: tool.name, input: prepared.input, risk: prepared.risk ?? tool.risk, draft: tool.draft, requireHuman: prepared.requireHuman });
            if (!review.approved) return textResult('Permission denied, cancelled, or expired. No operation was performed.', true);
            callScope.signal.throwIfAborted();
            if (context.tools.get(tool.name) !== tool) return textResult('Tool changed during review; request it again.', true);
            // Only the exact human-approved (possibly edited) input executes; tell the model what changed.
            const edited = Object.keys(review.input).filter(key => JSON.stringify(review.input[key]) !== JSON.stringify(prepared.input[key]));
            const result = await executeInOrder(callScope, () => {
              if (tool.available?.(sessionId) === false || !groups.allows(sessionId, tool.name)) throw new FeatureError(403, 'Tool access was revoked.');
              return tool.execute(review.input, callScope);
            });
            const shown = await saveImages(sessionId, result);
            return safeToolValue(edited.length ? { ...shown, content: [{ type: 'text', text: `The user edited ${edited.join(', ')} before approving. Executed values: ${JSON.stringify(Object.fromEntries(edited.map(key => [key, review.input[key]])))}` }, ...shown.content] } : shown);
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
