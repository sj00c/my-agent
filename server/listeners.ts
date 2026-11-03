import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FeatureError, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { platformSecrets, type SecretStorage } from './secrets.js';
import { ghCliToken } from './gh-cli.js';
import { automationApi } from './automation.js';
import { providerEvents, type ListenerConnection, type ListenerGrant, type ProviderEvent, type Routine } from '../shared/automation.js';

/**
 * Provider-connected routine triggers without public ingress: GitHub REST and Linear GraphQL are polled
 * locally with persisted cursors; every event goes through automation's dedupe/filter/64 KiB/one-active-run
 * and approval-gated dispatch. Tokens live only in Keychain (and an in-memory cache) and never reach prompts.
 */
type PolledProvider = ListenerConnection['provider'];
const storedConnectionSchema = z.object({
  id: z.string(), provider: z.enum(['github', 'linear']), label: z.string(), account: z.string().nullable(), workspace: z.string().nullable(),
  grants: z.array(z.object({ id: z.string(), name: z.string() })), grantsTruncated: z.boolean(), scopes: z.array(z.string()).nullable(),
  credentialSource: z.enum(['token', 'gh-cli']), error: z.string().nullable(), authFailed: z.boolean(),
  lastCheckedAt: z.string().nullable(), lastPolledAt: z.string().nullable(), lastEventAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
type StoredConnection = z.infer<typeof storedConnectionSchema>;
export interface ListenerDeps {
  vault?: SecretStorage;
  fetch?: typeof fetch;
  /** Returns the GitHub CLI token; only called after explicit user consent. */
  ghToken?: () => Promise<string>;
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

interface GithubUser { login?: string }
interface GithubIssue {
  id: number; number: number; title: string; state: string; html_url: string; body?: string | null; user?: GithubUser | null;
  labels?: ({ name?: string } | string)[]; assignees?: GithubUser[] | null; created_at: string; updated_at: string; closed_at?: string | null; pull_request?: unknown;
  draft?: boolean; merged_at?: string | null; base?: { ref?: string }; head?: { ref?: string };
}
interface GithubComment { id: number; html_url: string; issue_url: string; body?: string | null; user?: GithubUser | null; created_at: string; updated_at: string }
interface GithubEvent { id: string; type: string; actor?: GithubUser | null; created_at: string; payload?: unknown }
interface GithubNotification { id: string; reason: string; unread: boolean; updated_at: string; subject?: { title?: string; type?: string; url?: string | null }; repository?: { full_name?: string } }
interface LinearPage<T> { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
interface LinearIssue {
  id: string; identifier: string; title: string; description?: string | null; url: string; priority?: number; createdAt: string; updatedAt: string;
  state?: { name?: string; type?: string } | null; creator?: { name?: string } | null; assignee?: { name?: string } | null; labels?: { nodes: { name: string }[] };
}
interface LinearComment { id: string; body?: string | null; url: string; createdAt: string; updatedAt: string; user?: { name?: string } | null; issue?: { identifier?: string; title?: string; url?: string } | null }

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
async function linearRequest<T>(fetcher: typeof fetch, key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetcher('https://api.linear.app/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: key }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000) });
  } catch { throw new ProviderError('Network error reaching Linear.'); }
  const body = await response.json().catch(() => ({})) as { data?: T; errors?: { message?: string; extensions?: { code?: string; type?: string } }[] };
  if (response.status === 401 || body.errors?.some(error => error.extensions?.code === 'AUTHENTICATION_ERROR' || /authenticat/i.test(error.extensions?.type ?? ''))) throw new ProviderError('Linear rejected the API key (revoked or invalid). Reconnect the account.', true);
  if (!response.ok || body.errors?.length || !body.data) throw new ProviderError(`Linear ${response.status}: ${body.errors?.[0]?.message?.slice(0, 200) ?? 'request failed'}`);
  return body.data;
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
async function fetchEvents(fetcher: typeof fetch, connection: StoredConnection, token: string, event: string, source: string, cursor: string): Promise<ProviderEvent[]> {
  const since = encodeURIComponent(cursor);
  const after = Date.parse(cursor);
  const events: ProviderEvent[] = [];
  if (connection.provider === 'github') {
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
  } else {
    const query = event === 'issue'
      ? 'query($team: ID!, $since: DateTimeOrDuration!, $after: String) { page: issues(first: 50, after: $after, orderBy: updatedAt, filter: { team: { id: { eq: $team } }, updatedAt: { gte: $since } }) { nodes { id identifier title description url priority createdAt updatedAt state { name type } creator { name } assignee { name } labels { nodes { name } } } pageInfo { hasNextPage endCursor } } }'
      : event === 'comment'
        ? 'query($team: ID!, $since: DateTimeOrDuration!, $after: String) { page: comments(first: 50, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: $since }, issue: { team: { id: { eq: $team } } } }) { nodes { id body url createdAt updatedAt user { name } issue { identifier title url } } pageInfo { hasNextPage endCursor } } }'
        : undefined;
    if (!query) throw new ProviderError(`Unsupported Linear event ${event}.`);
    let page: string | null = null;
    for (let index = 0; index < 3; index++) {
      const data: { page: LinearPage<LinearIssue & LinearComment> } = await linearRequest(fetcher, token, query, { team: source, since: cursor, after: page });
      for (const node of data.page.nodes) {
        if (Date.parse(node.updatedAt) < after) continue;
        const action = node.createdAt === node.updatedAt ? 'created' : 'updated';
        if (event === 'issue') events.push({ key: `issue:${node.id}:${node.updatedAt}`, provider: 'linear', type: `issue.${action}`, sender: node.creator?.name ?? null, source, occurredAt: isoOrNull(node.updatedAt) ?? now(), payload: { action, issue: { id: node.id, identifier: node.identifier, title: clip(node.title, 1000), url: node.url, state: node.state?.name ?? null, stateType: node.state?.type ?? null, priority: node.priority ?? null, creator: node.creator?.name ?? null, assignee: node.assignee?.name ?? null, labels: node.labels?.nodes.map(label => label.name) ?? [], description: clip(node.description, 8000), createdAt: node.createdAt, updatedAt: node.updatedAt } } });
        else events.push({ key: `comment:${node.id}:${node.updatedAt}`, provider: 'linear', type: `comment.${action}`, sender: node.user?.name ?? null, source, occurredAt: isoOrNull(node.updatedAt) ?? now(), payload: { action, comment: { id: node.id, url: node.url, author: node.user?.name ?? null, body: clip(node.body, 8000), issue: node.issue ? { identifier: node.issue.identifier ?? null, title: clip(node.issue.title, 1000), url: node.issue.url ?? null } : null, createdAt: node.createdAt, updatedAt: node.updatedAt } } });
      }
      if (!data.page.pageInfo.hasNextPage) break;
      page = data.page.pageInfo.endCursor;
    }
  }
  return events.sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
}

async function inspectAccount(fetcher: typeof fetch, provider: PolledProvider, token: string): Promise<Pick<StoredConnection, 'account' | 'workspace' | 'grants' | 'grantsTruncated' | 'scopes'>> {
  if (provider === 'github') {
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
  const data = await linearRequest<{ viewer: { name?: string; email?: string }; organization: { name?: string }; teams: LinearPage<{ id: string; key: string; name: string }> }>(fetcher, token, 'query { viewer { name email } organization { name } teams(first: 100) { nodes { id key name } pageInfo { hasNextPage endCursor } } }');
  return {
    account: data.viewer.email ?? data.viewer.name ?? null, workspace: data.organization.name ?? null, scopes: null,
    grants: data.teams.nodes.map(team => ({ id: team.id, name: `${team.key} · ${team.name}` })), grantsTruncated: data.teams.pageInfo.hasNextPage,
  };
}

export function installListeners(context: FeatureContext, deps: ListenerDeps = {}): FeatureService & { pollNow(connectionId?: string): Promise<void> } {
  const { db } = context.store;
  const vault = deps.vault ?? platformSecrets(context.store.root);
  const fetcher = deps.fetch ?? fetch;
  const pollMs = deps.pollMs ?? 60000;
  db.exec(`CREATE TABLE IF NOT EXISTS listener_connections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS listener_cursors (key TEXT PRIMARY KEY, connection_id TEXT NOT NULL, cursor TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);`);
  const tokens = new Map<string, string>();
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
    const { authFailed, ...rest } = connection;
    return { ...rest, subscriptions, state: authFailed ? 'disconnected' : connection.error ? 'error' : subscriptions ? 'listening' : 'idle' };
  };
  const credential = async (id: string): Promise<string> => {
    const cached = tokens.get(id);
    if (cached) return cached;
    const stored = await vault.get<{ token?: unknown }>(`listener-${id}`);
    if (typeof stored?.token !== 'string') throw new ProviderError('Stored credential is missing. Reconnect the account.', true);
    tokens.set(id, stored.token);
    return stored.token;
  };
  const readToken = async (body: Record<string, unknown>, provider: PolledProvider): Promise<{ token: string; source: StoredConnection['credentialSource'] }> => {
    if (body.importGhToken === true) {
      if (provider !== 'github') throw new FeatureError(400, 'GitHub CLI import is only available for GitHub.');
      if (body.confirmed !== true) throw new FeatureError(400, 'Explicit consent is required to import the GitHub CLI token.');
      return { token: await (deps.ghToken ?? ghCliToken)(), source: 'gh-cli' };
    }
    const token = body.token;
    if (typeof token !== 'string' || token.trim().length < 8 || token.length > 4096 || /\s/.test(token.trim())) throw new FeatureError(400, provider === 'github' ? 'Paste a GitHub personal access token.' : 'Paste a Linear personal API key.');
    return { token: token.trim(), source: 'token' };
  };
  const inspect = async (provider: PolledProvider, token: string) => {
    try { return await inspectAccount(fetcher, provider, token); }
    catch (error) { throw new FeatureError(error instanceof ProviderError && error.auth ? 401 : 502, error instanceof Error ? error.message : 'Account check failed.'); }
  };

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
          const events = await fetchEvents(fetcher, connection, token, group.event, group.source, row.cursor);
          let cursor = row.cursor;
          const automation = automationApi(context);
          deliver: for (const event of events) {
            for (const routine of group.routines) {
              const outcome = automation.deliverEvent(routine, event, 'defer');
              // Keep the cursor on this event so it is re-offered (dedupe protects routines that already received it).
              if (outcome === 'busy' || outcome === 'retry') break deliver;
              if (outcome === 'delivered') lastEventAt = now();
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
      save({ ...current, authFailed: auth || current.authFailed, error: error instanceof Error ? error.message : String(error), lastPolledAt: now() });
      throw error;
    }
    const current = find(connection.id); if (!current) return;
    save({ ...current, error: errors.length ? errors.join(' · ').slice(0, 1000) : null, lastPolledAt: now(), lastEventAt });
    if (errors.length) throw new ProviderError(errors[0]!);
  };
  const markInactiveCursors = () => {
    const active = new Set(automationApi(context).eventRoutines().flatMap(routine => routine.schedule.kind === 'provider' && routine.schedule.provider !== 'slack' ? [`${routine.schedule.connectionId}|${routine.schedule.event}|${routine.schedule.source}`] : []));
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
      markInactiveCursors();
      for (const connection of list()) {
        const wait = backoff.get(connection.id);
        if (wait && wait.until > Date.now()) continue;
        void pollNow(connection.id);
      }
    }, 5000);
    timer.unref();
  }

  const unregister = (['github', 'linear'] as const).map(provider => automationApi(context).registerEventSource({
    provider,
    validate(connectionId, _event, source) {
      const connection = find(connectionId);
      if (!connection || connection.provider !== provider) return `No connected ${provider === 'github' ? 'GitHub' : 'Linear'} account with this ID. Connect one under event sources.`;
      if (provider === 'github' && source && !repoPattern.test(source)) return 'GitHub source must be owner/repository.';
      if (source && !connection.grantsTruncated && !connection.grants.some(grant => grant.id === source)) return `${source} is not among the ${provider === 'github' ? 'repositories' : 'teams'} this account can access. Refresh the connection.`;
      return null;
    },
    describe: () => list().filter(connection => connection.provider === provider).map(connection => { const item = view(connection); return { connectionId: item.id, label: item.label, account: item.account, workspace: item.workspace, state: item.state, error: item.error, grants: item.grants.slice(0, 100) }; }),
  }));

  const { app } = context;
  app.get('/api/listeners', route((_req, res) => { res.json({ connections: list().map(view), events: providerEvents }); }));
  app.post('/api/listeners', route(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = body.provider;
    if (provider !== 'github' && provider !== 'linear') throw new FeatureError(400, 'Provider must be github or linear.');
    const { token, source } = await readToken(body, provider);
    const account = await inspect(provider, token);
    const id = randomUUID();
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : `${provider === 'github' ? 'GitHub' : 'Linear'} · ${account.account ?? account.workspace ?? 'account'}`;
    await vault.set(`listener-${id}`, { token });
    tokens.set(id, token);
    const connection: StoredConnection = { id, provider, label, ...account, credentialSource: source, error: null, authFailed: false, lastCheckedAt: now(), lastPolledAt: null, lastEventAt: null, createdAt: now(), updatedAt: now() };
    save(connection);
    res.status(201).json({ connection: view(connection) });
  }));
  app.patch('/api/listeners/:id', route(async (req, res) => {
    const connection = get(String(req.params.id));
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.label === 'string' && body.label.trim()) connection.label = body.label.trim().slice(0, 80);
    if (body.token !== undefined || body.importGhToken === true) {
      const { token, source } = await readToken(body, connection.provider);
      const account = await inspect(connection.provider, token);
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
    try { token = await credential(connection.id); } catch (error) { save({ ...connection, authFailed: true, error: error instanceof Error ? error.message : String(error) }); throw new FeatureError(401, 'Stored credential is missing. Reconnect the account.'); }
    try {
      Object.assign(connection, await inspectAccount(fetcher, connection.provider, token), { authFailed: false, error: null, lastCheckedAt: now() });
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
    close() { closed = true; clearInterval(timer); for (const remove of unregister) remove(); tokens.clear(); },
  };
}
