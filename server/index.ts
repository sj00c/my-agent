import 'dotenv/config';
import express from 'express';
import { Agent, setGlobalDispatcher } from 'undici';
import { sseOpen, sseWrite } from './sse.js';
import type { NextFunction, Request, Response } from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { constants, createReadStream, fstatSync, closeSync } from 'node:fs';
import path from 'node:path';
import type { EventPayload, Provider, SessionEvent } from '../shared/types.js';
import { Store } from './store.js';
import { DataRootError, migrateDataRoot, writeServerLock, type DataRootReport } from './data-root.js';
import { fileLegacy, moveWorkspaces, type LegacyReport, type WorkspaceMoveReport } from './storage-migration.js';
import { installCabinet } from './cabinet-service.js';
import { cabinetRoot, defaultDataRoot, icloudDocumentsStatus, legacyDataRoot } from './paths.js';
import { cleanLeftoverContainers, health, imageProblem, leftoverContainers, removeInterruptedContainers, startContainer, createActionReviewer, runIndependentModel, runnerImage } from './runtime.js';
import { taskRegistry } from './tasks.js';
import { FileAccessError, listFiles, openWorkspaceFileSync, uploadFile } from './files.js';
import { AuthError, AuthManager } from './auth.js';
import type { RunCredential } from './auth.js';
import { modelCatalog, saveClaudeModels } from './models.js';
import { isEffort, isModelInput, type Effort } from '../shared/models.js';
import { DATA_MIGRATION_LOG_PREFIX } from '../shared/startup-wait.js';
import { FeatureError, type FeatureContext, type FeatureService } from './feature-context.js';
import { TurnDispatcher } from './dispatcher.js';
import { installApprovals } from './approvals.js';
import { createToolBridge } from './tool-bridge.js';
import { computerImage, installComputer } from './computer.js';
import { installConnectors } from './connectors.js';
import { installSecrets } from './secrets.js';
import { installAutomation } from './automation.js';
import { installProduct } from './product.js';
import { installPreferences, isLocalUpdateBusy, assertWithinLocalBudget } from './preferences.js';
import { installHostTools, isHostBusy } from './host-tools.js';
import { installArtifacts } from './artifacts.js';
import { installPages, pagesApi } from './pages.js';
import { withPageComments } from '../shared/pages.js';
import { installThreads } from './threads.js';
import { installIssueReports } from './issue-reports.js';
import { installAgentHistory } from './agent-history.js';
import { installListeners } from './listeners.js';
import { installEvents } from './events.js';
import { installMailOwners } from './mail-owners.js';
import { installInitiative } from './initiative.js';
import { installWebLogins } from './logins.js';
import { installGoogle } from './google.js';
import { installDooray } from './dooray.js';
import { installImap } from './imap.js';
import { installWebSearch } from './web-search.js';
import { installDeepSearch } from './deep-search.js';
import { installChatImages } from './chat-images.js';
import { installSourceCheck, verifySource } from './source-check.js';
import { installHwpReport } from './hwp-report.js';
import { installOfficeForm } from './office-form.js';
import { installGoalGuard } from './goal-guard.js';
import { resourcePath } from './resources.js';
import { installSetup } from './setup.js';
import { apiSessionRoutes, LOGIN_PATH, loadApiSecret, PROOF_PATH, requireApiSecret } from './api-secret.js';

// The packaged desktop runs this server on Electron's Node; programs it launches (host commands, MCP servers, apps
// built on Electron) must not inherit that switch.
delete process.env.ELECTRON_RUN_AS_NODE;
// Outgoing fetches use HTTP/1.1. Node 26's built-in fetch (undici 8) negotiates HTTP/2, and an HTTP/2 request aborted
// before its response (closing a remote MCP connection, a request timeout) later emits an unhandled 'error' on its
// stream at the session idle timeout, which ends the whole server process.
setGlobalDispatcher(new Agent({ allowH2: false }));
const port = Number(process.env.PORT || 4318);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be an integer from 1024 to 65535.');
const root = path.resolve(process.env.AGENT_DESK_DATA_DIR || defaultDataRoot());
// The desktop always names the pre-redesign folder; a server started by hand from a checkout looks beside itself.
const legacyRoot = process.env.MYBOT_LEGACY_DATA_DIR ? path.resolve(process.env.MYBOT_LEGACY_DATA_DIR) : process.env.AGENT_DESK_DATA_DIR ? undefined : legacyDataRoot(process.cwd());
let dataRootReport: DataRootReport | undefined;
try {
  // Phase A runs before any database is opened, so a refused move never leaves a second, empty data folder behind.
  // The port is not open yet, so the desktop cannot read progress here; the lines go to stderr, which it keeps.
  if (legacyRoot) dataRootReport = await migrateDataRoot({ legacy: legacyRoot, target: root, port, log: line => console.error(`${DATA_MIGRATION_LOG_PREFIX}${line}`) });
} catch (error) {
  if (!(error instanceof DataRootError)) throw error;
  console.error(`My-bot data error: ${error.message}`);
  process.exit(1);
}
const store = new Store(root, { cabinetRoot: cabinetRoot(), ...(process.env.MYBOT_INSTANCE_KEY ? { instanceKey: process.env.MYBOT_INSTANCE_KEY } : {}) });
await writeServerLock(root);
const apiSecret = await loadApiSecret(root);
let workspaceReport: WorkspaceMoveReport;
try { workspaceReport = await moveWorkspaces(root, new Set(store.list().map(session => session.id))); }
catch (error) {
  if (!(error instanceof DataRootError)) throw error;
  console.error(`My-bot data error: ${error.message}`);
  process.exit(1);
}
if (workspaceReport.moved.length) console.log(`My-bot data: moved ${workspaceReport.moved.length} workspaces to ${path.join(root, 'workspaces')} (${workspaceReport.orphans.length} without a bot, kept)`);
const icloud = icloudDocumentsStatus(store.cabinetRoot);
console.log(`My-bot data: ${root} (identity ${store.instanceOrigin}), workspaces ${path.join(root, 'workspaces')}, cabinet ${store.cabinetRoot} (iCloud: ${icloud})`);
const app = express();
app.disable('x-powered-by');
const server = createServer(app);
const activityListeners = new Set<Response>();
const eventObservers = new Set<(sessionId: string, event: SessionEvent) => void>();
const promptTransforms: FeatureContext['promptTransforms'] = new Set();
const beforeDeleteSession: FeatureContext['beforeDeleteSession'] = new Set();
const deletingSessions = new Set<string>();
const fileReaders = new Map<string, number>();
const listeners = new Map<string, Set<Response>>();
const auth = new AuthManager(root,
  provider => store.list().some(session => session.provider === provider && dispatcher.isBusy(session.id)),
  provider => store.list().filter(session => session.provider === provider).map(session => store.state(session.id)),
  {
    instanceKey: store.instanceKey,
    // `auth`: the sign-in screens and the setup notice follow a login without polling; the checklist's accounts item is
    // re-checked only when a login ended, since each check also probes Docker and Python.
    onChange: (_provider, change) => {
      changed('auth');
      if (change === 'settled') {
        setup.refresh();
        // Mail held for lack of a signed-in provider is handed over now, not at the next poll.
        dooray.retryInbox(); google.retryInbox(); imap.retryInbox();
      }
    },
  });
let ready = false;
let closing = false;

app.use((req, res, next) => {
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}`) { res.status(403).json({ error: 'Loopback host required.' }); return; }
  const routineWebhook = req.method === 'POST' && /^\/api\/routines\/[a-zA-Z0-9_-]+\/webhook$/.test(req.path);
  if (!routineWebhook && ((req.headers.origin && req.headers.origin !== `http://${host}`) || (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin !== `http://${host}`))) {
    res.status(403).json({ error: '동일 출처 요청만 허용됩니다.' }); return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    if ((!ready || closing) && req.path !== '/api/storage/status' && req.path !== LOGIN_PATH && req.path !== PROOF_PATH) { res.status(503).json({ error: '서버를 준비하거나 종료하는 중입니다.' }); return; }
  }
  next();
});
// Every /api route needs the secret cookie except the exemptions listed in api-secret.ts.
app.use(requireApiSecret(apiSecret));
const sessionRoutes = apiSessionRoutes(apiSecret);
app.get(LOGIN_PATH, sessionRoutes.login);
app.get(PROOF_PATH, sessionRoutes.proof);
app.use(/^\/api\/routines\/[a-zA-Z0-9_-]+\/webhook$/, express.json({ limit: '64kb' }));
const normalJson = express.json({ limit: '2mb' });
const artifactJson = express.json({ limit: '13mb' });
app.use((req, res, next) => {
  const parse = req.method === 'PUT' && /^\/api\/artifacts\/[a-zA-Z0-9_-]+\/text$/.test(req.path) ? artifactJson : normalJson;
  parse(req, res, next);
});

/**
 * The activity stream only tells the web app that a chat changed (user/status/done/error/queue/approval) and the desktop
 * what to notify (status completed + quiet + turnId, approval pending). Text, tool and usage deltas never reach it.
 */
const ACTIVITY_TYPES = ['user', 'status', 'done', 'error', 'queue', 'approval'];
const activityFrame = (sessionId: string, event: { id: number; turnId: string; at: string; type: string; status?: unknown; quiet?: unknown }): string =>
  `id: ${event.id}\ndata: ${JSON.stringify({ sessionId, event: { id: event.id, turnId: event.turnId, at: event.at, type: event.type, ...(typeof event.status === 'string' ? { status: event.status } : {}), ...(event.quiet ? { quiet: true } : {}) } })}\n\n`;
const activityReplay = store.db.prepare(`SELECT id, session_id, turn_id, at, json_extract(payload,'$.type') AS type, json_extract(payload,'$.status') AS status, json_extract(payload,'$.quiet') AS quiet
  FROM events WHERE id > ? AND json_extract(payload,'$.type') IN (${ACTIVITY_TYPES.map(type => `'${type}'`).join(',')}) ORDER BY id`);

function broadcast(id: string, event: SessionEvent): void {
  const frame = `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const response of listeners.get(id) ?? []) sseWrite(response, frame);
  if (activityListeners.size && ACTIVITY_TYPES.includes(event.type)) {
    const activity = activityFrame(id, event);
    for (const response of activityListeners) sseWrite(response, activity);
  }
  for (const observer of eventObservers) {
    try { observer(id, event); } catch { console.error('Feature event observer failed.'); }
  }
}

function publish(id: string, turnId: string, payload: EventPayload): SessionEvent {
  const event = store.append(id, turnId, payload);
  broadcast(id, event);
  return event;
}

function changed(topic: string, sessionId?: string): void {
  const frame = `event: feature\ndata: ${JSON.stringify({ topic, sessionId })}\n\n`;
  for (const response of activityListeners) sseWrite(response, frame);
  if (topic === 'host' || topic === 'local-update') dispatcher.wake();
}

/** Why a bot cannot run a turn right now (runner image, its provider's sign-in, the local budget), or null. Shared by turns and the mail pollers. */
async function runReadiness(sessionId: string): Promise<string | null> {
  try { assertWithinLocalBudget(context); } catch (error) { if (error instanceof FeatureError) return error.message; throw error; }
  const session = store.get(sessionId);
  if (!session) return '대화를 찾을 수 없습니다.';
  return await imageProblem('runner', runnerImage) ?? await auth.loginProblem(session.provider);
}
/** The provider the mail-request bot is made on: the first one signed in, Claude before Codex. */
async function inboxProvider(): Promise<Provider | undefined> {
  const providers = await auth.readiness();
  return (['claude', 'codex'] as const).find(id => providers.some(provider => provider.id === id && provider.configured));
}
/** Dooray mail is opened on the computer image, which no other turn needs: the checklist keeps it optional, the mail waits for it. */
const mailReadiness = async (sessionId: string, mail: boolean) => await runReadiness(sessionId) ?? (mail ? await imageProblem('computer', computerImage) : null);

const dispatcher = new TurnDispatcher({
  store, publish, changed, transforms: promptTransforms,
  toolTitle: name => {
    const local = /^(?:mcp__mybot__|mybot\/)(.+)$/.exec(name)?.[1];
    return local === undefined ? undefined : context.tools.get(local)?.title ?? local;
  },
  blocked: id => Boolean(fileReaders.get(id)) || deletingSessions.has(id) || isHostBusy(context, id),
  unavailable: () => !ready || closing || isLocalUpdateBusy(context),
  execute: async (job, prompt, onEvent, signal) => {
    signal.throwIfAborted();
    assertWithinLocalBudget(context);
    const session = store.get(job.sessionId);
    if (!session) throw new FeatureError(404, '대화를 찾을 수 없습니다.');
    // Only the runner image is checked here: auth.resolve names a missing login, and the budget was checked just above.
    const imageIssue = await imageProblem('runner', runnerImage);
    if (imageIssue) throw new FeatureError(503, imageIssue);
    let credential: RunCredential | undefined = await auth.resolve(session.provider);
    try {
      signal.throwIfAborted();
      const run = startContainer(session, job.turnId, store.workspace(session.id), store.state(session.id), {
        provider: session.provider, prompt, model: session.model, ...(session.effort ? { effort: session.effort } : {}), sdkSessionId: session.sdkSessionId,
      }, credential, event => { if (event.type === 'models') saveClaudeModels(store.db, event.models); else onEvent(event); }, { bridge });
      credential = undefined;
      return run;
    } finally { await credential?.dispose(); }
  },
});
const context: FeatureContext = {
  app, store, publish, changed, promptTransforms, beforeDeleteSession, deletingSessions, tools: new Map(),
  isReady: () => ready && !closing && !isLocalUpdateBusy(context),
  isBusy: id => dispatcher.isBusy(id) || Boolean(fileReaders.get(id)) || isHostBusy(context, id),
  submission: id => dispatcher.submission(id),
  onEvent: listener => { eventObservers.add(listener); return () => { eventObservers.delete(listener); }; },
  submit: async (id, text, options) => {
    if (deletingSessions.has(id)) throw new FeatureError(409, '삭제 중인 대화는 실행할 수 없습니다.');
    assertWithinLocalBudget(context);
    return dispatcher.submit(id, text, options);
  },
  approve: input => approvals.approve(input),
  review: input => approvals.review(input),
};
beforeDeleteSession.add(id => dispatcher.removeSession(id));

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => { void handler(req, res).catch(next); };
}

// The desktop checks that a server it did not start uses the same data folder before attaching to it.
let legacyReport: LegacyReport | undefined;
let cabinetCheck: Awaited<ReturnType<ReturnType<typeof installCabinet>['prepare']>> | undefined;
// Startup progress the desktop polls: 'starting' until the work after listen begins, 'migrating' while it runs.
const startup: { phase: 'starting' | 'migrating' | 'ready'; progress: { stage: 'data' | 'workspaces' | 'legacy' | 'cabinet' | 'ready'; done: number; total: number } } = {
  phase: 'starting', progress: { stage: 'workspaces', done: workspaceReport.moved.length, total: workspaceReport.moved.length + workspaceReport.orphans.length },
};
app.get('/api/storage/status', (_req, res) => {
  res.json({ dataRoot: root, cabinetRoot: store.cabinetRoot, workspacesRoot: path.join(root, 'workspaces'), phase: startup.phase, progress: startup.progress, identity: store.instanceOrigin, icloud, lastReport: dataRootReport ?? null, workspaces: workspaceReport, legacy: legacyReport ? { at: legacyReport.at, dryRun: legacyReport.dryRun, filed: legacyReport.filed.length, failed: legacyReport.failed, skipped: legacyReport.skipped } : null, cabinet: cabinetCheck ?? null });
});
app.get('/api/health', asyncRoute(async (_req, res) => { res.json(await health(auth)); }));
app.get('/api/activity', (req, res) => {
  const rawCursor = req.headers['last-event-id'] ?? req.query.after;
  const cursor = rawCursor === undefined ? undefined : Number(rawCursor);
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) { res.status(400).json({ error: '잘못된 이벤트 커서입니다.' }); return; }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  sseOpen(res);
  if (cursor !== undefined) {
    for (const row of activityReplay.iterate(cursor)) {
      if (!res.write(activityFrame(String(row.session_id), { id: Number(row.id), turnId: String(row.turn_id), at: String(row.at), type: String(row.type), status: row.status, quiet: row.quiet }))) { res.end(); return; }
    }
  } else {
    const row = store.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get();
    res.write(`id: ${row?.id ?? 0}\nevent: ready\ndata: {}\n\n`);
  }
  activityListeners.add(res);
  const heartbeat = setInterval(() => sseWrite(res, ': heartbeat\n\n'), 15000);
  req.on('close', () => { clearInterval(heartbeat); activityListeners.delete(res); });
});
app.get('/api/auth', asyncRoute(async (_req, res) => { res.json({ providers: await auth.statuses() }); }));
app.post('/api/auth/:provider/:operation', asyncRoute(async (req, res) => {
  const { provider, operation } = req.params;
  if (provider !== 'claude' && provider !== 'codex') { res.status(400).json({ error: '올바른 제공자를 선택하세요.' }); return; }
  if (!['login', 'code', 'cancel', 'disconnect'].includes(operation)) { res.status(404).json({ error: '인증 API를 찾을 수 없습니다.' }); return; }
  const body: unknown = req.body;
  if (!req.is('application/json') || !body || typeof body !== 'object' || Array.isArray(body)) { res.status(400).json({ error: 'JSON 객체가 필요합니다.' }); return; }
  const value = body as Record<string, unknown>;
  const allowed = operation === 'code' ? ['attemptId', 'code'] : operation === 'cancel' ? ['attemptId'] : [];
  if (Object.keys(value).some(key => !allowed.includes(key))) { res.status(400).json({ error: '허용되지 않은 인증 요청 필드입니다.' }); return; }
  if (operation === 'login') { res.status(202).json(await auth.start(provider)); return; }
  if (operation === 'disconnect') { res.json(await auth.disconnect(provider)); return; }
  if (typeof value.attemptId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.attemptId)) { res.status(400).json({ error: '올바른 로그인 시도 ID가 필요합니다.' }); return; }
  if (operation === 'cancel') { res.json(await auth.cancel(provider, value.attemptId)); return; }
  if (typeof value.code !== 'string') { res.status(400).json({ error: '브라우저의 OAuth 인증 코드가 필요합니다.' }); return; }
  res.json(await auth.code(provider, value.attemptId, value.code));
}));
app.get('/api/models/:provider', asyncRoute(async (req, res) => {
  const provider = req.params.provider;
  if (provider !== 'claude' && provider !== 'codex') { res.status(400).json({ error: 'Claude 또는 Codex를 선택하세요.' }); return; }
  res.json(await modelCatalog(provider, store.db));
}));
app.get('/api/sessions', (_req, res) => { res.json({ sessions: store.list() }); });
app.post('/api/sessions', (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || !['claude', 'codex'].includes(String(body.provider))) { res.status(400).json({ error: 'Claude 또는 Codex를 선택하세요.' }); return; }
  if (body.model !== undefined && !isModelInput(body.model)) { res.status(400).json({ error: '올바른 모델 이름을 입력하세요.' }); return; }
  if (body.effort !== undefined && !isEffort(body.provider as Provider, body.effort)) { res.status(400).json({ error: '사고 수준이 올바르지 않습니다.' }); return; }
  if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 120)) { res.status(400).json({ error: '작업 제목은 120자 이내여야 합니다.' }); return; }
  const detail = store.create(body.provider as 'claude' | 'codex', (body.model as string | undefined)?.trim() || undefined, (body.title as string | undefined)?.trim() || undefined, body.effort as Effort | undefined);
  changed('bots', detail.session.id);
  res.status(201).json(detail);
});
app.use('/api/sessions/:id', (req, res, next) => {
  if (!store.get(req.params.id)) { res.status(404).json({ error: '작업을 찾을 수 없습니다.' }); return; }
  next();
});
app.get('/api/sessions/:id', (req, res) => { res.json({ session: store.get(req.params.id), events: store.events(req.params.id) }); });
app.patch('/api/sessions/:id/model', (req, res) => {
  const id = req.params.id;
  const body: unknown = req.body;
  if (!req.is('application/json') || !body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'model' && key !== 'effort') || !('model' in body)
    || (body.model !== null && !isModelInput(body.model))
    || ('effort' in body && body.effort !== null && !isEffort(store.get(id)!.provider, body.effort))) {
    res.status(400).json({ error: 'model(문자열 또는 null)과 선택 항목 effort(이 봇의 사고 수준 또는 null)가 담긴 JSON 객체가 필요합니다.' }); return;
  }
  // This check and synchronous write cannot interleave with message reservation.
  if (deletingSessions.has(id) || context.isBusy(id)) { res.status(409).json({ error: '실행 준비·대기 또는 실행이 끝난 후 모델을 변경하세요.' }); return; }
  // Without an effort key the bot keeps its effort; null returns it to the model's default.
  const effort = 'effort' in body ? (body.effort as Effort | null) ?? undefined : store.get(id)!.effort;
  const { session, event } = store.setModel(id, body.model?.trim() || undefined, effort);
  if (event) broadcast(id, event);
  res.json({ session });
});
app.get('/api/sessions/:id/events', (req, res) => {
  const id = req.params.id;
  const cursor = Number(req.headers['last-event-id'] || req.query.after || 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0) { res.status(400).json({ error: '잘못된 이벤트 커서입니다.' }); return; }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  sseOpen(res);
  // Synchronous replay + registration is atomic relative to incoming runner events.
  for (const event of store.iterateEvents(id, cursor)) {
    if (!res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)) { res.end(); return; }
  }
  const subscribers = listeners.get(id) ?? new Set<Response>();
  subscribers.add(res); listeners.set(id, subscribers);
  const heartbeat = setInterval(() => sseWrite(res, ': heartbeat\n\n'), 15000);
  req.on('close', () => {
    clearInterval(heartbeat); subscribers.delete(res);
    if (!subscribers.size) listeners.delete(id);
  });
});

app.post('/api/sessions/:id/messages', asyncRoute(async (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body.text !== 'string' || Object.keys(body).some(key => !['text', 'replyTo', 'mode', 'pageComments'].includes(key))) throw new FeatureError(400, '올바른 메시지 요청이 필요합니다.');
  if (body.replyTo !== undefined && !Number.isSafeInteger(body.replyTo)) throw new FeatureError(400, '올바른 답글 대상을 선택하세요.');
  if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'interrupt') throw new FeatureError(400, '올바른 실행 방식을 선택하세요.');
  // Comments on a page quote the page's own content, which a bot wrote from outside data: the turn is untrusted input.
  const comments = body.pageComments === undefined ? undefined : pagesApi(context).commentBlocks(req.params.id, body.pageComments);
  const prompt = comments ? withPageComments(body.text, comments) : body.text;
  if (comments && prompt.length > 32000) throw new FeatureError(400, '화면 의견을 붙이면 메시지가 32,000자를 넘습니다. 글이나 의견을 줄이세요.');
  const submitted = await context.submit(req.params.id, prompt, { source: 'user', replyTo: body.replyTo as number | undefined, mode: body.mode as 'queue' | 'interrupt' | undefined, ...(comments ? { untrustedInput: true } : {}) });
  // Uploads made before this message belong to this request, so a later goal_set files them into its folder.
  taskRegistry(store).claimUnboundUploads(req.params.id, submitted.turnId);
  res.status(202).json(submitted);
}));
app.get('/api/sessions/:id/queue', (req, res) => { res.json({ jobs: dispatcher.pending(req.params.id) }); });
app.delete('/api/sessions/:id/queue/:turnId', (req, res) => {
  if (!dispatcher.cancelQueued(req.params.id, req.params.turnId)) { res.status(409).json({ error: '대기 중인 작업만 취소할 수 있습니다.' }); return; }
  res.json({ ok: true });
});
app.post('/api/sessions/:id/stop', asyncRoute(async (req, res) => {
  if (req.body?.turnId !== undefined) {
    if (typeof req.body.turnId !== 'string') throw new FeatureError(400, '올바른 작업 ID가 필요합니다.');
    res.json({ ok: await dispatcher.cancelTurn(req.params.id, req.body.turnId) });
    return;
  }
  await dispatcher.stop(req.params.id, req.body?.cancelQueued !== false);
  res.json({ ok: true });
}));

function idleWorkspace(req: Request, res: Response, next: NextFunction): void {
  const id = req.params.id;
  if (deletingSessions.has(id) || isHostBusy(context, id)) { res.status(409).json({ error: '삭제 또는 호스트 작업 중에는 파일에 접근할 수 없습니다.' }); return; }
  if (dispatcher.isBusy(id)) { res.status(409).json({ error: '파일 변경은 실행·대기가 끝난 후 가능합니다. 먼저 작업을 중지하세요.' }); return; }
  fileReaders.set(id, (fileReaders.get(id) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const count = (fileReaders.get(id) ?? 1) - 1;
    if (count) fileReaders.set(id, count); else fileReaders.delete(id);
    dispatcher.wake();
  };
  res.once('finish', release); res.once('close', release);
  next();
}
app.get('/api/sessions/:id/files', idleWorkspace, asyncRoute(async (req, res) => { res.json({ files: await listFiles(store.workspace(req.params.id)) }); }));
app.post('/api/sessions/:id/files', idleWorkspace, express.raw({ type: 'application/octet-stream', limit: '20mb' }), asyncRoute(async (req, res) => {
  if (typeof req.query.name !== 'string' || !Buffer.isBuffer(req.body)) { res.status(400).json({ error: '파일명과 application/octet-stream 본문이 필요합니다.' }); return; }
  await uploadFile(store.workspace(req.params.id), req.query.name, req.body);
  await taskRegistry(store).fileReceived(req.params.id, { name: req.query.name, bytes: req.body, source: '사용자 업로드', tool: 'upload', workspacePath: req.query.name });
  res.status(201).json({ ok: true });
}));
app.get('/api/sessions/:id/file', idleWorkspace, asyncRoute(async (req, res) => {
  if (typeof req.query.path !== 'string') { res.status(400).json({ error: '파일 경로가 필요합니다.' }); return; }
  const file = openWorkspaceFileSync(store.workspace(req.params.id), req.query.path, constants.O_RDONLY);
  let streaming = false;
  try {
    const stat = fstatSync(file);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(path.basename(req.query.path)).replace(/'/g, '%27')}`);
    const stream = createReadStream('', { fd: file, autoClose: true });
    streaming = true;
    res.on('close', () => stream.destroy());
    stream.on('error', error => res.destroy(error));
    stream.pipe(res);
  } catch (error) { if (!streaming) closeSync(file); throw error; }
}));

const approvals = installApprovals(context, { review: createActionReviewer(context, auth) });
// A received-message turn that set a goal saves its reply only after the final goal check (goals is installed below).
const bridge = createToolBridge(context, { replyPrecondition: call => goals.finalRequired(call.sessionId, call.turnId) });
const connectors = installConnectors(context);
/**
 * Goal checks and routine conditions run as independent, tool-less calls on the bot's own provider. Judgements are short
 * JSON verdicts; Sonnet answers them several times faster than Opus at the same rigour, while the bot's own (high-tier)
 * model still does the work. Codex bots judge with their own model.
 */
const judgeWith = (title: string, deadlineMs: number, maxChars: number) => async (sessionId: string, prompt: string, signal: AbortSignal) => {
  const session = store.get(sessionId);
  const model = session?.provider === 'claude' ? 'sonnet' : session?.model ?? session?.resolvedModel;
  return session ? runIndependentModel(auth, { provider: session.provider, model, title, prompt, deadlineMs, maxChars, signal }) : null;
};
// Routines, their event queue and mail ownership come before the mailboxes, which register as their sources.
const automation = installAutomation(context);
const events = installEvents(context, { judge: judgeWith('Routine condition', 60_000, 4_000) });
const mailOwners = installMailOwners(context, { judge: judgeWith('Mail routine condition', 60_000, 4_000) });
const dooray = installDooray(context, { inboxProvider, readiness: mailReadiness });
const google = installGoogle(context, { inboxProvider, readiness: runReadiness });
const imap = installImap(context, { inboxProvider, readiness: runReadiness });
const cabinet = installCabinet(context);
const goals = installGoalGuard(context, {
  judge: judgeWith('Goal check', 150_000, 16_000),
  readMail: (sessionId, mailId, signal) => dooray.readMail(sessionId, mailId, signal),
  mailTurns: sessionId => dooray.mailTurns(sessionId),
  readGmail: (messageId, signal) => google.readMail(messageId, signal),
  gmailTurns: sessionId => google.mailTurns(sessionId),
});
const setup = installSetup(context, { accounts: () => auth.readiness(), images: { runner: runnerImage, computer: computerImage }, autoPrepare: true,
  // Docker answers: containers left from an interrupted run are removed now, and mail held for the missing images is handed over.
  // A docker/images/computer setup job that ended 'done' hands held mail over too: the image may be built while the engine was already up.
  onDockerReady: () => { void cleanLeftoverContainers().catch(error => console.error('Docker 정리 실패', error)); dooray.retryInbox(); google.retryInbox(); imap.retryInbox(); },
  onImagesReady: () => { dooray.retryInbox(); google.retryInbox(); imap.retryInbox(); },
  cabinet: () => ({ root: store.cabinetRoot, writable: cabinetCheck?.writable }) });
const services: FeatureService[] = [
  bridge,
  approvals, installPreferences(context, { updateIntervalMs: 5 * 60_000 }), installSecrets(context), installComputer(context),
  connectors, installProduct(context, { providerConfigured: async provider => (await auth.readiness()).some(item => item.id === provider && item.configured) }), automation,
  events, mailOwners, installListeners(context, { githubAccounts: () => connectors.githubAccounts() }), installHostTools(context), installArtifacts(context), installPages(context), installThreads(context), installIssueReports(context), installWebLogins(context), google, imap, dooray, installWebSearch(context, auth, { precondition: call => goals.planRequired(call.sessionId, call.turnId) }), installChatImages(context),
  installSourceCheck(context), installDeepSearch(context, { precondition: call => goals.planRequired(call.sessionId, call.turnId) }), goals, installHwpReport(context, { verify: verifySource }),
  installOfficeForm(context), cabinet, installAgentHistory(context), setup,
  // Health cards: the sources above register their probes as they install.
  installInitiative(context),
];
app.use('/api', (_req, res) => { res.status(404).json({ error: 'API를 찾을 수 없습니다.' }); });
app.use((error: Error & { status?: number; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) { res.destroy(error); return; }
  if (error instanceof SyntaxError && error.status === 400) { res.status(400).json({ error: '올바른 JSON 요청을 보내세요.' }); return; }
  const status = error instanceof AuthError ? error.status : error instanceof FileAccessError ? 400 : error.code === 'ENOENT' ? 404 : error.code === 'EEXIST' ? 409 : error.status && error.status >= 400 && error.status < 500 ? error.status : 500;
  res.status(status).json({ error: status === 500 ? '서버 처리 중 오류가 발생했습니다.' : error.code === 'EEXIST' ? '같은 이름의 파일이 이미 있습니다. 다른 이름으로 업로드하세요.' : status === 413 ? '파일 크기는 20MB 이하여야 합니다.' : error.message });
});

if (process.env.NODE_ENV === 'production') {
  const web = resourcePath('dist', 'web');
  app.use(express.static(web));
  app.get('*', (_req, res) => { res.sendFile(path.join(web, 'index.html')); });
} else {
  // Dev-only: vite is a devDependency and absent from packaged builds, so it cannot be a static import.
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ server: { middlewareMode: true, hmr: { server } }, appType: 'spa' });
  app.use(vite.middlewares);
}

server.on('error', error => { console.error(error.message); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
  let stage = 'interrupted-containers';
  void (async () => {
    const interrupted = store.list().filter(session => session.status === 'running');
    if (interrupted.length) {
      const leftover = await removeInterruptedContainers(interrupted);
      for (const name of leftover) leftoverContainers.add(name);
      if (leftover.length) console.error(`Docker를 쓸 수 없어 이전 실행 컨테이너 ${leftover.length}개를 정리하지 못했습니다(Docker가 준비되면 다시 정리): ${leftover.join(', ')}`);
      for (const session of interrupted) publish(session.id, session.activeTurnId || randomUUID(), { type: 'status', status: 'failed', message: '서버가 재시작되어 이전 실행이 종료되었습니다.' });
    }
    // Phase B and the cabinet check run before ready, so no turn or routine sees a half-filed workspace.
    stage = 'legacy-migration';
    startup.phase = 'migrating';
    startup.progress = { stage: 'legacy', done: 0, total: 0 };
    legacyReport = await fileLegacy(store, {
      dryRun: process.env.MYBOT_MIGRATION_DRY_RUN === '1',
      onProgress: (done, total) => { startup.progress = { stage: 'legacy', done, total }; console.error(`My-bot migration: legacy files ${done}/${total}`); },
    });
    if (legacyReport.failed.length) console.error(`이전 작업 정리 중 ${legacyReport.failed.length}개 파일을 옮기지 못했습니다(원본 유지, 다음 시작 때 다시 시도).`);
    stage = 'cabinet-check';
    startup.progress = { stage: 'cabinet', done: 0, total: 0 };
    cabinetCheck = await cabinet.prepare((done, total) => { startup.progress = { stage: 'cabinet', done, total }; });
    startup.progress = { stage: 'ready', done: 1, total: 1 };
    startup.phase = 'ready';
    ready = true;
    dispatcher.start();
    void connectors.restore(port);
    console.log(`My-bot ready at http://127.0.0.1:${port}`);
    // The desktop reads the secret from the data folder; a browser needs this address once to receive its cookie.
    if (process.env.MYBOT_DESKTOP !== '1') console.log(`브라우저 로그인 주소: http://127.0.0.1:${port}${LOGIN_PATH}?key=${apiSecret}`);
  })().catch(error => { console.error(`부팅 실패(${stage}):`, error.message); process.exit(1); });
});

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  await dispatcher.close('서버가 종료되어 작업이 중단되었습니다. 다시 시작한 뒤 다시 요청하세요.');
  await auth.close();
  for (const service of services.toReversed()) await service.close();
  for (const subscribers of listeners.values()) for (const response of subscribers) response.end();
  for (const response of activityListeners) response.end();
  server.close(() => { store.close(); process.exit(0); });
  server.closeIdleConnections();
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
// Windows has no catchable SIGTERM: the desktop app (MYBOT_IPC_SHUTDOWN=1) asks over its IPC channel, and losing that
// channel (desktop crashed or was killed) also shuts down instead of leaving an orphaned server holding the port.
if (process.env.MYBOT_IPC_SHUTDOWN === '1' && process.send) {
  process.on('message', message => { if (message === 'shutdown') void shutdown(); });
  process.on('disconnect', () => { void shutdown(); });
}
