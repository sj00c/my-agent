import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import type { EventPayload, SessionEvent } from '../shared/types.js';
import { inboxReport, isQuietReply } from '../shared/inbox-report.js';
import type { RunningTurn } from './runtime.js';
import { FeatureError, type SubmitOptions } from './feature-context.js';
import { isOfflineError, offlineNotice } from './network.js';

export interface QueuedJob {
  turnId: string;
  sessionId: string;
  text: string;
  options: SubmitOptions;
  status: 'queued' | 'running';
  createdAt: string;
}
interface JobRow {
  turn_id: string; session_id: string; prompt: string; options: string;
  status: 'queued' | 'running'; created_at: string;
}
interface ActiveJob { job: QueuedJob; cancelled: boolean; abort: AbortController; run?: RunningTurn; completion?: Promise<void> }
interface DispatcherOptions {
  store: Store;
  publish(sessionId: string, turnId: string, event: EventPayload): SessionEvent;
  changed(topic: string, sessionId?: string): void;
  transforms: Set<(sessionId: string, prompt: string, turnId?: string, original?: string) => string | Promise<string>>;
  blocked(sessionId: string): boolean;
  unavailable(): boolean;
  execute(job: QueuedJob, prompt: string, onEvent: (event: EventPayload) => void, signal: AbortSignal): Promise<RunningTurn>;
  /** Display name for a provider-reported tool name (e.g. `mcp__mybot__mcp_…` → "GitHub · list_issues"). */
  toolTitle?(name: string): string | undefined;
}
/**
 * Longest final prompt a runner accepts (runner/index.ts promptLimit): the user's 32,000 characters plus whatever
 * the prompt transforms and the submitter's model instructions add (memories, skills, connectors, routine/mail rules).
 */
const MAX_PROMPT_CHARS = 128_000;
const fromRow = (row: JobRow): QueuedJob => ({ turnId: row.turn_id, sessionId: row.session_id, text: row.prompt, options: JSON.parse(row.options), status: row.status, createdAt: row.created_at });

/** Durable accepted work; never replay a turn that may already have made side effects. */
export class TurnDispatcher {
  private readonly active = new Map<string, ActiveJob>();
  private enabled = false;
  private closed = false;
  private closeReason = '';
  private scheduled = false;

  constructor(private readonly options: DispatcherOptions) {
    options.store.db.exec(`CREATE TABLE IF NOT EXISTS task_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      prompt TEXT NOT NULL,
      options TEXT NOT NULL,
      status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      finished_at TEXT
    ); CREATE INDEX IF NOT EXISTS task_queue_pending ON task_queue(status, priority, sequence);`);
  }

  start(): void {
    this.options.store.db.prepare("UPDATE task_queue SET status='failed', prompt='', finished_at=? WHERE status='running'").run(new Date().toISOString());
    this.enabled = true;
    this.wake();
  }

  isBusy(sessionId: string): boolean {
    return this.active.has(sessionId) || Boolean(this.options.store.db.prepare("SELECT 1 FROM task_queue WHERE session_id=? AND status IN ('queued','running') LIMIT 1").get(sessionId));
  }

  pending(sessionId: string): QueuedJob[] {
    return (this.options.store.db.prepare("SELECT * FROM task_queue WHERE session_id=? AND status IN ('queued','running') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, priority DESC, sequence").all(sessionId) as unknown as JobRow[]).map(fromRow);
  }

  submission(turnId: string): SubmitOptions | undefined {
    const row = this.options.store.db.prepare('SELECT options FROM task_queue WHERE turn_id=?').get(turnId) as { options: string } | undefined;
    return row ? JSON.parse(row.options) as SubmitOptions : undefined;
  }

  async submit(sessionId: string, text: string, options: SubmitOptions = {}): Promise<{ turnId: string; queued: boolean }> {
    if (this.closed || !this.enabled || this.options.unavailable()) throw new FeatureError(409, '서버 시작·종료 또는 업데이트 중에는 작업을 시작할 수 없습니다.');
    if (!this.options.store.get(sessionId)) throw new FeatureError(404, '대화를 찾을 수 없습니다.');
    if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw new FeatureError(400, '메시지는 1~32,000자로 입력하세요.');
    if (options.mode !== undefined && !['queue', 'interrupt'].includes(options.mode)) throw new FeatureError(400, '올바른 실행 방식을 선택하세요.');
    if (options.handoffDepth !== undefined && (!Number.isInteger(options.handoffDepth) || options.handoffDepth < 0 || options.handoffDepth > 4)) throw new FeatureError(409, '봇 간 전달은 최대 네 단계까지 가능합니다.');
    if (options.replyTo !== undefined && (!Number.isSafeInteger(options.replyTo) || !this.options.store.db.prepare('SELECT 1 FROM events WHERE id=? AND session_id=?').get(options.replyTo, sessionId))) throw new FeatureError(400, '이 대화의 메시지에만 답글을 달 수 있습니다.');
    const counts = this.options.store.db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN session_id=? THEN 1 ELSE 0 END) AS local FROM task_queue WHERE status='queued'").get(sessionId) as { total: number; local: number | null };
    if (counts.total >= 100 || (counts.local ?? 0) >= 20) throw new FeatureError(429, '대기 작업 한도에 도달했습니다. 기존 작업을 완료하거나 취소하세요.');
    const turnId = randomUUID();
    const source = options.source ?? 'user';
    const queued = this.isBusy(sessionId) || this.active.size >= 2 || this.options.blocked(sessionId);
    this.options.store.db.prepare("INSERT INTO task_queue(turn_id,session_id,prompt,options,status,priority,created_at) VALUES(?,?,?,?,'queued',?,?)").run(turnId, sessionId, text.trim(), JSON.stringify({ ...options, source }), options.mode === 'interrupt' ? 2 : source === 'user' ? 1 : 0, new Date().toISOString());
    try {
      this.options.publish(sessionId, turnId, { type: 'user', text: text.trim(), ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}), source, ...(options.label?.trim() ? { label: options.label.trim().slice(0, 120) } : {}) });
      this.options.publish(sessionId, turnId, { type: 'queue', action: 'queued' });
    } catch (error) {
      this.options.store.db.prepare('DELETE FROM task_queue WHERE turn_id=?').run(turnId);
      throw error;
    }
    this.options.changed('queue', sessionId);
    if (options.mode === 'interrupt') {
      const active = this.active.get(sessionId);
      if (active) {
        active.cancelled = true;
        active.abort.abort();
        await active.run?.stop();
      }
    }
    this.wake();
    return { turnId, queued };
  }

  cancelQueued(sessionId: string, turnId: string): boolean {
    const result = this.options.store.db.prepare("UPDATE task_queue SET status='cancelled',prompt='',finished_at=? WHERE turn_id=? AND session_id=? AND status='queued'").run(new Date().toISOString(), turnId, sessionId);
    if (!result.changes) return false;
    this.options.publish(sessionId, turnId, { type: 'queue', action: 'cancelled' });
    this.options.changed('queue', sessionId);
    return true;
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<boolean> {
    if (this.cancelQueued(sessionId, turnId)) return true;
    const active = this.active.get(sessionId);
    if (!active || active.job.turnId !== turnId) return false;
    active.cancelled = true;
    active.abort.abort();
    await active.run?.stop();
    await active.completion;
    return true;
  }

  async stop(sessionId: string, cancelQueued = true): Promise<void> {
    if (cancelQueued) for (const job of this.pending(sessionId)) if (job.status === 'queued') this.cancelQueued(sessionId, job.turnId);
    const active = this.active.get(sessionId);
    if (active) {
      active.cancelled = true;
      active.abort.abort();
      await active.run?.stop();
      await active.completion;
    }
  }

  removeSession(sessionId: string): void {
    if (this.isBusy(sessionId)) throw new FeatureError(409, '작업을 먼저 중지하세요.');
    this.options.store.db.prepare('DELETE FROM task_queue WHERE session_id=?').run(sessionId);
  }

  wake(): void {
    if (!this.enabled || this.closed || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.closed || this.options.unavailable()) return;
      const candidates = this.options.store.db.prepare("SELECT * FROM task_queue WHERE status='queued' ORDER BY priority DESC, sequence LIMIT 100").all() as unknown as JobRow[];
      for (const row of candidates) {
        if (this.active.size >= 2) break;
        if (this.active.has(row.session_id) || this.options.blocked(row.session_id)) continue;
        const job = fromRow(row);
        const active: ActiveJob = { job, cancelled: false, abort: new AbortController() };
        this.active.set(job.sessionId, active);
        this.options.store.db.prepare("UPDATE task_queue SET status='running' WHERE turn_id=?").run(job.turnId);
        job.status = 'running';
        active.completion = this.run(active).catch(error => {
          console.error('Cannot persist task completion:', error instanceof Error ? error.message : 'storage error');
        }).finally(() => { this.active.delete(job.sessionId); this.options.changed('queue', job.sessionId); this.wake(); });
      }
    });
  }

  private async run(active: ActiveJob): Promise<void> {
    const { job } = active;
    let reportedError: string | undefined;
    // The reply text per message, to recognize a quiet run (whole reply QUIET_REPLY or nothing).
    const replies = new Map<string, string>();
    this.options.publish(job.sessionId, job.turnId, { type: 'queue', action: 'started' });
    this.options.publish(job.sessionId, job.turnId, { type: 'status', status: 'running' });
    try {
      let prompt = job.text;
      for (const transform of this.options.transforms) prompt = await transform(job.sessionId, prompt, job.turnId, job.text);
      if (job.options.modelInstructions) prompt = `${job.options.modelInstructions}\n\n${prompt}`;
      if (active.cancelled || this.closed) { this.finish(job, 'cancelled'); return; }
      if (prompt.length > MAX_PROMPT_CHARS) throw new FeatureError(413, `메시지에 기억·스킬·연결 안내가 더해진 전체 길이(${prompt.length.toLocaleString('ko-KR')}자)가 한도(${MAX_PROMPT_CHARS.toLocaleString('ko-KR')}자)를 넘었습니다. 메시지를 줄여 다시 보내세요.`);
      active.run = await this.options.execute(job, prompt, event => {
        if (event.type === 'error') reportedError = event.message;
        if (job.options.quietable && event.type === 'text') replies.set(event.messageId, event.mode === 'replace' ? event.text : (replies.get(event.messageId) ?? '') + event.text);
        this.options.publish(job.sessionId, job.turnId, event.type === 'tool' ? { ...event, name: this.options.toolTitle?.(event.name) ?? event.name } : event.type === 'error' ? { ...event, message: offlineNotice(event.message) } : event);
      }, active.abort.signal);
      if (active.cancelled || this.closed) await active.run.stop();
      const result = await active.run.completion;
      // The chat shows the plain version; the original stays in the server log.
      if (isOfflineError(result.error)) console.error(`[dispatcher] turn ${job.turnId} offline:`, result.error!.slice(-2000));
      if (result.error && result.error !== reportedError) this.options.publish(job.sessionId, job.turnId, { type: 'error', message: offlineNotice(result.error) });
      let attention: 'quiet' | 'silent' | undefined;
      if (job.options.quietable && result.success && !result.cancelled) {
        const report = [...replies.values()].reverse().find(text => !isQuietReply(text));
        // Silence is not a decision that the sender needs nothing. Only an
        // explicit no-report marker may close an incoming request.
        if (!report) attention = job.options.source === 'mail' && ![...replies.values()].some(text => text.trim()) ? 'silent' : 'quiet';
        else if (job.options.source === 'mail' && inboxReport(job.text, report.trim()).group !== 'action') attention = 'silent';
      }
      this.finish(job, result.cancelled && !result.error ? 'cancelled' : result.success ? 'completed' : 'failed', result.error && offlineNotice(result.error), attention);
    } catch (error) {
      const raw = error instanceof Error ? error.message : '작업을 시작하지 못했습니다.';
      if (isOfflineError(raw)) console.error(`[dispatcher] turn ${job.turnId} offline before start:`, raw.slice(-2000));
      const message = offlineNotice(raw);
      if (!active.cancelled) this.options.publish(job.sessionId, job.turnId, { type: 'error', message });
      this.finish(job, active.cancelled ? 'cancelled' : 'failed', active.cancelled ? undefined : message);
    }
  }

  private finish(job: QueuedJob, status: 'completed' | 'failed' | 'cancelled', message = status === 'cancelled' && this.closed ? this.closeReason : undefined, attention?: 'quiet' | 'silent'): void {
    this.options.store.db.prepare('UPDATE task_queue SET status=?,prompt=\'\',finished_at=? WHERE turn_id=?').run(status, new Date().toISOString(), job.turnId);
    this.options.publish(job.sessionId, job.turnId, { type: 'status', status, ...(message ? { message } : {}), ...(attention ? { [attention]: true } : {}) });
  }

  /** `reason` is shown on the turns this stops ("stopped · reason"); without it a shutdown looks like the user pressed stop. */
  async close(reason: string): Promise<void> {
    this.closed = true;
    this.closeReason = reason;
    await Promise.all([...this.active.values()].map(async active => {
      active.cancelled = true;
      active.abort.abort();
      await active.run?.stop();
      await active.completion;
    }));
  }
}
