// Issues in the app's own GitHub repository, from two places: an error shown in a chat, and a problem talked through
// in a thread ("GitHub에 제보"), where the bot writes the draft in the GJC contribute-pr layout. Nothing is posted on
// its own: the web asks for a draft, the user reads and edits it, and only that text is posted. A second report of the
// same error becomes a comment on the open issue instead of a new one.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Session, SessionEvent } from '../shared/types.js';
import { issueLimits, type IssueDraft, type IssueReport } from '../shared/issues.js';
import { githubApi, githubSlug, run, type GithubOptions } from './dev-updates.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { resourceRoot, sourceCheckout } from './resources.js';
import { redactTokenPatterns } from './secrets.js';
import { installContributionTools } from './contributions.js';

const MESSAGE_CHARS = 6000;
const LAST_STEPS = 5;
const clip = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
/** Hidden line in the issue body that says which error the issue is about. */
const marker = (fingerprint: string) => `<!-- my-bot-error:${fingerprint} -->`;

/** One key per error: secrets, ids, paths and long numbers that differ from run to run are left out. Short numbers (HTTP status, exit code) tell errors apart and stay. */
export function errorFingerprint(message: string): string {
  const shape = redactTokenPatterns(message).toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
    .replace(/(?:[a-z]:)?[\\/][^\s'"`:,)]+/g, '<path>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<id>')
    .replace(/\d{4,}/g, '<n>')
    .replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(shape).digest('hex').slice(0, 12);
}

export interface IssueEnvironment {
  version: string;
  /** Short commit of the source checkout. */
  commit?: string;
  /** e.g. `darwin 24.6.0 arm64`. */
  platform: string;
  /** The user's home folder; written as `~` so the account name stays out of the issue. */
  home?: string;
}

/** Title and body for the error event `eventId`. Carries the error text, when it happened, the steps before it and the app version; never the conversation. */
export function issueDraft(events: SessionEvent[], eventId: number, session: Pick<Session, 'provider' | 'model' | 'resolvedModel'>, environment: IssueEnvironment): { title: string; body: string; fingerprint: string } {
  const error = events.find(event => event.id === eventId);
  if (!error || error.type !== 'error') throw new FeatureError(404, '이 대화의 오류 메시지가 아닙니다.');
  const home = environment.home && environment.home.length > 1 ? environment.home : undefined;
  const scrub = (text: string) => redactTokenPatterns(home ? text.split(home).join('~') : text);
  const message = clip(scrub(error.message).trim(), MESSAGE_CHARS);
  // A streamed tool call is several events until its turn ends; the last one carries the final status.
  const steps = new Map<string, string>();
  for (const event of events) if (event.type === 'tool' && event.turnId === error.turnId && event.id < eventId) steps.set(event.toolId, `\`${event.name.replace(/`/g, '')}\` ${event.status}`);
  const fence = '`'.repeat(Math.max(3, ...[...message.matchAll(/`+/g)].map(match => match[0].length + 1)));
  const model = session.resolvedModel ?? session.model;
  return {
    title: clip(`오류: ${message.split('\n').find(line => line.trim())?.trim() ?? '내용 없음'}`, 120),
    body: [
      '## 오류', '', fence, message, fence, '',
      '## 발생', '',
      `- 시각: ${error.at}`,
      `- 봇: ${session.provider}${model ? ` · ${model}` : ''}`,
      ...(steps.size ? [`- 직전 단계: ${[...steps.values()].slice(-LAST_STEPS).join(' → ')}`] : []),
      '',
      '## 환경', '',
      `- My-bot ${environment.version}${environment.commit ? ` (소스 ${environment.commit})` : ''}`,
      `- ${environment.platform}`,
    ].join('\n'),
    fingerprint: errorFingerprint(error.message),
  };
}

/** The visible request a "GitHub에 제보" press adds to the conversation. */
export const REPORT_REQUEST = 'GitHub 이슈 초안을 써 줘';
/** The GJC contribute-pr sections (buildContributionPrepWorkerPrompt), in Korean. */
export const REPORT_SECTIONS = ['문제 요약', '재현·맥락', '제안 수정', '관련 파일', '실행할 테스트', '불확실성·남은 위험'] as const;
export const REPORT_INSTRUCTIONS = [
  'The user pressed "GitHub에 제보" (report to GitHub) in this conversation. Write a GitHub issue draft about the problem discussed here, for the maintainers of the My-bot app.',
  'Write only the draft. Do not create the issue, call GitHub tools, push or open pull requests: the user reads, edits and posts the draft from the app.',
  'Reply in Korean with nothing but the draft, in exactly this markdown layout:',
  '# <one-line title>',
  ...REPORT_SECTIONS.map(section => `## ${section}`),
  'Under each heading write short "- " lines. Under a heading with nothing known from the conversation write "- 확인하지 못함"; never guess file names or tests.',
  'Leave out secrets, account names, personal data, mail and file contents; describe them instead.',
].join('\n');

/** The bot's last message of turn `turnId`: its first event (the message's key) and its full text. */
function lastReply(events: SessionEvent[], turnId: string): { eventId: number; text: string } | undefined {
  const messages = new Map<string, { eventId: number; text: string }>();
  for (const event of events) {
    if (event.type !== 'text' || event.turnId !== turnId) continue;
    const current = messages.get(event.messageId);
    if (!current) messages.set(event.messageId, { eventId: event.id, text: event.text });
    else current.text = event.mode === 'replace' ? event.text : current.text + event.text;
  }
  return [...messages.values()].sort((a, b) => a.eventId - b.eventId).at(-1);
}

/** Title and body from the draft the bot wrote in turn `turnId`, with the app version added. */
export function replyDraft(events: SessionEvent[], turnId: string, environment: IssueEnvironment): { eventId: number; title: string; body: string } {
  const reply = lastReply(events, turnId);
  if (!reply?.text.trim()) throw new FeatureError(404, '이 실행에서 받은 답변이 없습니다.');
  const home = environment.home && environment.home.length > 1 ? environment.home : undefined;
  const text = redactTokenPatterns(home ? reply.text.split(home).join('~') : reply.text).trim();
  const lines = text.split('\n');
  const heading = lines.findIndex(line => /^#\s+\S/.test(line));
  const title = heading >= 0 ? lines[heading]!.replace(/^#\s+/, '') : lines.find(line => line.trim())!.replace(/^#+\s*/, '');
  const body = (heading >= 0 ? [...lines.slice(0, heading), ...lines.slice(heading + 1)].join('\n') : text).trim();
  return {
    eventId: reply.eventId,
    title: clip(title.trim(), 120),
    body: clip([body, '', '## 환경', '', `- My-bot ${environment.version}${environment.commit ? ` (소스 ${environment.commit})` : ''}`, `- ${environment.platform}`].join('\n'), issueLimits.bodyChars),
  };
}

interface ReportRow { event_id: number; session_id: string; number: number; url: string; duplicate: number; created_at: string }
const fromRow = (row: ReportRow): IssueReport => ({ eventId: Number(row.event_id), sessionId: row.session_id, number: Number(row.number), url: row.url, duplicate: Boolean(row.duplicate), createdAt: row.created_at });

export interface IssueReportOptions {
  /** The git checkout whose `origin` is the repository issues go to (default: the checkout the app was built from); null when there is none. */
  root?: string | null;
  github?: GithubOptions;
  home?: string;
}

export function installIssueReports(context: FeatureContext, options: IssueReportOptions = {}): FeatureService {
  const { app, store } = context;
  const { db } = store;
  const root = options.root === undefined ? sourceCheckout() : options.root;
  installContributionTools(context, root ?? resourceRoot(), options.github);
  const exec = options.github?.run ?? run;
  // The report goes with its error message: deleting the conversation or its events removes it.
  db.exec(`CREATE TABLE IF NOT EXISTS issue_reports(
    event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, url TEXT NOT NULL, duplicate INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS issue_reports_session ON issue_reports(session_id);`);
  /** Error events being posted right now; a second click must not post twice. */
  const posting = new Set<number>();

  async function repository(): Promise<string> {
    if (!root) throw new FeatureError(409, '이 앱은 소스 폴더 없이 실행 중이라 이슈를 올릴 GitHub 저장소를 알 수 없습니다.');
    const slug = githubSlug(await exec('git', ['remote', 'get-url', 'origin'], root).catch(() => ''));
    if (!slug) throw new FeatureError(409, '소스 폴더의 origin이 GitHub 저장소가 아니라 이슈를 올릴 수 없습니다.');
    return slug;
  }
  async function github<T>(apiPath: string, body?: unknown): Promise<T> {
    try { return await githubApi<T>(root!, apiPath, options.github, body); }
    catch (error) { throw new FeatureError(502, `GitHub 요청에 실패했습니다: ${error instanceof Error ? error.message : String(error)}. GitHub CLI(gh auth login) 또는 git 로그인과 저장소 권한을 확인하세요.`); }
  }
  /** The newest open issue about the same error, if one of the 100 newest open issues is. */
  async function openIssue(slug: string, fingerprint: string): Promise<{ number: number; url: string } | undefined> {
    const issues = await github<{ number: number; html_url: string; body?: string | null; pull_request?: unknown }[]>(`repos/${slug}/issues?state=open&per_page=100&sort=created&direction=desc`);
    const found = issues.find(issue => !issue.pull_request && issue.body?.includes(marker(fingerprint)));
    return found && { number: found.number, url: issueUrl(slug, found.number, found.html_url) };
  }
  /** GitHub's own link when it is one, else the issue's address. The web renders this as a link. */
  const issueUrl = (slug: string, number: number, url: unknown) => typeof url === 'string' && url.startsWith(`https://github.com/${slug}/`) ? url : `https://github.com/${slug}/issues/${number}`;
  async function environment(): Promise<IssueEnvironment> {
    const version = await readFile(path.join(root ?? resourceRoot(), 'package.json'), 'utf8').then(text => String((JSON.parse(text) as { version?: unknown }).version ?? 'unknown'), () => 'unknown');
    const commit = root ? await exec('git', ['rev-parse', '--short', 'HEAD'], root).then(out => out.trim(), () => '') : '';
    return { version, ...(commit ? { commit } : {}), platform: `${process.platform} ${os.release()} ${process.arch}`, home: options.home ?? os.homedir() };
  }
  function target(sessionId: unknown, eventId: unknown): { sessionId: string; eventId: number } {
    if (typeof sessionId !== 'string') throw new FeatureError(400, '대화를 선택하세요.');
    requireSession(context, sessionId);
    const id = Number(eventId);
    if (!Number.isSafeInteger(id) || id < 1) throw new FeatureError(400, '메시지를 선택하세요.');
    return { sessionId, eventId: id };
  }
  const reported = (eventId: number) => db.prepare('SELECT * FROM issue_reports WHERE event_id=?').get(eventId) as unknown as ReportRow | undefined;

  app.get('/api/issues', route((req, res) => {
    const sessionId = String(req.query.sessionId ?? '');
    requireSession(context, sessionId);
    res.json({ reports: (db.prepare('SELECT * FROM issue_reports WHERE session_id=? ORDER BY event_id').all(sessionId) as unknown as ReportRow[]).map(fromRow) });
  }));

  app.get('/api/issues/draft', route(async (req, res) => {
    const { sessionId, eventId } = target(req.query.sessionId, req.query.eventId);
    const { title, body, fingerprint } = issueDraft(store.events(sessionId), eventId, store.get(sessionId)!, await environment());
    const repo = await repository();
    const existing = await openIssue(repo, fingerprint);
    res.json({ draft: { repo, title, body, ...(existing ? { existing } : {}) } satisfies IssueDraft });
  }));

  /** A posted draft: which message it is about and the text the user confirmed. */
  function posted(body: unknown): { sessionId: string; eventId: number; title: string; body: string } {
    const input = body as Record<string, unknown> | undefined;
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['sessionId', 'eventId', 'title', 'body'].includes(key))) throw new FeatureError(400, '올바른 이슈 요청이 필요합니다.');
    const { sessionId, eventId } = target(input.sessionId, input.eventId);
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > issueLimits.titleChars) throw new FeatureError(400, `제목은 1~${issueLimits.titleChars}자로 입력하세요.`);
    if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > issueLimits.bodyChars) throw new FeatureError(400, `내용은 1~${issueLimits.bodyChars.toLocaleString('ko-KR')}자로 입력하세요.`);
    return { sessionId, eventId, title: input.title, body: input.body };
  }
  function record(report: IssueReport): void {
    // The issue exists on GitHub either way; a conversation deleted while it was posted has no row to hang the record on.
    if (!store.get(report.sessionId) || context.deletingSessions.has(report.sessionId)) return;
    db.prepare('INSERT OR REPLACE INTO issue_reports(event_id,session_id,number,url,duplicate,created_at) VALUES (?,?,?,?,?,?)').run(report.eventId, report.sessionId, report.number, report.url, Number(report.duplicate), report.createdAt);
    context.changed('issues', report.sessionId);
  }

  app.post('/api/issues', route(async (req, res) => {
    const input = posted(req.body);
    const { sessionId, eventId } = input;
    const error = store.events(sessionId).find(event => event.id === eventId);
    if (!error || error.type !== 'error') throw new FeatureError(404, '이 대화의 오류 메시지가 아닙니다.');
    if (reported(eventId)) throw new FeatureError(409, '이미 이슈로 등록한 오류입니다.');
    if (posting.has(eventId)) throw new FeatureError(409, '이 오류를 등록하는 중입니다.');
    posting.add(eventId);
    try {
      const repo = await repository();
      const fingerprint = errorFingerprint(error.message);
      // The user may have typed or pasted a secret into the draft; token-shaped text never leaves.
      const title = redactTokenPatterns(input.title.trim()), body = redactTokenPatterns(input.body.trim());
      const existing = await openIssue(repo, fingerprint);
      let report: IssueReport;
      if (existing) {
        const comment = await github<{ html_url?: string }>(`repos/${repo}/issues/${existing.number}/comments`, { body });
        report = { eventId, sessionId, number: existing.number, url: issueUrl(repo, existing.number, comment.html_url), duplicate: true, createdAt: new Date().toISOString() };
      } else {
        // GitHub drops the label for accounts that may not set labels; the issue is still created.
        const created = await github<{ number?: number; html_url?: string }>(`repos/${repo}/issues`, { title, body: `${body}\n\n${marker(fingerprint)}`, labels: ['bug'] });
        if (!Number.isSafeInteger(created.number)) throw new FeatureError(502, 'GitHub이 이슈 번호를 돌려주지 않았습니다.');
        report = { eventId, sessionId, number: created.number!, url: issueUrl(repo, created.number!, created.html_url), duplicate: false, createdAt: new Date().toISOString() };
      }
      record(report);
      res.status(201).json({ report });
    } finally { posting.delete(eventId); }
  }));

  // "GitHub에 제보": the bot writes the draft as a visible turn of the conversation, so the user can ask it to change
  // the draft before posting. The web opens the draft once that turn completes.
  app.post('/api/issues/report-turn', route(async (req, res) => {
    const input = req.body as Record<string, unknown> | undefined;
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'sessionId') || typeof input.sessionId !== 'string') throw new FeatureError(400, '대화를 선택하세요.');
    requireSession(context, input.sessionId);
    res.status(202).json(await context.submit(input.sessionId, REPORT_REQUEST, { source: 'user', modelInstructions: REPORT_INSTRUCTIONS }));
  }));

  app.get('/api/issues/reply-draft', route(async (req, res) => {
    const sessionId = String(req.query.sessionId ?? ''), turnId = String(req.query.turnId ?? '');
    requireSession(context, sessionId);
    if (!turnId) throw new FeatureError(400, '초안을 쓴 실행을 선택하세요.');
    const { eventId, title, body } = replyDraft(store.events(sessionId), turnId, await environment());
    res.json({ eventId, draft: { repo: await repository(), title, body } satisfies IssueDraft });
  }));

  app.post('/api/issues/reply', route(async (req, res) => {
    const { sessionId, eventId, ...input } = posted(req.body);
    const reply = store.events(sessionId).find(event => event.id === eventId);
    if (!reply || reply.type !== 'text') throw new FeatureError(404, '이 대화의 봇 답변이 아닙니다.');
    if (reported(eventId)) throw new FeatureError(409, '이미 이슈로 등록한 답변입니다.');
    if (posting.has(eventId)) throw new FeatureError(409, '이 답변을 등록하는 중입니다.');
    posting.add(eventId);
    try {
      const repo = await repository();
      const created = await github<{ number?: number; html_url?: string }>(`repos/${repo}/issues`, { title: redactTokenPatterns(input.title.trim()), body: redactTokenPatterns(input.body.trim()) });
      if (!Number.isSafeInteger(created.number)) throw new FeatureError(502, 'GitHub이 이슈 번호를 돌려주지 않았습니다.');
      const report: IssueReport = { eventId, sessionId, number: created.number!, url: issueUrl(repo, created.number!, created.html_url), duplicate: false, createdAt: new Date().toISOString() };
      record(report);
      res.status(201).json({ report });
    } finally { posting.delete(eventId); }
  }));

  return { close() {} };
}
