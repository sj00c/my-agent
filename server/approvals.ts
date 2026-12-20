import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ApprovalInput, DraftField, FeatureContext, FeatureService, ReviewResult, ToolDraft } from './feature-context.js';
import { FeatureError, requireSession, route } from './feature-context.js';
import { redactTokenPatterns } from './secrets.js';

export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled';
export interface ApprovalService extends FeatureService { approve(input: ApprovalInput): Promise<boolean>; review(input: ApprovalInput): Promise<ReviewResult> }
export interface ActionReviewInput { sessionId: string; turnId: string; tool: string; risk: ApprovalInput['risk']; preview: string; provider: 'claude' | 'codex'; allowInstructions: string[]; askFirstInstructions: string[]; signal?: AbortSignal }
/** proposedRule/replacesRule are untrusted reviewer text: displayed as an optional suggestion, never saved without a human action. */
export interface ActionReview { decision: 'allow' | 'ask' | 'deny'; reason: string; matchedAskFirst?: boolean; proposedRule?: string; replacesRule?: string }
export type ActionReviewer = (input: ActionReviewInput) => Promise<ActionReview>;
export type DraftValue = string | string[];
export interface DraftEntry extends DraftField { value: DraftValue; editable: boolean }
/** Unmasked draft snapshot per request; values are updated to the final edited input on approval. */
export interface DraftState { fields: DraftEntry[]; revision: number; previousId: string | null; changedFields: string[] }
export interface RuleProposal { rule: string; replaces?: string; source: 'reviewer' | 'derived' }
const secretKey = /(?:password|secret|token|authorization|cookie|api[_-]?key|credential|private[_-]?key)$/i;
/**
 * Masks credentials in text shown to a person or a reviewer, and used as the detector for "does this look like a secret" (a changed result means yes).
 * The shape rules of `redactTokenPatterns` run first, so an authorization header is masked by its own grammar before the looser rules below
 * (which only know "key, then one word") can take its scheme word; the result is the union of both rule sets.
 */
export function maskToolText(value: string): string {
  return redactTokenPatterns(value).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi, raw => {
    try {
      const url = new URL(raw);
      if (!url.username && !url.password && !url.search && !url.hash && !raw.includes('?') && !raw.includes('#')) return raw;
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      return `${url.toString()}[REDACTED]`;
    } catch { return '[REDACTED]'; }
  })
    .replace(/\b(?:sk[-_][A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+|AIza[A-Za-z0-9_-]{20,}|Bearer\s+[^\s"']+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi, '[REDACTED]')
    .replace(/((?:--?)(?:password|passwd|secret|token|access[-_]token|refresh[-_]token|api[-_]?key|authorization|cookie|client[-_]secret)(?:\s*=\s*|\s+))(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1[REDACTED]');
}
const base64 = /^[A-Za-z0-9+/]*={0,2}$/;
export function safeToolValue(value: unknown): unknown {
  if (typeof value === 'string') return maskToolText(value);
  if (Array.isArray(value)) return value.map(safeToolValue);
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>;
    // MCP image/audio content: masking token-like substrings (e.g. "AIza…") inside base64 would corrupt the media.
    const media = (item.type === 'image' || item.type === 'audio') && typeof item.mimeType === 'string' && /^(image|audio)\//.test(item.mimeType) && typeof item.data === 'string' && base64.test(item.data);
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, media && key === 'data' ? entry : secretKey.test(key) ? '[REDACTED]' : safeToolValue(entry)]));
  }
  return value;
}
/** Human policy inputs are bounded and deduplicated, never generated tool settings. */
export function normalizeReviewInstructions(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new FeatureError(400, 'Review instructions must be an array of strings.');
  const result = new Set<string>();
  for (const item of value) {
    const masked = maskToolText(item.trim().slice(0, 1000));
    const instruction = masked.length > 1000 ? `${masked.slice(0, 990)}[REDACTED]` : masked;
    if (instruction) result.add(instruction);
    if (result.size === 20) break;
  }
  return [...result];
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const draftHints: Record<string, Omit<DraftField, 'key'>> = {
  to: { label: '받는 사람', kind: 'list' }, cc: { label: '참조', kind: 'list' }, bcc: { label: '숨은 참조', kind: 'list' }, recipients: { label: '받는 사람', kind: 'list' }, attendees: { label: '참석자', kind: 'list' },
  channel: { label: '채널', kind: 'text' }, subject: { label: '제목', kind: 'text' }, title: { label: '제목', kind: 'text' }, summary: { label: '제목', kind: 'text' },
  start: { label: '시작', kind: 'text' }, end: { label: '종료', kind: 'text' }, startTime: { label: '시작', kind: 'text' }, endTime: { label: '종료', kind: 'text' }, location: { label: '장소', kind: 'text' },
  body: { label: '본문', kind: 'textarea' }, text: { label: '내용', kind: 'textarea' }, message: { label: '메시지', kind: 'textarea' }, description: { label: '설명', kind: 'textarea' }, content: { label: '내용', kind: 'textarea' },
};
/** Editable fields: declared by the tool, else common message/calendar fields present in the input. Secret-bearing values stay display-only. */
export function draftEntries(input: Record<string, unknown>, declared?: ToolDraft): DraftEntry[] {
  const fields = declared ? declared.fields.slice(0, 20) : Object.entries(input).flatMap<DraftField>(([key, value]) => {
    const hint = Object.hasOwn(draftHints, key) ? draftHints[key] : undefined;
    if (!hint || typeof value !== 'string' && !isStringList(value)) return [];
    return [{ key, label: hint.label, kind: Array.isArray(value) ? 'list' : hint.kind === 'list' ? 'text' : hint.kind }];
  });
  return fields.map(field => {
    const raw = input[field.key] ?? (field.kind === 'list' ? [] : '');
    const fits = field.kind === 'list' ? isStringList(raw) : typeof raw === 'string';
    return { ...field, value: fits ? raw as DraftValue : JSON.stringify(raw), editable: fits && !secretKey.test(field.key) };
  });
}
/** Human edits may only touch editable draft fields with the declared value type. Returns the final input and changed keys. */
function applyDraftEdits(raw: Record<string, unknown>, fields: DraftEntry[], edits: unknown): { input: Record<string, unknown>; edited: string[] } {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new FeatureError(400, 'Edited input must be an object of draft fields.');
  const input = { ...raw }, edited: string[] = [];
  for (const [key, value] of Object.entries(edits)) {
    const field = fields.find(item => item.key === key);
    if (!field?.editable) throw new FeatureError(400, 'A field that cannot be edited was submitted.');
    if (field.kind === 'list' ? !isStringList(value) || value.length > 100 || value.some(item => item.length > 1000) : typeof value !== 'string') throw new FeatureError(400, `Invalid value for ${field.label}.`);
    const next = field.kind === 'list' ? (value as string[]).map(item => item.trim()).filter(Boolean) : value;
    if (canonical(next) === canonical(raw[key] ?? (field.kind === 'list' ? [] : ''))) continue;
    input[key] = next; edited.push(key);
  }
  return { input, edited };
}
/** Deterministic narrow allow rule for this tool/target. A rule of the same shape is extended and proposed as a replacement. */
export function proposeAllowRule(tool: string, input: unknown, allowInstructions: string[]): RuleProposal | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const values = input as Record<string, unknown>;
  const text = (key: string) => typeof values[key] === 'string' ? (values[key] as string).trim() : '';
  const meeting = [text('site'), text('meetingId') || text('meeting_id')].filter(Boolean).join(' ');
  const recipients = ['to', 'cc', 'bcc', 'recipients'].flatMap(key => isStringList(values[key]) ? values[key] as string[] : text(key).split(/[,;]/)).map(item => item.trim()).filter(Boolean);
  const channel = text('channel') || text('channelId') || text('channel_id');
  const event = text('title') || text('summary');
  const scheduled = ['start', 'startTime', 'start_time', 'schedule'].some(key => values[key] !== undefined);
  let host = '';
  try { if (text('url')) host = new URL(text('url')).host; } catch { /* Not a URL: no site rule. */ }
  const folder = text('path') && path.posix.dirname(text('path').replaceAll('\\', '/'));
  const command = text('command').replace(/\s+/g, ' ');
  const family: [string, string, string[]] | undefined = meeting ? [`${tool}: 회의 [`, '] 참여 허용', [meeting]]
    : recipients.length ? [`${tool}: 받는 사람이 모두 [`, '] 안에 있는 메시지 보내기 허용', recipients]
    : channel ? [`${tool}: 채널 [`, ']에 메시지 보내기 허용', [channel]]
    : scheduled && event ? [`${tool}: 내 캘린더의 [`, '] 일정 만들기·변경 허용', [event]]
    : host ? [`${tool}: 사이트 [`, '] 대상 작업 허용', [host]]
    : folder ? [`${tool}: 작업 공간 폴더 [`, '] 안의 파일 변경 허용', [folder === '.' ? '(최상위)' : folder]]
    : command ? [`${tool}: 명령 [`, '] 실행 허용', [command]]
    : undefined;
  if (!family) return;
  const [prefix, suffix] = family, targets = [...new Set(family[2])];
  const build = (items: string[]) => maskToolText(`${prefix}${items.join(', ')}${suffix}`);
  const usable = (rule: string) => rule.length <= 1000 && !rule.includes('[REDACTED]');
  const existing = targets.every(item => !/[[\]]|, /.test(item)) ? allowInstructions.find(rule => rule.length >= prefix.length + suffix.length && rule.startsWith(prefix) && rule.endsWith(suffix)) : undefined;
  if (existing) {
    const merged = build([...new Set([...existing.slice(prefix.length, existing.length - suffix.length).split(', '), ...targets])]);
    if (merged === existing) return;
    if (usable(merged)) return { rule: merged, replaces: existing, source: 'derived' };
  }
  const rule = build(targets);
  return usable(rule) && !allowInstructions.includes(rule) ? { rule, source: 'derived' } : undefined;
}
interface RequestRow { id: string; session_id: string; turn_id: string; tool: string; risk: ApprovalInput['risk']; fingerprint: string; preview: string; status: ApprovalStatus; reason: string; created_at: string; expires_at: string; resolved_at: string | null; draft: string | null; edited: string | null; proposal: string | null }
interface PendingRequest { input: Record<string, unknown>; fields: DraftEntry[]; finish(status: ApprovalStatus, reason: string): void }
export function installApprovals(context: FeatureContext, options: { review?: ActionReviewer } = {}): ApprovalService {
  const db = context.store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS approval_requests(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT NOT NULL, tool TEXT NOT NULL, risk TEXT NOT NULL, fingerprint TEXT NOT NULL, preview TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT);
    CREATE INDEX IF NOT EXISTS approval_requests_session ON approval_requests(session_id,created_at);
    CREATE INDEX IF NOT EXISTS approval_requests_turn ON approval_requests(turn_id);
    CREATE TABLE IF NOT EXISTS approval_rules(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,tool TEXT NOT NULL,risk TEXT NOT NULL,fingerprint TEXT NOT NULL,preview TEXT NOT NULL,decision TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(session_id,tool,risk,fingerprint));
    CREATE TABLE IF NOT EXISTS approval_policy(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,ask_first INTEGER NOT NULL DEFAULT 0,allow_reads INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS approval_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,request_id TEXT,action TEXT NOT NULL,at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approval_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
  const columns = db.prepare('PRAGMA table_info(approval_policy)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'auto_review')) db.exec('ALTER TABLE approval_policy ADD COLUMN auto_review INTEGER NOT NULL DEFAULT 0');
  if (!columns.some(column => column.name === 'review_provider')) db.exec("ALTER TABLE approval_policy ADD COLUMN review_provider TEXT NOT NULL DEFAULT 'claude'");
  if (!columns.some(column => column.name === 'allow_instructions')) db.exec("ALTER TABLE approval_policy ADD COLUMN allow_instructions TEXT NOT NULL DEFAULT '[]'");
  if (!columns.some(column => column.name === 'ask_first_instructions')) db.exec("ALTER TABLE approval_policy ADD COLUMN ask_first_instructions TEXT NOT NULL DEFAULT '[]'");
  const requestColumns = db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[];
  for (const column of ['draft', 'edited', 'proposal']) if (!requestColumns.some(item => item.name === column)) db.exec(`ALTER TABLE approval_requests ADD COLUMN ${column} TEXT`);
  const pending = new Map<string, PendingRequest>();
  const lifetime = new AbortController();
  const reviewing = new Map<string, { sessionId: string; turnId: string; tool: string; provider: string; abort: AbortController; finished: Promise<void> }>();
  let closed = false;
  const audit = (sessionId: string, requestId: string | null, action: string) => db.prepare('INSERT INTO approval_audit(session_id,request_id,action,at) VALUES(?,?,?,?)').run(sessionId, requestId, action, new Date().toISOString());
  const policy = (sessionId: string) => {
    const row = db.prepare('SELECT ask_first,allow_reads,auto_review,review_provider,allow_instructions,ask_first_instructions FROM approval_policy WHERE session_id=?').get(sessionId) as { ask_first: number; allow_reads: number; auto_review: number; review_provider: 'claude' | 'codex'; allow_instructions: string; ask_first_instructions: string } | undefined;
    return { askFirst: Boolean(row?.ask_first), allowReads: row ? Boolean(row.allow_reads) : true, autoReview: Boolean(row?.auto_review), reviewProvider: row?.review_provider ?? 'claude', allowInstructions: normalizeReviewInstructions(JSON.parse(row?.allow_instructions ?? '[]')), askFirstInstructions: normalizeReviewInstructions(JSON.parse(row?.ask_first_instructions ?? '[]')) };
  };
  /** Global "run everything without asking" switch for every bot; explicit deny rules still block. Off unless the user turns it on. */
  const allowAll = () => (db.prepare("SELECT value FROM approval_settings WHERE key='allow_all'").get() as { value: string } | undefined)?.value === '1';
  const publish = (row: RequestRow) => {
    context.publish(row.session_id, row.turn_id, { type: 'approval', approvalId: row.id, status: row.status, tool: row.tool, risk: row.risk });
    context.changed('approvals', row.session_id);
  };
  const get = (id: string) => db.prepare('SELECT * FROM approval_requests WHERE id=?').get(id) as unknown as RequestRow | undefined;
  // Requests left pending by a previous process can never be answered: close them and publish it so clients drop the stale card.
  for (const row of db.prepare("SELECT * FROM approval_requests WHERE status='pending'").all() as unknown as RequestRow[]) {
    row.status = 'cancelled'; row.reason = '서버가 다시 시작되어 취소되었습니다'; row.resolved_at = new Date().toISOString();
    db.prepare('UPDATE approval_requests SET status=?,reason=?,resolved_at=? WHERE id=?').run(row.status, row.reason, row.resolved_at, row.id);
    audit(row.session_id, row.id, 'cancelled:server-restart'); publish(row);
  }
  // Only the 200 most recent requests of a bot are ever listed (GET below); older resolved ones are dropped. The audit log stays.
  db.prepare("DELETE FROM approval_requests WHERE status!='pending' AND id IN (SELECT id FROM (SELECT id,ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC) AS position FROM approval_requests) WHERE position>200)").run();
  const publicRequest = (row: RequestRow, allowInstructions: string[]) => {
    const stored = row.proposal ? JSON.parse(row.proposal) as { rule: string; replaces?: string } : undefined;
    // Only a pending card offers to save a rule. Reviewer text is only a suggestion; a replacement target must still be an exact current human instruction.
    const proposal: RuleProposal | undefined = row.status !== 'pending' ? undefined
      : !stored ? proposeAllowRule(row.tool, JSON.parse(row.preview), allowInstructions)
      : allowInstructions.includes(stored.rule) ? undefined
      : { rule: stored.rule, ...(stored.replaces !== undefined && allowInstructions.includes(stored.replaces) ? { replaces: stored.replaces } : {}), source: 'reviewer' };
    return { id: row.id, turnId: row.turn_id, tool: row.tool, title: context.tools.get(row.tool)?.title ?? null, risk: row.risk, preview: row.preview, status: row.status, reason: row.reason, createdAt: row.created_at, expiresAt: row.expires_at, resolvedAt: row.resolved_at, draft: row.draft ? JSON.parse(row.draft) as DraftState : null, edited: row.edited ? JSON.parse(row.edited) as string[] : [], proposal: proposal ?? null };
  };
  const decide = async (input: ApprovalInput, editable: boolean): Promise<ReviewResult> => {
    requireSession(context, input.sessionId);
    if (closed || input.signal?.aborted) return { status: 'cancelled', input: input.input };
    input = { ...input, signal: input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal };
    if (!input.tool || !['read', 'write', 'external', 'host'].includes(input.risk)) throw new FeatureError(400, 'Invalid approval request.');
    const serialized = canonical(input.input);
    if (Buffer.byteLength(serialized) > 65536) throw new FeatureError(413, 'Tool input exceeds the review limit (64 KiB).');
    const fingerprint = createHash('sha256').update(serialized).digest('hex');
    // The human approves exactly what will run: the preview is the unmasked input. Pattern-guessed masking here could hide the real command or URL.
    const preview = JSON.stringify(input.input, null, 2);
    const fields = editable ? draftEntries(input.input, input.draft) : [];
    let draft: DraftState | null = null;
    if (fields.length) {
      // A repeated request for the same tool in the same turn is a new draft revision; highlight what the agent changed.
      const previous = db.prepare('SELECT id,draft FROM approval_requests WHERE session_id=? AND turn_id=? AND tool=? AND draft IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(input.sessionId, input.turnId, input.tool) as { id: string; draft: string } | undefined;
      const prior = previous ? JSON.parse(previous.draft) as DraftState : undefined;
      const before = new Map(prior?.fields.map(field => [field.key, canonical(field.value)]));
      draft = { fields, revision: (prior?.revision ?? 0) + 1, previousId: previous?.id ?? null, changedFields: prior ? fields.filter(field => (before.get(field.key) ?? canonical(field.kind === 'list' ? [] : '')) !== canonical(field.value)).map(field => field.key) : [] };
    }
    let reviewerProposal: string | null = null;
    const rule = db.prepare('SELECT decision FROM approval_rules WHERE session_id=? AND tool=? AND risk=? AND fingerprint=?').get(input.sessionId, input.tool, input.risk, fingerprint) as { decision: string } | undefined;
    const settings = policy(input.sessionId);
    // A deny always wins. Ask-first and exact ask rules override remembered allows and read autopermission.
    // requireHuman calls are never allowed by remembered rules, read autopermission, or the automatic reviewer.
    const human = input.requireHuman === true;
    let status: ApprovalStatus = rule?.decision === 'deny' ? 'denied' : !human && !settings.askFirst && settings.askFirstInstructions.length === 0 && rule?.decision !== 'ask' && (rule?.decision === 'allow' || input.risk === 'read' && settings.allowReads) ? 'allowed' : 'pending';
    let reason = status === 'pending' ? human ? '직접 결정이 필요한 작업입니다' : '입력 내용 검토를 기다리는 중입니다' : rule ? '저장된 규칙(같은 입력)' : '읽기 전용 허용 정책';
    // Host tools run without asking: host_command in the sandbox (workspace-write) or read-protect, host_transfer as a plain copy.
    // The bridge marks a call human-only when it deletes, overwrites a host file or the bot is in ask mode; an exact ask rule and the
    // bot's ask-first settings still win, and received-mail turns never get this.
    const hostAutonomy = status === 'pending' && !human && input.risk === 'host' && (input.hostAutonomous === 'sandbox' || input.hostAutonomous === 'full') && rule?.decision !== 'ask' && !settings.askFirst && settings.askFirstInstructions.length === 0 ? input.hostAutonomous : undefined;
    if (hostAutonomy) { status = 'allowed'; reason = input.tool === 'folder_write' ? '연결된 폴더 안 쓰기라 묻지 않고 실행' : input.tool === 'host_transfer' ? '파일 복사라 묻지 않고 실행' : hostAutonomy === 'sandbox' ? '샌드박스에서 묻지 않고 실행 (작업 폴더 안에서만 쓰기, 인터넷 차단)' : '묻지 않고 실행 (지우는 명령만 물음)'; }
    if (status === 'pending' && !human && allowAll()) { status = 'allowed'; reason = '묻지 않고 모두 허용 (전체 설정)'; }
    // Making and saving inside the bot's own space (workspace files, sandboxed shell, deliverables, drafts) needs no per-call approval;
    // deleting, sending, publishing and host commands still ask. Only calls the bridge marked localWrite qualify; a human-only call and
    // any ask-first/ask rule still wait, a deny already won above.
    const localAutonomy = status === 'pending' && !human && input.localWrite === true && input.risk === 'write' && rule?.decision !== 'ask' && !settings.askFirst && settings.askFirstInstructions.length === 0;
    if (localAutonomy) { status = 'allowed'; reason = '봇 안에서 끝나는 만들기·저장(작업 파일·샌드박스 명령·산출물·초안)이라 묻지 않고 허용'; }
    if (status === 'pending' && !human && settings.autoReview && !settings.askFirst && rule?.decision !== 'ask') {
      let review: ActionReview = { decision: 'ask', reason: 'Reviewer unavailable' };
      const id = randomUUID(), abort = new AbortController();
      const { promise: finished, resolve: finishReview } = Promise.withResolvers<void>();
      const signal = AbortSignal.any([input.signal!, abort.signal]);
      reviewing.set(id, { sessionId: input.sessionId, turnId: input.turnId, tool: input.tool, provider: settings.reviewProvider, abort, finished });
      context.changed('approvals', input.sessionId);
      audit(input.sessionId, null, `independent-review:started:${settings.reviewProvider}`);
      try { if (options.review) review = await options.review({ sessionId: input.sessionId, turnId: input.turnId, tool: input.tool, risk: input.risk, preview, provider: settings.reviewProvider, allowInstructions: settings.allowInstructions, askFirstInstructions: settings.askFirstInstructions, signal }); } catch { /* Fail to human review, never to allow. */ }
      finally { reviewing.delete(id); finishReview(); context.changed('approvals', input.sessionId); }
      if (closed || signal.aborted) { audit(input.sessionId, null, 'independent-review:cancelled'); return { status: 'cancelled', input: input.input }; }
      const currentRule = db.prepare('SELECT decision FROM approval_rules WHERE session_id=? AND tool=? AND risk=? AND fingerprint=?').get(input.sessionId, input.tool, input.risk, fingerprint) as { decision: string } | undefined;
      const currentPolicy = policy(input.sessionId);
      if (currentRule?.decision === 'deny') { status = 'denied'; reason = '저장된 거절 규칙(같은 입력)'; }
      else if (!currentPolicy.askFirst && currentPolicy.autoReview && currentRule?.decision !== 'ask' && canonical(currentPolicy) === canonical(settings) && ['allow','ask','deny'].includes(review.decision)) {
        // Ask-first instructions request a human decision, not a final rejection.
        const humanRequired = review.matchedAskFirst === true || settings.askFirstInstructions.length > 0 && review.matchedAskFirst !== false;
        const incomplete = [preview, ...settings.allowInstructions, ...settings.askFirstInstructions].some(value => value.includes('[REDACTED]'));
        status = humanRequired ? 'pending' : review.decision === 'deny' ? 'denied' : review.decision === 'allow' && !incomplete ? 'allowed' : 'pending';
        reason = humanRequired ? '먼저 묻기 지침에 해당해 직접 결정이 필요합니다.' : `독립 검토(${settings.reviewProvider}): ${String(safeToolValue(review.reason)).slice(0, 1200)}`;
        const proposedRule = typeof review.proposedRule === 'string' ? normalizeReviewInstructions([review.proposedRule.replace(/\s+/g, ' ')])[0] : undefined;
        if (proposedRule) reviewerProposal = JSON.stringify({ rule: proposedRule, ...(typeof review.replacesRule === 'string' ? { replaces: maskToolText(review.replacesRule.slice(0, 1000)) } : {}) });
      }
      audit(input.sessionId, null, `independent-review:${status}`);
    }
    const now = new Date();
    const row: RequestRow = { id: randomUUID(), session_id: input.sessionId, turn_id: input.turnId, tool: input.tool, risk: input.risk, fingerprint, preview, status, reason, created_at: now.toISOString(), expires_at: new Date(now.getTime() + 10 * 60_000).toISOString(), resolved_at: status === 'pending' ? null : now.toISOString(), draft: draft && JSON.stringify(draft), edited: null, proposal: reviewerProposal };
    db.prepare('INSERT INTO approval_requests(id,session_id,turn_id,tool,risk,fingerprint,preview,status,reason,created_at,expires_at,resolved_at,draft,edited,proposal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(row.id,row.session_id,row.turn_id,row.tool,row.risk,row.fingerprint,row.preview,row.status,row.reason,row.created_at,row.expires_at,row.resolved_at,row.draft,row.edited,row.proposal);
    audit(row.session_id, row.id, row.status);
    if (localAutonomy) audit(row.session_id, row.id, 'local-write:allowed');
    if (hostAutonomy) audit(row.session_id, row.id, `host-autonomy:${hostAutonomy}`);
    if (status !== 'pending') { publish(row); return { status: status as ReviewResult['status'], input: input.input }; }
    return new Promise<ReviewResult>(resolve => {
      const onAbort = () => entry.finish('cancelled', '실행이 취소되었습니다');
      const timer = setTimeout(() => entry.finish('expired', '응답 시간이 지났습니다'), 10 * 60_000);
      timer.unref();
      // entry.input becomes the human-edited input when the resolver applies draft edits.
      const entry: PendingRequest = { input: input.input, fields, finish(result, reason) {
        if (!pending.delete(row.id)) return;
        clearTimeout(timer); input.signal?.removeEventListener('abort', onAbort);
        row.status = result; row.reason = reason; row.resolved_at = new Date().toISOString();
        db.prepare('UPDATE approval_requests SET status=?,reason=?,resolved_at=? WHERE id=?').run(result, reason, row.resolved_at, row.id);
        audit(row.session_id, row.id, result); publish(row); resolve({ status: result as ReviewResult['status'], input: entry.input });
      } };
      pending.set(row.id, entry);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      if (input.signal?.aborted) onAbort(); else publish(row);
    });
  };
  context.app.get('/api/approvals', route((req, res) => {
    const sessionId = String(req.query.sessionId ?? ''); requireSession(context, sessionId);
    const settings = policy(sessionId);
    const requests = (db.prepare("SELECT * FROM approval_requests WHERE session_id=? AND (status='pending' OR id IN (SELECT id FROM approval_requests WHERE session_id=? ORDER BY created_at DESC LIMIT 200)) ORDER BY status='pending' DESC,created_at DESC").all(sessionId, sessionId) as unknown as RequestRow[]).map(row => publicRequest(row, settings.allowInstructions));
    const rules = db.prepare('SELECT id,tool,risk,preview,decision,created_at AS createdAt FROM approval_rules WHERE session_id=? ORDER BY created_at DESC').all(sessionId);
    res.json({ requests, rules, policy: settings, allowAll: allowAll(), botName: context.store.get(sessionId)?.title ?? '', reviewing: [...reviewing.values()].filter(active => active.sessionId === sessionId).map(active => ({ turnId: active.turnId, tool: active.tool, provider: active.provider })) });
  }));
  context.app.put('/api/approvals/global', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    if (typeof req.body?.allowAll !== 'boolean') throw new FeatureError(400, 'allowAll must be boolean.');
    db.prepare("INSERT INTO approval_settings(key,value) VALUES('allow_all',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(req.body.allowAll ? '1' : '0');
    audit(sessionId, null, `global:allowAll=${req.body.allowAll}`);
    context.changed('approvals');
    res.json({ allowAll: allowAll() });
  }));
  context.app.post('/api/approvals/:id/resolve', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    const row = get(String(req.params.id));
    if (!row || row.session_id !== sessionId) throw new FeatureError(404, 'Approval not found.');
    const decision = req.body?.decision;
    if (!['allow-once', 'deny', 'always'].includes(decision)) throw new FeatureError(400, 'Invalid decision.');
    const active = pending.get(row.id);
    if (row.status !== 'pending' || !active) throw new FeatureError(409, 'Approval is no longer pending.');
    if (Date.parse(row.expires_at) <= Date.now()) { active.finish('expired', '응답 시간이 지났습니다'); throw new FeatureError(409, '승인 응답 시간이 지났습니다.'); }
    let { fingerprint, preview } = row;
    if (req.body?.input !== undefined) {
      if (decision === 'deny') throw new FeatureError(400, 'Edited input cannot be submitted with a denial.');
      const { input, edited } = applyDraftEdits(active.input, active.fields, req.body.input);
      if (edited.length) {
        // The edited input is the authorized input: new fingerprint, preview, draft values, and audit entry.
        const serialized = canonical(input);
        if (Buffer.byteLength(serialized) > 65536) throw new FeatureError(413, 'Tool input exceeds the review limit (64 KiB).');
        fingerprint = createHash('sha256').update(serialized).digest('hex');
        preview = JSON.stringify(input, null, 2);
        const draft = JSON.parse(row.draft!) as DraftState;
        draft.fields = draft.fields.map(field => edited.includes(field.key) ? { ...field, value: input[field.key] as DraftValue } : field);
        db.prepare('UPDATE approval_requests SET fingerprint=?,preview=?,draft=?,edited=? WHERE id=?').run(fingerprint, preview, JSON.stringify(draft), JSON.stringify(edited), row.id);
        audit(sessionId, row.id, `edited:${edited.join(',')}:sha256=${fingerprint}`);
        active.input = input;
      }
    }
    const currentRule = db.prepare('SELECT decision FROM approval_rules WHERE session_id=? AND tool=? AND risk=? AND fingerprint=?').get(sessionId, row.tool, row.risk, fingerprint) as { decision: string } | undefined;
    if (decision !== 'deny' && currentRule?.decision === 'deny') { active.finish('denied', '저장된 거절 규칙(같은 입력)'); throw new FeatureError(409, '같은 입력을 거절하는 저장된 규칙이 있어 허용할 수 없습니다.'); }
    if (decision === 'always') {
      db.prepare('INSERT INTO approval_rules VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,tool,risk,fingerprint) DO UPDATE SET decision=excluded.decision,preview=excluded.preview').run(randomUUID(), sessionId, row.tool, row.risk, fingerprint, preview, 'allow', new Date().toISOString());
      audit(sessionId, row.id, 'exact-rule:allow');
    }
    active.finish(decision === 'deny' ? 'denied' : 'allowed', decision === 'deny' ? '직접 거절' : decision === 'always' ? '직접 허용 (이 입력은 항상 허용)' : '직접 한 번 허용');
    res.json({ request: publicRequest(get(row.id)!, policy(sessionId).allowInstructions) });
  }));
  // Saving a suggested rule is a separate human action; it never resolves an approval, and approving never saves policy.
  context.app.post('/api/approvals/:id/allow-instruction', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    const row = get(String(req.params.id));
    if (!row || row.session_id !== sessionId) throw new FeatureError(404, 'Approval not found.');
    if (typeof req.body?.rule !== 'string' || req.body.replaces !== undefined && typeof req.body.replaces !== 'string') throw new FeatureError(400, 'A rule text is required.');
    const [rule] = normalizeReviewInstructions([req.body.rule.replace(/\s+/g, ' ')]);
    if (!rule) throw new FeatureError(400, 'A rule text is required.');
    const current = policy(sessionId);
    const replaces: string | undefined = req.body.replaces;
    if (replaces !== undefined && !current.allowInstructions.includes(replaces)) throw new FeatureError(409, '바꾸려던 기존 지침이 이미 변경되었습니다. 다시 확인해 주세요.');
    if (replaces === undefined && current.allowInstructions.includes(rule)) { res.json({ policy: current, saved: 'unchanged' }); return; }
    if (replaces === undefined && current.allowInstructions.length >= 20) throw new FeatureError(409, '자동 허용 지침은 최대 20개입니다. 기존 지침을 정리하거나 대체해 주세요.');
    const allowInstructions = normalizeReviewInstructions(replaces === undefined ? [...current.allowInstructions, rule] : current.allowInstructions.map(item => item === replaces ? rule : item));
    db.prepare('INSERT INTO approval_policy(session_id,ask_first,allow_reads,auto_review,review_provider,allow_instructions,ask_first_instructions) VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET allow_instructions=excluded.allow_instructions').run(sessionId, Number(current.askFirst), Number(current.allowReads), Number(current.autoReview), current.reviewProvider, JSON.stringify(allowInstructions), JSON.stringify(current.askFirstInstructions));
    audit(sessionId, row.id, `human-review-instructions:${replaces === undefined ? 'added' : 'replaced'}`);
    context.changed('approvals', sessionId);
    res.json({ policy: policy(sessionId), saved: replaces === undefined ? 'added' : 'replaced' });
  }));
  context.app.put('/api/approvals/policy', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    if (typeof req.body?.askFirst !== 'boolean' || typeof req.body?.allowReads !== 'boolean' || typeof req.body?.autoReview !== 'boolean' || !['claude','codex'].includes(req.body?.reviewProvider)) throw new FeatureError(400, 'Valid policy fields required.');
    const previous = policy(sessionId);
    const allowInstructions = req.body.allowInstructions === undefined ? previous.allowInstructions : normalizeReviewInstructions(req.body.allowInstructions);
    const askFirstInstructions = req.body.askFirstInstructions === undefined ? previous.askFirstInstructions : normalizeReviewInstructions(req.body.askFirstInstructions);
    db.prepare('INSERT INTO approval_policy(session_id,ask_first,allow_reads,auto_review,review_provider,allow_instructions,ask_first_instructions) VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET ask_first=excluded.ask_first,allow_reads=excluded.allow_reads,auto_review=excluded.auto_review,review_provider=excluded.review_provider,allow_instructions=excluded.allow_instructions,ask_first_instructions=excluded.ask_first_instructions').run(sessionId, Number(req.body.askFirst), Number(req.body.allowReads), Number(req.body.autoReview), req.body.reviewProvider, JSON.stringify(allowInstructions), JSON.stringify(askFirstInstructions));
    if (canonical(allowInstructions) !== canonical(previous.allowInstructions) || canonical(askFirstInstructions) !== canonical(previous.askFirstInstructions)) audit(sessionId, null, 'human-review-instructions:updated');
    audit(sessionId, null, `policy:askFirst=${req.body.askFirst},allowReads=${req.body.allowReads},autoReview=${req.body.autoReview},reviewProvider=${req.body.reviewProvider}`); context.changed('approvals', sessionId); res.json({ policy: policy(sessionId) });
  }));
  context.app.post('/api/approvals/rules', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    const row = get(String(req.body?.requestId ?? ''));
    if (!row || row.session_id !== sessionId) throw new FeatureError(404, 'Reviewed input not found.');
    if (!['allow','deny','ask'].includes(req.body?.decision)) throw new FeatureError(400, 'Invalid exact rule decision.');
    db.prepare('INSERT INTO approval_rules VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,tool,risk,fingerprint) DO UPDATE SET decision=excluded.decision').run(randomUUID(), sessionId, row.tool, row.risk, row.fingerprint, row.preview, req.body.decision, new Date().toISOString());
    audit(sessionId, row.id, `exact-rule:${req.body.decision}`); context.changed('approvals', sessionId); res.json({ ok: true });
  }));
  context.app.put('/api/approvals/rules/:id', route((req, res) => {
    const sessionId = String(req.body?.sessionId ?? ''); requireSession(context, sessionId);
    if (!['allow','deny','ask'].includes(req.body?.decision)) throw new FeatureError(400, 'Invalid exact rule decision.');
    const result = db.prepare('UPDATE approval_rules SET decision=? WHERE id=? AND session_id=?').run(req.body.decision, String(req.params.id), sessionId);
    if (!result.changes) throw new FeatureError(404, 'Rule not found.');
    audit(sessionId, null, `rule:${String(req.params.id)}:${req.body.decision}`); context.changed('approvals', sessionId); res.json({ ok: true });
  }));
  context.app.delete('/api/approvals/rules/:id', route((req, res) => {
    const sessionId = String(req.query.sessionId ?? ''); requireSession(context, sessionId);
    const result = db.prepare('DELETE FROM approval_rules WHERE id=? AND session_id=?').run(String(req.params.id),sessionId);
    if (!result.changes) throw new FeatureError(404, 'Rule not found.');
    audit(sessionId, null, `rule:${String(req.params.id)}:deleted`); context.changed('approvals', sessionId); res.json({ ok: true });
  }));
  context.app.get('/api/approvals/audit', route((req, res) => {
    const sessionId = String(req.query.sessionId ?? ''); requireSession(context, sessionId);
    res.json({ audit: db.prepare('SELECT request_id AS requestId,action,at FROM approval_audit WHERE session_id=? ORDER BY id DESC LIMIT 500').all(sessionId) });
  }));
  const off = context.onEvent((sessionId, event) => {
    if (event.type === 'status' && event.status !== 'running') for (const active of reviewing.values()) if (active.sessionId === sessionId && active.turnId === event.turnId) active.abort.abort();
    if (event.type === 'status' && event.status !== 'running') for (const [id, active] of pending) {
      const row = get(id); if (row?.session_id === sessionId && row.turn_id === event.turnId) active.finish('cancelled', '대화 실행이 끝났습니다');
    }
  });
  const cleanup = async (sessionId: string) => {
    for (const [id, active] of pending) if (get(id)?.session_id === sessionId) active.finish('cancelled', '봇이 삭제되었습니다');
    const activeReviews = [...reviewing.values()].filter(active => active.sessionId === sessionId);
    for (const active of activeReviews) active.abort.abort();
    await Promise.all(activeReviews.map(active => active.finished));
  };
  context.beforeDeleteSession.add(cleanup);
  return { approve: async input => (await decide(input, false)).status === 'allowed', review: input => decide(input, true), async close() { closed = true; lifetime.abort(); off(); context.beforeDeleteSession.delete(cleanup); for (const active of pending.values()) active.finish('cancelled', '서비스가 중지되었습니다'); await Promise.all([...reviewing.values()].map(active => active.finished)); } };
}
