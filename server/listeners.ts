import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FeatureError, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { platformSecrets, type SecretStorage } from './secrets.js';
import { ghCliToken } from './gh-cli.js';
import { automationApi } from './automation.js';
import { eventsApi } from './events.js';
import { registerHealthSource } from './initiative.js';
import type { GithubPluginAccount } from './connectors.js';
import { providerEvents, type ListenerConnection, type ProviderEvent, type Routine } from '../shared/automation.js';

/**
 * Provider-connected routine triggers without public ingress: GitHub REST is polled
 * locally with persisted cursors; every event goes through automation's dedupe/filter/64 KiB/one-active-run
 * and approval-gated dispatch. Tokens live only in Keychain (and an in-memory cache) and never reach prompts.
 */
const storedConnectionSchema = z.object({
  id: z.string(), provider: z.literal('github'), label: z.string(), account: z.string().nullable(), workspace: z.string().nullable(),
  grants: z.array(z.object({ id: z.string(), name: z.string() })), grantsTruncated: z.boolean(), scopes: z.array(z.string()).nullable(),
  credentialSource: z.enum(['plugin', 'token', 'gh-cli']), pluginAccountId: z.string().nullable().default(null), error: z.string().nullable(), authFailed: z.boolean(),
  lastCheckedAt: z.string().nullable(), lastPolledAt: z.string().nullable(), lastEventAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
type StoredConnection = z.infer<typeof storedConnectionSchema>;
export interface ListenerDeps {
  vault?: SecretStorage;
  fetch?: typeof fetch;
  /** Returns the GitHub CLI token; only called after explicit user consent. */
  ghToken?: () => Promise<string>;
  /** Connected GitHub plugin accounts; each becomes an event connection without a separate credential. */
  githubAccounts?: () => GithubPluginAccount[];
  /** Poll cadence per connection; default 60 s. */
  pollMs?: number;
  /** Disable the background timer (tests drive pollNow). */
  autoPoll?: boolean;
}
class ProviderError extends Error {
  constructor(message: string, readonly auth = false) { super(message); }
}
const now = () => new Date().toISOString();
const clip = (value: unknown, max: number): string | null => typeof value !== 'string' ? null : value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
const isoOrNull = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const repoPattern = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PLUGIN_SIGNED_OUT = '연결 → 내 앱 → GitHub의 로그인이 끊겼습니다. 연결 → 내 앱 → GitHub에서 다시 로그인하세요.';
const PLUGIN_MANAGED = '연결 → 내 앱 → GitHub 로그인으로 연결된 계정입니다. 연결 → 내 앱 → GitHub에서 로그아웃하거나 다시 로그인하세요.';

interface GithubUser { login?: string }
interface GithubIssue {
  id: number; number: number; title: string; state: string; html_url: string; body?: string | null; user?: GithubUser | null;
  labels?: ({ name?: string } | string)[]; assignees?: GithubUser[] | null; created_at: string; updated_at: string; closed_at?: string | null; pull_request?: unknown;
  draft?: boolean; merged_at?: string | null; base?: { ref?: string }; head?: { ref?: string };
}
interface GithubComment { id: number; html_url: string; issue_url: string; body?: string | null; user?: GithubUser | null; created_at: string; updated_at: string }
interface GithubEvent { id: string; type: string; actor?: GithubUser | null; created_at: string; payload?: unknown }
interface GithubNotification { id: string; reason: string; unread: boolean; updated_at: string; subject?: { title?: string; type?: string; url?: string | null }; repository?: { full_name?: string } }

async function githubRequest(fetcher: typeof fetch, token: string, path: string): Promise<{ data: unknown; headers: Headers }> {
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com${path}`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'My-bot-local' }, signal: AbortSignal.timeout(20000) });
  } catch { throw new ProviderError('Network error reaching GitHub.'); }
  if (response.status === 401) throw new ProviderError('GitHub rejected the token (revoked or expired). Reconnect the account.', true);
  if (!response.ok) {
    let detail = '';
    try { const body = await response.json() as { message?: unknown }; detail = typeof body.message === 'string' ? body.message.slice(0, 200) : ''; } catch { /* non-JSON error body */ }
    if ((response.status === 403 || response.status === 429) && response.headers.get('x-ratelimit-remaining') === '0') throw new ProviderError('GitHub API rate limit reached; polling resumes after the reset.');
    throw new ProviderError(`GitHub ${response.status}${detail ? `: ${detail}` : ''} (${path.split('?')[0]})`);
  }
  return { data: await response.json(), headers: response.headers };
}
const array = <T>(value: unknown, label: string): T[] => {
  if (!Array.isArray(value)) throw new ProviderError(`${label}: unexpected response.`);
  return value as T[];
};
const repoPath = (repo: string) => repo.split('/').map(encodeURIComponent).join('/');
const githubAction = (item: GithubIssue) => item.merged_at && item.merged_at === item.updated_at ? 'merged' : item.state === 'closed' && item.closed_at === item.updated_at ? 'closed' : item.created_at === item.updated_at ? 'opened' : 'updated';
const githubItem = (item: GithubIssue) => ({
  number: item.number, title: clip(item.title, 1000), state: item.state, url: item.html_url, author: item.user?.login ?? null,
  labels: (item.labels ?? []).map(label => typeof label === 'string' ? label : label.name ?? '').filter(Boolean),
  assignees: (item.assignees ?? []).map(user => user.login ?? '').filter(Boolean), body: clip(item.body, 8000),
  createdAt: item.created_at, updatedAt: item.updated_at, closedAt: item.closed_at ?? null,
});

/** Fetch provider events at or after `cursor`, ascending by occurrence. */
async function fetchEvents(fetcher: typeof fetch, token: string, event: string, source: string, cursor: string): Promise<ProviderEvent[]> {
  const since = encodeURIComponent(cursor);
  const after = Date.parse(cursor);
  const events: ProviderEvent[] = [];
  if (event !== 'notifications' && !repoPattern.test(source)) throw new ProviderError('GitHub source must be owner/repository.');
  if (event === 'issues') {
    const { data } = await githubRequest(fetcher, token, `/repos/${repoPath(source)}/issues?state=all&sort=updated&direction=asc&per_page=100&since=${since}`);
    for (const item of array<GithubIssue>(data, 'GitHub issues')) {
      if (item.pull_request || Date.parse(item.updated_at) < after) continue;
      const action = githubAction(item);
      events.push({ key: `issue:${item.id}:${item.updated_at}`, provider: 'github', type: `issue.${action}`, sender: item.user?.login ?? null, source, occurredAt: isoOrNull(item.updated_at) ?? now(), payload: { action, repository: source, issue: githubItem(item) } });
    }
  } else if (event === 'pull_request') {
    // The pulls API has no `since`; page newest-first until items predate the cursor (bounded to 3 pages per poll).
    for (let page = 1; page <= 3; page++) {
      const { data } = await githubRequest(fetcher, token, `/repos/${repoPath(source)}/pulls?state=all&sort=updated&direction=desc&per_page=50&page=${page}`);
      const items = array<GithubIssue>(data, 'GitHub pull requests');
      for (const item of items) {
        if (Date.parse(item.updated_at) < after) continue;
        const action = githubAction(item);
        events.push({ key: `pull:${item.id}:${item.updated_at}`, provider: 'github', type: `pull_request.${action}`, sender: item.user?.login ?? null, source, occurredAt: isoOrNull(item.updated_at) ?? now(), payload: { action, repository: source, pull_request: { ...githubItem(item), draft: item.draft ?? false, merged: Boolean(item.merged_at), base: item.base?.ref ?? null, head: item.head?.ref ?? null } } });
      }
      if (items.length < 50 || items.some(item => Date.parse(item.updated_at) < after)) break;
    }
  } else if (event === 'issue_comment') {
    const { data } = await githubRequest(fetcher, token, `/repos/${repoPath(source)}/issues/comments?sort=updated&direction=asc&per_page=100&since=${since}`);
    for (const item of array<GithubComment>(data, 'GitHub comments')) {
      if (Date.parse(item.updated_at) < after) continue;
      const action = item.created_at === item.updated_at ? 'created' : 'edited';
      events.push({ key: `comment:${item.id}:${item.updated_at}`, provider: 'github', type: `issue_comment.${action}`, sender: item.user?.login ?? null, source, occurredAt: isoOrNull(item.updated_at) ?? now(), payload: { action, repository: source, comment: { id: item.id, url: item.html_url, issueNumber: Number(item.issue_url.split('/').pop()) || null, author: item.user?.login ?? null, body: clip(item.body, 8000), createdAt: item.created_at, updatedAt: item.updated_at } } });
    }
  } else if (event === 'repo_events') {
    const { data } = await githubRequest(fetcher, token, `/repos/${repoPath(source)}/events?per_page=100`);
    for (const item of array<GithubEvent>(data, 'GitHub events')) {
      if (Date.parse(item.created_at) < after) continue;
      const raw = JSON.stringify(item.payload ?? {});
      events.push({ key: `event:${item.id}`, provider: 'github', type: item.type, sender: item.actor?.login ?? null, source, occurredAt: isoOrNull(item.created_at) ?? now(), payload: { repository: source, eventId: item.id, actor: item.actor?.login ?? null, payload: raw.length <= 32768 ? item.payload ?? {} : { truncated: true, preview: raw.slice(0, 8000) } } });
    }
  } else if (event === 'notifications') {
    const { data } = await githubRequest(fetcher, token, `/notifications?all=false&per_page=50&since=${since}`);
    for (const item of array<GithubNotification>(data, 'GitHub notifications')) {
      if (Date.parse(item.updated_at) < after) continue;
      events.push({ key: `notification:${item.id}:${item.updated_at}`, provider: 'github', type: `notification.${item.reason}`, sender: null, source: item.repository?.full_name ?? '', occurredAt: isoOrNull(item.updated_at) ?? now(), payload: { reason: item.reason, unread: item.unread, repository: item.repository?.full_name ?? null, subject: { title: clip(item.subject?.title, 1000), type: item.subject?.type ?? null, apiUrl: item.subject?.url ?? null }, updatedAt: item.updated_at } });
    }
  } else throw new ProviderError(`Unsupported GitHub event ${event}.`);
  return events.sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
}

async function inspectAccount(fetcher: typeof fetch, token: string): Promise<Pick<StoredConnection, 'account' | 'workspace' | 'grants' | 'grantsTruncated' | 'scopes'>> {
  const user = await githubRequest(fetcher, token, '/user');
  const login = user.data && typeof user.data === 'object' && 'login' in user.data ? user.data.login : undefined;
  if (typeof login !== 'string') throw new ProviderError('GitHub did not return an account for this token.');
  const scopes = user.headers.get('x-oauth-scopes');
  const repos = await githubRequest(fetcher, token, '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member');
  return {
    account: login, workspace: null, scopes: scopes === null ? null : scopes.split(',').map(scope => scope.trim()).filter(Boolean),
    grants: array<{ full_name?: string; private?: boolean }>(repos.data, 'GitHub repositories').filter(repo => typeof repo.full_name === 'string').map(repo => ({ id: repo.full_name!, name: `${repo.full_name}${repo.private ? ' (private)' : ''}` })),
    grantsTruncated: /rel="next"/.test(repos.headers.get('link') ?? ''),
  };
}

export function installListeners(context: FeatureContext, deps: ListenerDeps = {}): FeatureService & { pollNow(connectionId?: string): Promise<void> } {
  const { db } = context.store;
  const vault = deps.vault ?? platformSecrets(context.store);
  const fetcher = deps.fetch ?? fetch;
  const pollMs = deps.pollMs ?? 60000;
  db.exec(`CREATE TABLE IF NOT EXISTS listener_connections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS listener_cursors (key TEXT PRIMARY KEY, connection_id TEXT NOT NULL, cursor TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);`);
  const tokens = new Map<string, string>();
  const pluginAccounts = deps.githubAccounts ?? (() => []);
  /** Plugin token GitHub last rejected per connection: a new login (a different token) clears the failure. */
  const rejectedPluginTokens = new Map<string, string>();
  const backoff = new Map<string, { until: number; failures: number }>();
  const inFlight = new Set<string>();
  let closed = false;
  const list = (): StoredConnection[] => db.prepare('SELECT data FROM listener_connections ORDER BY rowid').all().map(row => storedConnectionSchema.parse(JSON.parse(String(row.data))));
  const find = (id: string): StoredConnection | undefined => list().find(connection => connection.id === id);
  const get = (id: string): StoredConnection => {
    const connection = find(id);
    if (!connection) throw new FeatureError(404, 'Event connection not found.');
    return connection;
  };
  const save = (connection: StoredConnection) => {
    connection.updatedAt = now();
    db.prepare('INSERT INTO listener_connections(id,provider,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(connection.id, connection.provider, JSON.stringify(connection));
    context.changed('listeners');
  };
  const subscribed = (connectionId: string): Routine[] => automationApi(context).eventRoutines().filter(routine => routine.schedule.kind === 'provider' && routine.schedule.connectionId === connectionId);
  const view = (connection: StoredConnection): ListenerConnection => {
    const subscriptions = subscribed(connection.id).length;
    const { authFailed, pluginAccountId, ...rest } = connection;
    return { ...rest, subscriptions, state: authFailed ? 'disconnected' : connection.error ? 'error' : subscriptions ? 'listening' : 'idle' };
  };
  const pluginToken = (connection: StoredConnection): string | undefined => pluginAccounts().find(account => account.accountId === connection.pluginAccountId)?.token;
  const credential = async (id: string): Promise<string> => {
    const connection = find(id);
    if (connection?.credentialSource === 'plugin') {
      const token = pluginToken(connection);
      if (!token) throw new ProviderError(PLUGIN_SIGNED_OUT, true);
      return token;
    }
    const cached = tokens.get(id);
    if (cached) return cached;
    const stored = await vault.get<{ token?: unknown }>(`listener-${id}`);
    if (typeof stored?.token !== 'string') throw new ProviderError('Stored credential is missing. Reconnect the account.', true);
    tokens.set(id, stored.token);
    return stored.token;
  };
  const readToken = async (body: Record<string, unknown>): Promise<{ token: string; source: StoredConnection['credentialSource'] }> => {
    if (body.importGhToken === true) {
      if (body.confirmed !== true) throw new FeatureError(400, 'Explicit consent is required to import the GitHub CLI token.');
      return { token: await (deps.ghToken ?? ghCliToken)(), source: 'gh-cli' };
    }
    const token = body.token;
    if (typeof token !== 'string' || token.trim().length < 8 || token.length > 4096 || /\s/.test(token.trim())) throw new FeatureError(400, 'Paste a GitHub personal access token.');
    return { token: token.trim(), source: 'token' };
  };
  const inspect = async (token: string) => {
    try { return await inspectAccount(fetcher, token); }
    catch (error) { throw new FeatureError(error instanceof ProviderError && error.auth ? 401 : 502, error instanceof Error ? error.message : 'Account check failed.'); }
  };
  /**
   * Every connected Connections → GitHub account is an event connection by default: linked here without asking for a token,
   * marked disconnected while that login is gone, and back as soon as the user signs in again. An account already added
   * with its own token keeps that connection instead of gaining a second one.
   */
  const coveredPluginLogins = new Map<string, { token: string; login: string }>();
  let linking: Promise<void> | undefined;
  const linkPluginAccounts = (): Promise<void> => linking ??= (async () => {
    const accounts = pluginAccounts();
    for (const account of accounts) {
      if (closed) return;
      const linked = list().find(connection => connection.credentialSource === 'plugin' && connection.pluginAccountId === account.accountId);
      if (linked) {
        const rejected = rejectedPluginTokens.get(linked.id);
        if (linked.authFailed && (linked.error === PLUGIN_SIGNED_OUT || (rejected !== undefined && rejected !== account.token))) {
          rejectedPluginTokens.delete(linked.id); backoff.delete(linked.id);
          save({ ...linked, authFailed: false, error: null });
        }
        continue;
      }
      // The same GitHub login already connected here (a token or gh CLI connection) is not linked twice. The plugin may
      // not know its login name, so a login looked up once is remembered for this token while that connection exists.
      const connected = (login: string | null | undefined) => Boolean(login) && list().some(connection => connection.account === login && !connection.authFailed);
      const covered = coveredPluginLogins.get(account.accountId);
      if (connected(account.identity) || (covered?.token === account.token && connected(covered.login))) continue;
      let inspected: Awaited<ReturnType<typeof inspectAccount>>;
      try { inspected = await inspectAccount(fetcher, account.token); } catch { continue; } // Retried on the next sync.
      if (closed || list().some(connection => connection.credentialSource === 'plugin' && connection.pluginAccountId === account.accountId)) continue;
      if (connected(inspected.account)) { coveredPluginLogins.set(account.accountId, { token: account.token, login: inspected.account! }); continue; }
      coveredPluginLogins.delete(account.accountId);
      save({ id: randomUUID(), provider: 'github', label: `GitHub · ${inspected.account ?? account.identity}`, ...inspected, credentialSource: 'plugin', pluginAccountId: account.accountId, error: null, authFailed: false, lastCheckedAt: now(), lastPolledAt: null, lastEventAt: null, createdAt: now(), updatedAt: now() });
    }
    for (const connection of list()) {
      if (connection.credentialSource !== 'plugin' || connection.authFailed || accounts.some(account => account.accountId === connection.pluginAccountId)) continue;
      save({ ...connection, authFailed: true, error: PLUGIN_SIGNED_OUT });
    }
  })().finally(() => { linking = undefined; });

  const pollConnection = async (connection: StoredConnection) => {
    const routines = subscribed(connection.id);
    if (!routines.length || connection.authFailed) return;
    const groups = new Map<string, { event: string; source: string; routines: Routine[] }>();
    for (const routine of routines) {
      if (routine.schedule.kind !== 'provider') continue;
      const key = `${connection.id}|${routine.schedule.event}|${routine.schedule.source}`;
      const group = groups.get(key) ?? { event: routine.schedule.event, source: routine.schedule.source, routines: [] };
      group.routines.push(routine); groups.set(key, group);
    }
    const errors: string[] = [];
    let lastEventAt = connection.lastEventAt;
    try {
      const token = await credential(connection.id);
      for (const [key, group] of groups) {
        if (closed) return;
        const row = db.prepare('SELECT cursor,paused FROM listener_cursors WHERE key=?').get(key) as { cursor: string; paused: number } | undefined;
        if (!row || row.paused) {
          // A new or resumed subscription starts now: history and events that happened while paused are not replayed.
          db.prepare('INSERT INTO listener_cursors(key,connection_id,cursor,paused,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(key) DO UPDATE SET cursor=excluded.cursor,paused=0,updated_at=excluded.updated_at').run(key, connection.id, now(), now());
          continue;
        }
        try {
          const events = await fetchEvents(fetcher, token, group.event, group.source, row.cursor);
          let cursor = row.cursor;
          const queue = eventsApi(context);
          // Every event is queued for its routines (a busy routine runs it afterwards), so the cursor always moves on;
          // only shutting down leaves it on an event for the next start.
          deliver: for (const event of events) {
            for (const routine of group.routines) {
              const outcome = queue.enqueue(routine, event);
              if (outcome === 'closed') break deliver;
              if (outcome === 'queued') lastEventAt = now();
            }
            if (Date.parse(event.occurredAt) > Date.parse(cursor)) cursor = event.occurredAt;
          }
          db.prepare('UPDATE listener_cursors SET cursor=?,updated_at=? WHERE key=?').run(cursor, now(), key);
        } catch (error) {
          if (error instanceof ProviderError && error.auth) throw error;
          errors.push(`${group.event}${group.source ? ` ${group.source}` : ''}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      const current = find(connection.id); if (!current) return;
      const auth = error instanceof ProviderError && error.auth;
      if (auth) tokens.delete(connection.id);
      if (auth && current.credentialSource === 'plugin') rejectedPluginTokens.set(connection.id, pluginToken(current) ?? '');
      save({ ...current, authFailed: auth || current.authFailed, error: error instanceof Error ? error.message : String(error), lastPolledAt: now() });
      throw error;
    }
    const current = find(connection.id); if (!current) return;
    save({ ...current, error: errors.length ? errors.join(' · ').slice(0, 1000) : null, lastPolledAt: now(), lastEventAt });
    if (errors.length) throw new ProviderError(errors[0]!);
  };
  const markInactiveCursors = () => {
    const active = new Set(automationApi(context).eventRoutines().flatMap(routine => routine.schedule.kind === 'provider' ? [`${routine.schedule.connectionId}|${routine.schedule.event}|${routine.schedule.source}`] : []));
    for (const row of db.prepare('SELECT key FROM listener_cursors WHERE paused=0').all()) if (!active.has(String(row.key))) db.prepare('UPDATE listener_cursors SET paused=1,updated_at=? WHERE key=?').run(now(), String(row.key));
  };
  const pollNow = async (connectionId?: string) => {
    markInactiveCursors();
    for (const connection of list()) {
      if (closed || (connectionId && connection.id !== connectionId) || inFlight.has(connection.id)) continue;
      inFlight.add(connection.id);
      try {
        await pollConnection(connection);
        backoff.delete(connection.id);
      } catch {
        const failures = (backoff.get(connection.id)?.failures ?? 0) + 1;
        backoff.set(connection.id, { failures, until: Date.now() + Math.min(15 * 60000, pollMs * 2 ** failures) });
      } finally { inFlight.delete(connection.id); }
    }
  };
  let timer: NodeJS.Timeout | undefined;
  if (deps.autoPoll !== false) {
    let lastRun = 0;
    timer = setInterval(() => {
      if (closed || !context.isReady() || Date.now() - lastRun < pollMs) return;
      lastRun = Date.now();
      void linkPluginAccounts().catch(() => undefined).then(() => {
        if (closed) return;
        markInactiveCursors();
        for (const connection of list()) {
          const wait = backoff.get(connection.id);
          if (wait && wait.until > Date.now()) continue;
          void pollNow(connection.id);
        }
      });
    }, 5000);
    timer.unref();
  }

  // A GitHub event connection GitHub no longer accepts (or whose Plugins login is gone) is a 다시 연결 card until it works.
  const unregisterHealth = registerHealthSource(context, { id: 'listeners', probe: () => list().filter(connection => connection.authFailed).map(connection => ({ fingerprint: connection.id, title: `GitHub 이벤트 연결 끊김: ${connection.label}`, reason: connection.error ?? 'GitHub가 이 연결을 거절했습니다. 루틴 → 이벤트 소스에서 다시 연결하세요.', target: { surface: 'bot' as const, page: 'routines' as const } })) });
  const unregister = automationApi(context).registerEventSource({
    provider: 'github',
    validate(connectionId, _event, source) {
      const connection = find(connectionId);
      if (!connection) return 'No connected GitHub account with this ID. Connect one under event sources.';
      if (source && !repoPattern.test(source)) return 'GitHub source must be owner/repository.';
      if (source && !connection.grantsTruncated && !connection.grants.some(grant => grant.id === source)) return `${source} is not among the repositories this account can access. Refresh the connection.`;
      return null;
    },
    describe: () => list().map(connection => { const item = view(connection); return { connectionId: item.id, label: item.label, account: item.account, workspace: item.workspace, state: item.state, error: item.error, grants: item.grants.slice(0, 100) }; }),
  });

  const { app } = context;
  app.get('/api/listeners', route(async (_req, res) => {
    await linkPluginAccounts();
    res.json({ connections: list().map(view), events: providerEvents });
  }));
  app.post('/api/listeners', route(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.provider !== 'github') throw new FeatureError(400, 'Provider must be github.');
    const provider = body.provider;
    const { token, source } = await readToken(body);
    const account = await inspect(token);
    const id = randomUUID();
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : `GitHub · ${account.account ?? 'account'}`;
    await vault.set(`listener-${id}`, { token });
    tokens.set(id, token);
    const connection: StoredConnection = { id, provider, label, ...account, credentialSource: source, pluginAccountId: null, error: null, authFailed: false, lastCheckedAt: now(), lastPolledAt: null, lastEventAt: null, createdAt: now(), updatedAt: now() };
    save(connection);
    res.status(201).json({ connection: view(connection) });
  }));
  app.patch('/api/listeners/:id', route(async (req, res) => {
    const connection = get(String(req.params.id));
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.label === 'string' && body.label.trim()) connection.label = body.label.trim().slice(0, 80);
    if (body.token !== undefined || body.importGhToken === true) {
      if (connection.credentialSource === 'plugin') throw new FeatureError(409, PLUGIN_MANAGED);
      const { token, source } = await readToken(body);
      const account = await inspect(token);
      if (connection.account && account.account && connection.account !== account.account) throw new FeatureError(409, `This credential belongs to ${account.account}, not ${connection.account}. Add it as a separate connection instead.`);
      await vault.set(`listener-${connection.id}`, { token });
      tokens.set(connection.id, token);
      Object.assign(connection, account, { credentialSource: source, authFailed: false, error: null, lastCheckedAt: now() });
      backoff.delete(connection.id);
    }
    save(connection);
    res.json({ connection: view(connection) });
  }));
  app.post('/api/listeners/:id/refresh', route(async (req, res) => {
    const connection = get(String(req.params.id));
    tokens.delete(connection.id);
    let token: string;
    try { token = await credential(connection.id); } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      save({ ...connection, authFailed: true, error: message });
      throw new FeatureError(401, message);
    }
    try {
      Object.assign(connection, await inspectAccount(fetcher, token), { authFailed: false, error: null, lastCheckedAt: now() });
    } catch (error) {
      Object.assign(connection, { authFailed: error instanceof ProviderError && error.auth, error: error instanceof Error ? error.message : String(error), lastCheckedAt: now() });
    }
    backoff.delete(connection.id);
    save(connection);
    res.json({ connection: view(connection) });
  }));
  app.post('/api/listeners/:id/poll', route(async (req, res) => {
    const connection = get(String(req.params.id));
    await pollNow(connection.id);
    res.json({ connection: view(get(connection.id)) });
  }));
  app.delete('/api/listeners/:id', route(async (req, res) => {
    const connection = get(String(req.params.id));
    if (connection.credentialSource === 'plugin') throw new FeatureError(409, PLUGIN_MANAGED);
    await vault.delete(`listener-${connection.id}`);
    tokens.delete(connection.id); backoff.delete(connection.id);
    const paused = automationApi(context).pauseRoutinesForConnection(connection.id);
    db.prepare('DELETE FROM listener_cursors WHERE connection_id=?').run(connection.id);
    db.prepare('DELETE FROM listener_connections WHERE id=?').run(connection.id);
    context.changed('listeners');
    res.json({ deleted: true, pausedRoutines: paused });
  }));

  return {
    pollNow,
    close() { closed = true; clearInterval(timer); unregister(); unregisterHealth(); tokens.clear(); },
  };
}
