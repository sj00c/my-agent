/** Tool risk tiers used by permission presets. `write` covers low-risk writes (comments, issues); `full` covers everything else. */
export type ToolAccess = 'read' | 'write' | 'full';
export type ToolPreset = ToolAccess;
export const toolPresets: ToolPreset[] = ['read', 'write', 'full'];
export const toolPresetLabels: Record<ToolPreset, string> = { read: '읽기만', write: '읽기 + 작성(댓글·이슈)', full: '전체' };
export const toolPresetDescriptions: Record<ToolPreset, string> = {
  read: '조회·검색·미리보기만 합니다. 기존 파일은 바꾸지 않고 새 결과 파일(미리보기 등)만 만들 수 있습니다.',
  write: '조회에 더해 댓글·이슈처럼 되돌리기 쉬운 작성만 합니다. 병합·삭제·푸시·저장소 생성·포크는 꺼집니다.',
  full: '서비스가 제공하는 모든 도구를 켭니다. 병합·삭제 같은 위험한 작업도 포함됩니다.',
};
/** Shown once on connectors already set to `read` when the meaning of `read` changed. */
export const readPresetNotice = '읽기 권한 설명이 바뀌었습니다: 작업 폴더 연결의 읽기 도구는 기존 파일을 바꾸지 않고 새 결과 파일(미리보기 등)만 만들 수 있습니다.';
/**
 * Korean word-processor documents (HWP 5 binary and HWPX/OWPML) that only Hancom Office may write as deliverables.
 * Recognized by extension or by content (a renamed file is still reserved).
 */
export const reservedDocuments = {
  extensions: ['hwp', 'hwpx', 'hwt', 'hwtx'],
  /** HWP 5: an OLE compound file whose FileHeader stream starts with this signature. */
  hwpSignature: 'HWP Document File',
  /** HWPX: a zip whose first stored entry is `mimetype` with this content. */
  hwpxMimetype: 'application/hwp+zip',
  label: '한글 문서(HWP·HWPX)',
} as const;
export const toolAccessLabels: Record<ToolAccess, string> = { read: '읽기', write: '작성', full: '위험' };
const toolRank: Record<ToolAccess, number> = { read: 0, write: 1, full: 2 };
export const presetAllows = (preset: ToolPreset, access: ToolAccess): boolean => toolRank[access] <= toolRank[preset];

const wordTable = (words: string): Record<string, true> => Object.fromEntries(words.split(' ').map(word => [word, true]));
const readVerbs = wordTable('get list search read fetch find query describe view show lookup retrieve download whoami check count explain summarize summarise browse inspect preview render parse detect compare lint validate analyze analyse');
const mutatingWords = wordTable('create update delete remove merge push write add set edit post send close assign fork move archive run trigger execute cancel approve dispatch upload publish deploy rename transfer revoke star unstar dismiss mark submit reply save manage resolve reopen invite refund pay charge rerun enable disable patch put insert drop');
/** Words that put a write tool in the `full` tier even when it also touches issues or comments. */
const riskyWords = wordTable('delete remove merge push fork repo repository branch file content deploy deployment release secret admin transfer archive destroy drop revoke refund payment charge payout invoice subscription execute run workflow dispatch member permission webhook key token copilot gist tag collaborator team org organization project database dns zone worker bucket');
/** Low-risk, easily reverted writes. */
const writeWords = wordTable('comment issue review label discussion note reply reaction notification ticket task todo conversation');
/**
 * Classifies a tool by MCP annotations (readOnlyHint/destructiveHint) when present, otherwise by name. Unknown writes are `full`.
 * `files` is given for connectors confined to the calling bot's workspace. There a read-verb tool stays `read` even when it names
 * an output file or folder: it runs on per-call copies and existing workspace files are never replaced (results are copied back
 * under new names), so its only effect is new result files such as previews. Any other
 * tool that names an output is never `read`, and a write without risky words is `write` because its effects stay in that workspace.
 */
export function classifyConnectorTool(tool: { name: string; annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } | null }, files?: { writes: boolean }): ToolAccess {
  const hints = tool.annotations ?? {};
  if (hints.destructiveHint === true) return 'full';
  if (hints.readOnlyHint === true) return 'read';
  const words = tool.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    .map(word => word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  const has = (table: Record<string, true>) => words.some(word => Object.hasOwn(table, word));
  const readVerb = Object.hasOwn(readVerbs, words[0] ?? '');
  if (hints.readOnlyHint !== false && (readVerb || words.at(-1) === 'read' || words.at(-1) === 'info') && !has(mutatingWords) && (!files?.writes || readVerb)) return 'read';
  if (has(riskyWords)) return 'full';
  return has(writeWords) || files ? 'write' : 'full';
}

/** Why a connection attempt failed, mapped to plain-language Korean for people who are not developers. */
export type ConnectorErrorKind = 'auth' | 'cancelled' | 'network' | 'timeout' | 'not-found' | 'rate-limit' | 'server' | 'container' | 'host' | 'secret' | 'duplicate' | 'unknown';
export const connectorErrorMessages: Record<ConnectorErrorKind, string> = {
  auth: '토큰이 잘못되었거나 권한이 부족합니다. 토큰과 권한을 확인한 뒤 다시 시도하세요.',
  cancelled: '로그인 창에서 허용하지 않았거나 창을 닫았습니다. 다시 시도하면 로그인 창이 다시 열립니다.',
  network: '서비스에 연결할 수 없습니다. 인터넷 연결을 확인하고 다시 시도하세요.',
  timeout: '서비스 응답이 너무 늦습니다. 잠시 후 다시 시도하세요.',
  'not-found': '서비스 주소를 찾을 수 없습니다. 서비스가 이 연결 방식을 지원하는지 확인하세요.',
  'rate-limit': '요청이 너무 많습니다. 잠시 후 다시 시도하세요.',
  server: '서비스에 일시적인 문제가 있습니다. 잠시 후 다시 시도하세요.',
  container: '컨테이너를 시작하지 못했습니다. Docker가 실행 중인지, 이미지가 MCP stdio를 지원하는지 확인하세요.',
  host: '이 Mac에서 MCP 서버를 시작하지 못했습니다. 명령·인자·작업 폴더가 맞는지, 서버가 MCP stdio를 지원하는지 확인하세요.',
  secret: '연결에 필요한 비밀 값이 없습니다. 비밀 저장소에 다시 입력한 뒤 연결하세요.',
  duplicate: '이미 연결된 계정입니다.',
  unknown: '연결하지 못했습니다. 잠시 후 다시 시도하세요.',
};

export interface ConnectorTool {
  name: string;
  description: string;
  enabled: boolean;
  available: boolean;
  sessionEnabled?: boolean;
  access: ToolAccess;
}
export interface ConnectorAccount {
  id: string;
  /** User-chosen label shown to the model to pick this account explicitly. */
  label: string;
  /** Optional non-secret account identity (e.g. email or workspace), entered by the user or detected after connecting. */
  identity: string;
  status: 'disconnected' | 'connecting' | 'authorization-required' | 'connected' | 'error';
  message?: string;
  errorKind?: ConnectorErrorKind;
  authorizationUrl?: string;
  hasCredentials: boolean;
  enabled: boolean;
  sessionEnabled?: boolean;
  /** Tools discovered for this account and currently registered. */
  availableTools: string[];
}
/** Credential reference for a connector that runs on this Mac: the environment variable receives the saved secret only at launch. */
export interface ConnectorSecretRef {
  env: string;
  secretId: string;
  /** Secret name from the Secrets store; null when the secret no longer exists. */
  name: string | null;
}
export interface ConnectorInfo {
  id: string;
  name: string;
  /** `host` runs a command on this Mac (not sandboxed); `stdio` runs an isolated Docker container. */
  transport: 'http' | 'sse' | 'stdio' | 'host';
  url: string;
  image: string;
  /** Container arguments (`stdio`) or program arguments (`host`). */
  command: string[];
  /** `host`: the program, an absolute path or a name found on this Mac's login PATH. */
  executable: string;
  /** `host`: non-secret environment variables. */
  env: Record<string, string>;
  secretEnv: ConnectorSecretRef[];
  /** `host`: working directory; empty means a private folder under the My-bot data folder. */
  cwd: string;
  /** `host`: file and folder arguments refer to the calling bot's workspace; each call runs on copies in a private staging folder. */
  workspaceFiles: boolean;
  /** Runs on or talks to this Mac: a host command or a loopback (127.0.0.1/localhost) URL. */
  local: boolean;
  /** Off for bots unless enabled for each bot (connectors a bot added for itself). */
  botOnly: boolean;
  auth: 'none' | 'headers' | 'oauth';
  enabled: boolean;
  sessionEnabled?: boolean;
  /** Aggregate of accounts: connected if any account is connected. */
  status: 'disconnected' | 'connecting' | 'authorization-required' | 'connected' | 'error';
  message?: string;
  authorizationUrl?: string;
  callbackUrl?: string;
  hasCredentials: boolean;
  tools: ConnectorTool[];
  accounts: ConnectorAccount[];
  instructions: string;
  catalogId: string | null;
  recipeId: string | null;
  /** `plugin:<packageId>` when a plugin package owns this connector. */
  owner: string | null;
  /** Permission preset last applied to the tool switches; null when tools were set individually or never preset. */
  preset: ToolPreset | null;
  /** One-time notice to show until the user dismisses it (`readPresetNotice` when the meaning of `read` changed). */
  notice?: string;
}
export interface SecretInfo {
  id: string;
  name: string;
  sessionId: string | null;
  updatedAt: string;
}
export interface SecretRequest {
  id: string;
  name: string;
  reason: string;
  sessionId: string;
  status: 'pending' | 'fulfilled' | 'dismissed';
  createdAt: string;
}

export const connectorInstructionLimit = 4000;
export const connectorAccountLimit = 12;

export const connectorCategories = ['credentials', 'productivity', 'communication', 'design', 'code', 'data', 'sales', 'marketing', 'finance', 'research', 'support'] as const;
export type ConnectorCategory = typeof connectorCategories[number];
export const connectorCategoryLabels: Record<ConnectorCategory, string> = {
  credentials: '자격 증명', productivity: '생산성', communication: '커뮤니케이션', design: '디자인', code: '개발',
  data: '데이터', sales: '영업', marketing: '마케팅', finance: '재무', research: '리서치', support: '고객 지원',
};

/** Guided "paste a token" path: where to create it and what to tick, in plain words. */
export interface ConnectorTokenGuide {
  /** Provider page where the token is created. */
  url: string;
  steps: string[];
  /** Known prefixes, used only for a format hint. */
  prefixes?: string[];
}
/** Guided "register your own OAuth app" path for providers without dynamic registration. */
export interface ConnectorClientGuide {
  url: string;
  urlLabel: string;
  steps: string[];
}
export interface ConnectorRecipe {
  id: string;
  label: string;
  /** Plain-language qualifier shown next to the connection choice, e.g. data region or read-only. */
  variant?: string;
  transport: 'http' | 'sse';
  url: string;
  auth: 'oauth' | 'headers';
  /** oauth: `dynamic` = server supports dynamic client registration; `user-client` = you must register your own OAuth client with the provider. */
  registration?: 'dynamic' | 'user-client';
  /** Static-client issuer published by the provider's authorization-server metadata. */
  issuer?: string;
  /** headers: header name and value prefix, e.g. Authorization + `Bearer `. */
  headerName?: string;
  headerPrefix?: string;
  /** headers: this Mac's GitHub CLI login can supply the token, with explicit consent. */
  cliImport?: 'gh';
  token?: ConnectorTokenGuide;
  client?: ConnectorClientGuide;
  setup: string;
}
export interface ConnectorCatalogEntry {
  id: string;
  name: string;
  publisher: string;
  category: ConnectorCategory;
  description: string;
  keywords: string[];
  /** Official documentation that states the endpoint and authentication. */
  docsUrl: string;
  /** What was verified and where. */
  provenance: string;
  verifiedAt: string;
  /** `restricted`: provider documents an allow-list of clients that does not include My-bot. */
  support: 'supported' | 'restricted';
  supportNote?: string;
  /** Tool preset applied to new connections and recommended for existing ones. */
  recommendedPreset?: ToolPreset;
  recipes: ConnectorRecipe[];
}
/** Easiest first: browser login, this Mac's CLI login, pasted token, then your own OAuth app. */
export type ConnectMethod = 'login' | 'cli' | 'token' | 'advanced';
export function connectMethod(recipe: ConnectorRecipe): Exclude<ConnectMethod, 'cli'> {
  if (recipe.auth === 'headers') return 'token';
  return recipe.registration === 'user-client' ? 'advanced' : 'login';
}
/** GitHub CLI login on this Mac; the token itself is never reported. */
export interface GitHubCliStatus { available: boolean; account: string | null; scopes: string[] }
/** Result of the one-step connect action. */
export interface ConnectorConnectResult {
  connector: ConnectorInfo;
  accountId: string;
  status: 'connected' | 'authorization-required';
  authorizationUrl?: string;
}
/** A chat-added connector waiting for the user: browser login or a credential entered in the app, never in chat. */
export interface ConnectorChatCard {
  connectorId: string;
  accountId: string;
  name: string;
  needs: 'login' | 'credential';
  authorizationUrl?: string;
  /** Catalog recipe with a token guide, when the credential is a pasted token. */
  catalogId: string | null;
  recipeId: string | null;
  auth: ConnectorInfo['auth'];
  status: ConnectorInfo['status'];
  message?: string;
}

const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
/** HTTP(S) URL that points at this Mac. */
export function isLoopbackUrl(value: string): boolean {
  try { return loopbackHosts.includes(new URL(value).hostname); } catch { return false; }
}
/** Readable command line for review: arguments with spaces or quotes are single-quoted. Display only; nothing is run through a shell. */
export function formatCommandLine(executable: string, args: readonly string[]): string {
  return [executable, ...args].map(part => part && /^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`).join(' ');
}
export interface ConnectorCatalogStatus { catalogId: string; installed: number; connected: number }
/** Bytes of connector tool schemas one bot may be given up front (Codex gets every schema in its tool list). */
export const CONNECTOR_SCHEMA_BUDGET = 40_000;
export interface ConnectorBudget { id: 'bootSpawns' | 'livePerAccount' | 'exposedSchemaBytes'; limit: number; value: number; ok: boolean }
/** Connector weight on `GET /api/connectors?usage=1`; a budget that is not ok calls for a lazy, cached connector lifecycle. The schema budget is listed only when a Codex bot is in scope. */
export interface ConnectorUsage {
  /** Local server processes started while restoring connections at boot. */
  bootSpawns: number;
  /** Connector tools and their serialized bytes for the heaviest (or the given) Codex bot; 0 without one. */
  exposedTools: number;
  exposedSchemaBytes: number;
  accounts: { accountId: string; connectorId: string; name: string; label: string; transport: ConnectorInfo['transport']; liveProcesses: number; spawns: number }[];
  budgets: ConnectorBudget[];
}

const verifiedAt = '2026-10-26';
/** Only remote MCP servers whose official documentation states URL and authentication. Never add unverified endpoints. */
export const connectorCatalog: ConnectorCatalogEntry[] = [
  {
    id: 'github', name: 'GitHub', publisher: 'GitHub', category: 'code', keywords: ['git', 'repository', 'issues', 'pull request', '깃허브'],
    description: '저장소, 이슈, 풀 리퀘스트, Actions를 대화로 확인하고 처리합니다.',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server',
    provenance: 'GitHub Docs와 github/github-mcp-server docs/remote-server.md: URL https://api.githubcopilot.com/mcp/, PAT 헤더 또는 OAuth. host-integration.md: OAuth는 호스트 앱이 GitHub App/OAuth App을 등록해야 함.',
    verifiedAt, support: 'supported', recommendedPreset: 'write',
    recipes: [
      {
        id: 'pat', label: '개인 액세스 토큰(PAT)', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', cliImport: 'gh',
        setup: '저장소마다 권한을 고를 수 있는 fine-grained 토큰을 권장합니다.',
        token: {
          url: 'https://github.com/settings/personal-access-tokens/new', prefixes: ['github_pat_', 'ghp_', 'gho_'],
          steps: [
            'Token name에 "My-bot"을 입력하고, 만료 기간을 고릅니다.',
            'Repository access에서 봇이 다룰 저장소만 고릅니다(Only select repositories).',
            'Permissions에서 Issues와 Pull requests는 "Read and write", Contents는 "Read-only"로 설정합니다. Metadata는 자동으로 읽기 권한이 붙습니다.',
            'Generate token을 누르고 github_pat_로 시작하는 토큰을 복사합니다. 토큰은 한 번만 보입니다.',
          ],
        },
      },
      {
        id: 'oauth', label: '내 GitHub OAuth App', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: 'oauth', registration: 'user-client', issuer: 'https://github.com/login/oauth',
        setup: 'GitHub는 앱 자동 등록을 지원하지 않아, 직접 만든 OAuth App이 필요합니다.',
        client: {
          url: 'https://github.com/settings/applications/new', urlLabel: 'GitHub OAuth App 만들기',
          steps: [
            'Application name에 "My-bot", Homepage URL에 http://127.0.0.1 을 입력합니다.',
            'Authorization callback URL에 아래 콜백 주소를 그대로 붙여넣습니다.',
            'Register application을 누른 뒤 Client ID를 복사하고, "Generate a new client secret"으로 비밀 값을 만들어 복사합니다.',
            '아래 칸에 붙여넣고 연결을 누르면 GitHub 로그인 창이 열립니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'linear', name: 'Linear', publisher: 'Linear', category: 'productivity', keywords: ['issues', 'project', 'tracker', '이슈'],
    description: 'Linear 이슈, 프로젝트, 코멘트를 조회하고 관리합니다.',
    docsUrl: 'https://linear.app/docs/mcp',
    provenance: 'Linear Docs: Streamable HTTP https://mcp.linear.app/mcp, 읽기 전용 /mcp/readonly, OAuth 2.1 동적 클라이언트 등록 또는 Authorization: Bearer API 키.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.linear.app/mcp', auth: 'oauth', registration: 'dynamic', setup: 'Linear 로그인 창에서 워크스페이스를 고르고 허용하면 끝입니다. 워크스페이스마다 계정을 따로 추가하세요.' },
      { id: 'readonly', label: '읽기 전용 OAuth', variant: '읽기 전용', transport: 'http', url: 'https://mcp.linear.app/mcp/readonly', auth: 'oauth', registration: 'dynamic', setup: '조회 도구만 제공되어 봇이 아무것도 바꿀 수 없습니다.' },
      {
        id: 'api-key', label: 'API 키', transport: 'http', url: 'https://mcp.linear.app/mcp', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', setup: '키를 만들 때 권한과 팀을 제한할 수 있습니다.',
        token: {
          url: 'https://linear.app/settings/account/security', prefixes: ['lin_api_'],
          steps: [
            'Personal API keys에서 "New API key"를 누르고 이름을 "My-bot"으로 입력합니다.',
            '권한(Read, Write, Create issues, Create comments 등)과 접근할 팀을 필요한 만큼만 고릅니다.',
            'lin_api_로 시작하는 키를 복사합니다. 키는 한 번만 보입니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'notion', name: 'Notion', publisher: 'Notion', category: 'productivity', keywords: ['docs', 'wiki', 'database', '노션'],
    description: 'Notion 페이지와 데이터베이스를 검색하고 편집합니다.',
    docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
    provenance: 'Notion Docs: 호스팅 서버 https://mcp.notion.com/mcp(Streamable HTTP), OAuth. "Build an MCP client" 가이드: 동적 클라이언트 등록(RFC 7591) 지원. 연결 하나는 워크스페이스 하나에 로그인됩니다.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'oauth', registration: 'dynamic', setup: '연결하면 Notion 승인 페이지가 열리며 접근할 워크스페이스를 고릅니다.' },
    ],
  },
  {
    id: 'atlassian', name: 'Atlassian (Jira · Confluence)', publisher: 'Atlassian', category: 'productivity', keywords: ['jira', 'confluence', 'bitbucket', 'rovo', '지라'],
    description: 'Jira 이슈와 Confluence 문서를 찾아보고 정리합니다. Atlassian Rovo 크레딧이 쓰일 수 있습니다.',
    docsUrl: 'https://support.atlassian.com/atlassian-ai-gateway/docs/how-to-upgrade-from-atlassian-mcp-v1-to-atlassian-mcp-v2/',
    provenance: 'Atlassian Support: v2 엔드포인트 https://mcp.atlassian.com/v2/mcp, OAuth 재인증. 보호 리소스 메타데이터의 인증 서버가 동적 등록 엔드포인트를 공개함.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth (v2)', transport: 'http', url: 'https://mcp.atlassian.com/v2/mcp', auth: 'oauth', registration: 'dynamic', setup: '조직 관리자가 MCP 접근을 허용해야 할 수 있습니다.' },
    ],
  },
  {
    id: 'sentry', name: 'Sentry', publisher: 'Sentry', category: 'code', keywords: ['errors', 'monitoring', 'issues', '오류'],
    description: 'Sentry 이슈, 오류, 프로젝트 정보를 분석합니다.',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
    provenance: 'Sentry Docs: mcpServers 설정 URL https://mcp.sentry.dev/mcp, OAuth 로그인. 인증 서버가 동적 등록을 공개함.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth', registration: 'dynamic', setup: '연결 후 Sentry 조직과 권한을 승인하세요.' },
    ],
  },
  {
    id: 'stripe', name: 'Stripe', publisher: 'Stripe', category: 'finance', keywords: ['payments', 'billing', 'invoices', '결제'],
    description: 'Stripe 리소스를 조회·관리하고 Stripe 문서를 검색합니다.',
    docsUrl: 'https://docs.stripe.com/mcp',
    provenance: 'Stripe Docs: https://mcp.stripe.com, OAuth 권장, OAuth 불가 시 에이전트 API 키를 Authorization: Bearer로 전달. 2026-11-30 이후 에이전트 태그 없는 키는 거부.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.stripe.com', auth: 'oauth', registration: 'dynamic', setup: '동의 화면에서 라이브/샌드박스 계정과 권한을 고릅니다. Stripe 사용자 설정의 OAuth sessions에서 철회할 수 있습니다.' },
      {
        id: 'agent-key', label: '에이전트 API 키', transport: 'http', url: 'https://mcp.stripe.com', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', setup: '2026년 12월부터 Stripe는 Agent 태그가 있는 제한 키만 받습니다. 일반 비밀 키(sk_)는 쓰지 마세요.',
        token: {
          url: 'https://dashboard.stripe.com/apikeys', prefixes: ['rk_live_', 'rk_test_'],
          steps: [
            '"Create restricted key(제한된 키 만들기)"를 누릅니다.',
            '키 용도를 묻으면 "Authorizing agent access to your account"를 고릅니다.',
            '리소스마다 None / Read / Write 중 필요한 만큼만 고릅니다. 환불·송금은 None을 권장합니다.',
            'rk_로 시작하는 키를 복사합니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'cloudflare', name: 'Cloudflare', publisher: 'Cloudflare', category: 'code', keywords: ['dns', 'workers', 'r2', 'cdn'],
    description: 'Cloudflare 계정 설정(DNS, Workers 등)과 개발자 문서를 대화로 다룹니다.',
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/',
    provenance: 'Cloudflare Docs: https://mcp.cloudflare.com/mcp, OAuth로 권한 선택, 또는 API 토큰을 Authorization 헤더의 bearer로 전달.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.cloudflare.com/mcp', auth: 'oauth', registration: 'dynamic', setup: '승인 화면에서 에이전트에 부여할 권한을 고르세요.' },
      {
        id: 'api-token', label: 'API 토큰', transport: 'http', url: 'https://mcp.cloudflare.com/mcp', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', setup: '필요한 권한만 가진 토큰을 권장합니다.',
        token: {
          url: 'https://dash.cloudflare.com/profile/api-tokens',
          steps: [
            '"Create Token"을 누르고 템플릿을 고르거나 "Custom token"을 만듭니다.',
            '봇이 다룰 계정·도메인(Zone)과 필요한 권한만 추가합니다. 읽기만 필요하면 Read 권한만 고르세요.',
            '생성된 토큰을 복사합니다. 토큰은 한 번만 보입니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'hubspot', name: 'HubSpot', publisher: 'HubSpot', category: 'sales', keywords: ['crm', 'contacts', 'deals', '영업'],
    description: 'HubSpot CRM 레코드, 활동, 마케팅 콘텐츠를 조회·수정합니다.',
    docsUrl: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server',
    provenance: 'HubSpot Developer Docs: https://mcp.hubspot.com, PKCE 필수 OAuth, HubSpot 계정에서 MCP connector를 만들어 Client ID/Secret과 Redirect URL을 사용.',
    verifiedAt, support: 'supported',
    recipes: [
      {
        id: 'oauth', label: '내 HubSpot MCP connector', transport: 'http', url: 'https://mcp.hubspot.com', auth: 'oauth', registration: 'user-client', issuer: 'https://mcp.hubspot.com',
        setup: 'HubSpot은 앱 자동 등록을 지원하지 않아, HubSpot 계정에서 MCP connector를 직접 만들어야 합니다.',
        client: {
          url: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server', urlLabel: 'HubSpot 안내 문서 열기',
          steps: [
            'HubSpot 계정에서 Development → MCP Connectors로 이동해 새 connector를 만듭니다.',
            'Redirect URL에 아래 콜백 주소를 그대로 붙여넣습니다.',
            '만들어진 Client ID와 Client secret을 복사합니다.',
            '아래 칸에 붙여넣고 연결을 누르면 HubSpot 로그인 창이 열립니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'asana', name: 'Asana', publisher: 'Asana', category: 'productivity', keywords: ['tasks', 'projects', '업무'],
    description: 'Asana 작업과 프로젝트를 조회·관리합니다.',
    docsUrl: 'https://developers.asana.com/docs/integrating-with-asanas-mcp-server',
    provenance: 'Asana Developer Docs: V2 https://mcp.asana.com/v2/mcp, OAuth, 동적 등록 미지원 — 개발자 콘솔에서 MCP app을 미리 등록해야 함.',
    verifiedAt, support: 'supported',
    recipes: [
      {
        id: 'oauth', label: '내 Asana MCP app', transport: 'http', url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth', registration: 'user-client', issuer: 'https://app.asana.com',
        setup: 'Asana는 앱 자동 등록을 지원하지 않아, Asana 개발자 콘솔에서 앱을 직접 만들어야 합니다.',
        client: {
          url: 'https://app.asana.com/0/my-apps', urlLabel: 'Asana 개발자 콘솔 열기',
          steps: [
            '"Create new app"을 누르고 앱 유형으로 "MCP app"을 고릅니다.',
            'OAuth 탭의 Redirect URLs에 아래 콜백 주소를 추가합니다.',
            'Manage distribution에서 사용할 워크스페이스를 허용합니다.',
            'Client ID와 Client secret을 복사해 아래 칸에 붙여넣고 연결을 누르면 Asana 로그인 창이 열립니다.',
          ],
        },
      },
    ],
  },
  {
    id: 'intercom', name: 'Intercom', publisher: 'Intercom', category: 'support', keywords: ['support', 'conversations', 'tickets', '고객'],
    description: 'Intercom 고객 대화, 연락처, 티켓을 확인하고 정리합니다.',
    docsUrl: 'https://developers.intercom.com/docs/guides/mcp',
    provenance: 'Intercom Developer Docs: US https://mcp.intercom.com/mcp, EU https://mcp.eu.intercom.com/mcp (AU 미지원), OAuth 권장 또는 Bearer API 토큰.',
    verifiedAt, support: 'supported',
    recipes: [
      { id: 'us-oauth', label: 'US 호스팅 · OAuth', variant: '미국 데이터센터', transport: 'http', url: 'https://mcp.intercom.com/mcp', auth: 'oauth', registration: 'dynamic', setup: 'app.intercom.com 주소로 접속하는 워크스페이스입니다.' },
      { id: 'eu-oauth', label: 'EU 호스팅 · OAuth', variant: '유럽 데이터센터', transport: 'http', url: 'https://mcp.eu.intercom.com/mcp', auth: 'oauth', registration: 'dynamic', setup: 'app.eu.intercom.com 주소로 접속하는 워크스페이스입니다.' },
      {
        id: 'us-token', label: 'US 호스팅 · API 토큰', variant: '미국 데이터센터', transport: 'http', url: 'https://mcp.intercom.com/mcp', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', setup: '토큰으로 연결하면 Fin Operator 도구는 제공되지 않습니다.',
        token: { url: 'https://app.intercom.com/a/apps/_/developer-hub', steps: ['Developer Hub에서 "New app"을 눌러 내부용 앱을 만듭니다.', 'Authentication에서 사용자·회사 읽기, 대화 읽기·쓰기 권한이 있는지 확인합니다.', 'Access token을 복사합니다.'] },
      },
      {
        id: 'eu-token', label: 'EU 호스팅 · API 토큰', variant: '유럽 데이터센터', transport: 'http', url: 'https://mcp.eu.intercom.com/mcp', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', setup: '토큰으로 연결하면 Fin Operator 도구는 제공되지 않습니다.',
        token: { url: 'https://app.eu.intercom.com/a/apps/_/developer-hub', steps: ['Developer Hub에서 "New app"을 눌러 내부용 앱을 만듭니다.', 'Authentication에서 사용자·회사 읽기, 대화 읽기·쓰기 권한이 있는지 확인합니다.', 'Access token을 복사합니다.'] },
      },
    ],
  },
  {
    id: 'vercel', name: 'Vercel', publisher: 'Vercel', category: 'code', keywords: ['deployments', 'hosting', 'nextjs', '배포'],
    description: 'Vercel 프로젝트, 배포, 로그, 문서를 다룹니다.',
    docsUrl: 'https://vercel.com/docs/agent-resources/vercel-mcp',
    provenance: 'Vercel Docs: https://mcp.vercel.com, OAuth, Streamable HTTP. Vercel이 검토·승인한 클라이언트만 연결 가능.',
    verifiedAt, support: 'restricted',
    supportNote: 'Vercel은 승인된 AI 클라이언트만 허용하며 My-bot은 공개 목록에 없습니다. 인증이 거부될 수 있습니다.',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.vercel.com', auth: 'oauth', registration: 'dynamic', setup: '승인되지 않은 클라이언트는 Vercel이 인증을 거부할 수 있습니다.' },
    ],
  },
  {
    id: 'figma', name: 'Figma', publisher: 'Figma', category: 'design', keywords: ['design', 'canvas', 'ui', '디자인'],
    description: 'Figma 디자인 컨텍스트를 가져오고 캔버스에 씁니다.',
    docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/',
    provenance: 'Figma Developer Docs: 원격 서버 https://mcp.figma.com/mcp, 처음 연결 시 Figma 계정 로그인. Figma Help Center FAQ: Figma MCP catalog에 등재된 클라이언트만 연결 가능.',
    verifiedAt, support: 'restricted',
    supportNote: 'Figma는 MCP catalog에 등재된 클라이언트만 허용하며 My-bot은 등재되어 있지 않습니다.',
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.figma.com/mcp', auth: 'oauth', setup: '등재되지 않은 클라이언트는 Figma가 거부합니다. 클라이언트 등록 방식은 공개 문서에 명시되어 있지 않습니다.' },
    ],
  },
];
export function catalogRecipe(catalogId: string, recipeId: string): { entry: ConnectorCatalogEntry; recipe: ConnectorRecipe } | undefined {
  const entry = connectorCatalog.find(item => item.id === catalogId);
  const recipe = entry?.recipes.find(item => item.id === recipeId);
  return entry && recipe ? { entry, recipe } : undefined;
}

/** Ready-made MCP server that runs on this Mac, pinned to a checked version. Adding one still needs the user's consent. */
export interface HostConnectorTemplate {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  command: string;
  args: string[];
  workspaceFiles: boolean;
  preset: ToolPreset;
  instructions: string;
}
export const hostConnectorTemplates: HostConnectorTemplate[] = [{
  id: 'kordoc', name: 'kordoc', docsUrl: 'https://github.com/chrisryugj/kordoc',
  description: 'HWP·HWPX·PDF·Office 문서를 Markdown으로 읽고, 양식을 채우고(patch_document), 새 HWPX를 쓰고, 비교·검수·미리보기 렌더링을 합니다(MIT, npm kordoc 4.24.56). 봇 작업 폴더의 파일만 다룹니다.',
  command: 'npx', args: ['-y', 'kordoc@4.24.56', 'mcp'], workspaceFiles: true, preset: 'write',
  instructions: '한글(HWP·HWPX)·PDF·Office 문서 읽기·양식 채우기·작성·렌더·검수·비교에 씁니다. 파일 경로는 /workspace/... 로 주세요. 양식 채우기: parse_document(keep_layout_tables: true)로 읽고, 맨 위 "[포맷: …]" 줄을 뺀 뒤 표 칸·문구를 고쳐 patch_document로 저장합니다(끝 빈 칸은 keep_trailing_empty_cols: true). 결과는 out/ 같은 폴더에 저장하세요: 받은 원본이나 서류함 결과물(deliverable:<id>)에서 patch_document로 만든 .hwp/.hwpx는 자동으로 서류함 결과물이 되고 돌려주는 deliverable:<id> 참조로 보냅니다. HWP에 문단을 더하거나 지우면 kordoc은 .rewrite.hwpx 대체본을 내는데, 한글에서 표가 늘어나 쪽 수가 몇 배가 되므로 결과물로 쓰지 마세요: .hwp에 문단을 더할 때는 office_fill을 쓰세요. 채운 뒤에는 render_document로 쪽 수가 원본과 같은지 확인하세요(좁은 칸에 긴 값을 넣으면 줄이 늘어 쪽이 넘어갈 수 있습니다).',
}];

/** Documented `mcpServers` interchange format (Claude Code `.mcp.json` / Claude Desktop style). Never contains credentials. */
export interface McpServerConfig {
  type?: 'http' | 'streamable-http' | 'sse' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** My-bot extension; ignored by other clients. `secretEnv` maps environment variables to secret names (never values). */
  'x-my-bot'?: { auth?: ConnectorInfo['auth']; catalogId?: string; recipeId?: string; instructions?: string; secretEnv?: Record<string, string>; cwd?: string; workspaceFiles?: boolean };
}
export interface McpConfigFile { mcpServers: Record<string, McpServerConfig> }
export interface ConnectorImportItem {
  name: string;
  transport?: ConnectorInfo['transport'];
  address?: string;
  auth?: ConnectorInfo['auth'];
  action: 'create' | 'duplicate' | 'rejected';
  reason?: string;
  needsCredentials: boolean;
  createdId?: string;
}
