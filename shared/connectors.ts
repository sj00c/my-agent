/** Tool risk tiers used by permission presets. `write` covers low-risk writes (comments, issues); `full` covers everything else. */
export type ToolAccess = 'read' | 'write' | 'full';
export type ToolPreset = ToolAccess;
export const toolPresets: ToolPreset[] = ['read', 'write', 'full'];
export const toolPresetLabels: Record<ToolPreset, string> = { read: '읽기만', write: '읽기 + 작성', full: '전체' };
export const toolPresetDescriptions: Record<ToolPreset, string> = {
  read: '조회·검색·미리보기만 합니다. 기존 파일은 바꾸지 않고 새 결과 파일(미리보기 등)만 만들 수 있습니다.',
  write: '조회에 더해 댓글·이슈·노트처럼 되돌리기 쉬운 작성만 합니다. 삭제·옮기기·병합·푸시·저장소 생성·포크는 꺼집니다.',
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
export type ConnectorErrorKind = 'auth' | 'login-unavailable' | 'cancelled' | 'network' | 'timeout' | 'not-found' | 'rate-limit' | 'server' | 'container' | 'host' | 'secret' | 'duplicate' | 'unknown';
export const connectorErrorMessages: Record<ConnectorErrorKind, string> = {
  'login-unavailable': '서비스에서 로그인 주소를 보내지 않았습니다. 서비스 주소와 인증 방식을 확인하세요.',
  auth: '토큰이 잘못되었거나 권한이 부족합니다. 토큰과 권한을 확인한 뒤 다시 시도하세요.',
  cancelled: '로그인 창에서 허용하지 않았거나 창을 닫았습니다. 다시 시도하면 로그인 창이 다시 열립니다.',
  network: '서비스에 연결할 수 없습니다. 인터넷 연결을 확인하고 다시 시도하세요.',
  timeout: '서비스 응답이 너무 늦습니다. 잠시 후 다시 시도하세요.',
  'not-found': '서비스 주소를 찾을 수 없습니다. 서비스가 이 연결 방식을 지원하는지 확인하세요.',
  'rate-limit': '요청이 너무 많습니다. 잠시 후 다시 시도하세요.',
  server: '서비스에 일시적인 문제가 있습니다. 잠시 후 다시 시도하세요.',
  container: '컨테이너를 시작하지 못했습니다. Docker가 실행 중인지, 이미지가 MCP stdio를 지원하는지 확인하세요.',
  host: '이 Mac에서 MCP 서버를 시작하지 못했습니다. 명령·인자·작업 폴더가 맞는지, 서버가 MCP stdio를 지원하는지 확인하세요.',
  secret: '연결에 필요한 비밀 값이 없습니다. 설정 › 계정에 다시 입력한 뒤 연결하세요.',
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
  /** Ready-made host connector it was added from, else null. */
  templateId: string | null;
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
  /** Storage name the bot refers to. */
  name: string;
  /** What to enter, e.g. "Gmail 앱 비밀번호". */
  title: string;
  /** What the value is used for. */
  purpose: string;
  /** How to get the value, one action per step. */
  steps: string[];
  /** https page where the first step starts. */
  link?: string;
  sessionId: string;
  status: 'pending' | 'fulfilled' | 'dismissed';
  createdAt: string;
}

export const connectorInstructionLimit = 4000;
export const connectorAccountLimit = 12;

export const connectorCategories = ['productivity', 'code'] as const;
export type ConnectorCategory = typeof connectorCategories[number];
export const connectorCategoryLabels: Record<ConnectorCategory, string> = {
  productivity: '생산성', code: '개발',
};

/** Guided "paste a token" path: where to create it and what to tick, in plain words. */
export interface ConnectorTokenGuide {
  /** Provider page where the token is created. */
  url: string;
  steps: string[];
  /** Known prefixes, used only for a format hint. */
  prefixes?: string[];
}
export interface ConnectorRecipe {
  id: string;
  label: string;
  transport: 'http' | 'sse';
  url: string;
  auth: 'oauth' | 'headers';
  /** oauth: the server supports dynamic client registration (nothing to register). */
  registration?: 'dynamic';
  /** headers: header name and value prefix, e.g. Authorization + `Bearer `. */
  headerName?: string;
  headerPrefix?: string;
  /** headers: this Mac's GitHub CLI login can supply the token, with explicit consent. */
  cliImport?: 'gh';
  /** headers: the token comes from a device-code login against My-bot's own public OAuth client (nothing to register). */
  device?: ConnectorDeviceClient;
  token?: ConnectorTokenGuide;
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
  /** Tool preset applied to new connections and recommended for existing ones. */
  recommendedPreset?: ToolPreset;
  recipes: ConnectorRecipe[];
}
/** Easiest first: browser login, this Mac's CLI login, then a pasted token. */
export type ConnectMethod = 'login' | 'cli' | 'token';
export function connectMethod(recipe: ConnectorRecipe): Exclude<ConnectMethod, 'cli'> {
  return recipe.auth === 'headers' && !recipe.device ? 'token' : 'login';
}
/** OAuth 2.0 device authorization grant (RFC 8628) with a public client: no secret and no callback. */
export interface ConnectorDeviceClient { clientId: string; scope: string; codeUrl: string; tokenUrl: string }
/** A started device login: the user enters `userCode` at `verificationUri`. */
export interface DeviceLoginStart { flowId: string; userCode: string; verificationUri: string; expiresAt: string }
export interface DeviceLoginStatus { status: 'pending' | 'authorized' | 'expired' | 'denied' | 'error'; message?: string }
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
    description: '저장소·이슈·풀 리퀘스트 확인·처리',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server',
    provenance: 'GitHub Docs와 github/github-mcp-server docs/remote-server.md: URL https://api.githubcopilot.com/mcp/, Authorization: Bearer 토큰(PAT 또는 OAuth 토큰). host-integration.md: OAuth는 호스트 앱이 OAuth App을 등록해야 함 → My-bot OAuth App(디바이스 플로)으로 등록. GitHub Docs "Authorizing OAuth apps" › Device flow.',
    verifiedAt, recommendedPreset: 'write',
    recipes: [
      {
        id: 'login', label: 'GitHub 로그인', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ',
        device: { clientId: 'Ov23li5mtjPzObxDB2vP', scope: 'repo read:org notifications', codeUrl: 'https://github.com/login/device/code', tokenUrl: 'https://github.com/login/oauth/access_token' },
        setup: 'GitHub 페이지에서 화면의 코드 8자리 입력 → 승인하면 연결됨',
      },
      {
        id: 'pat', label: '개인 액세스 토큰(PAT)', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: 'headers', headerName: 'Authorization', headerPrefix: 'Bearer ', cliImport: 'gh',
        setup: '저장소별 권한을 고르는 fine-grained 토큰 권장',
        token: {
          url: 'https://github.com/settings/personal-access-tokens/new', prefixes: ['github_pat_', 'ghp_', 'gho_'],
          steps: [
            'Token name: "My-bot" 입력 → 만료 기간 선택',
            'Repository access: 봇이 다룰 저장소만 선택 (Only select repositories)',
            'Permissions: Issues·Pull requests는 "Read and write", Contents는 "Read-only"',
            'Generate token → github_pat_로 시작하는 토큰 복사 (한 번만 표시됨)',
          ],
        },
      },
    ],
  },
  {
    id: 'notion', name: 'Notion', publisher: 'Notion', category: 'productivity', keywords: ['docs', 'wiki', 'database', '노션'],
    description: '페이지·데이터베이스 검색·편집',
    docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
    provenance: 'Notion Docs: 호스팅 서버 https://mcp.notion.com/mcp(Streamable HTTP), OAuth. "Build an MCP client" 가이드: 동적 클라이언트 등록(RFC 7591) 지원. 연결 하나는 워크스페이스 하나에 로그인됩니다.',
    verifiedAt,
    recipes: [
      { id: 'oauth', label: '브라우저 OAuth', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'oauth', registration: 'dynamic', setup: '연결하면 Notion 승인 페이지가 열림 → 접근할 워크스페이스 선택' },
    ],
  },

];
export function catalogEntryFor(item: Pick<ConnectorInfo, 'catalogId' | 'url'>): ConnectorCatalogEntry | undefined {
  return connectorCatalog.find(entry => entry.id === item.catalogId)
    ?? connectorCatalog.find(entry => entry.recipes.some(recipe => recipe.url === item.url));
}

export function connectorPage(item: Pick<ConnectorInfo, 'catalogId' | 'url'>) {
  const id = catalogEntryFor(item)?.id;
  return id === 'github' || id === 'notion' ? id : 'installed';
}

export function catalogRecipe(catalogId: string, recipeId: string): { entry: ConnectorCatalogEntry; recipe: ConnectorRecipe } | undefined {
  const entry = connectorCatalog.find(item => item.id === catalogId);
  const recipe = entry?.recipes.find(item => item.id === recipeId);
  return entry && recipe ? { entry, recipe } : undefined;
}

/** Ready-made host launch settings. Adding a connection still needs the user's consent. */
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
  /** The server takes one folder on this computer as its last argument (e.g. an Obsidian vault). */
  folderArg?: { label: string; hint: string };
  /** A project directory required as the process cwd, not a command argument. */
  cwdHint?: string;
  /** Tiers for tools the name rules misjudge (e.g. a read-only link lookup, or a rename that should stay off under `write`). */
  toolAccess?: Record<string, ToolAccess>;
}
export const hostConnectorTemplates: HostConnectorTemplate[] = [{
  id: 'kordoc', name: 'kordoc', docsUrl: 'https://github.com/chrisryugj/kordoc',
  description: 'HWP·HWPX·PDF·Office 문서 읽기·양식 채우기·새 HWPX 쓰기 (봇 작업 폴더의 파일만)',
  command: 'npx', args: ['-y', 'kordoc@4.24.56', 'mcp'], workspaceFiles: true, preset: 'write',
  instructions: '한글(HWP·HWPX)·PDF·Office 문서 읽기·양식 채우기·작성·렌더·검수·비교에 씁니다. 파일 경로는 /workspace/... 로 주세요. 양식 채우기: parse_document(keep_layout_tables: true)로 읽고, 맨 위 "[포맷: …]" 줄을 뺀 뒤 표 칸·문구를 고쳐 patch_document로 저장합니다(끝 빈 칸은 keep_trailing_empty_cols: true). 결과는 out/ 같은 폴더에 저장하세요: 받은 원본이나 서류함 결과물(deliverable:<id>)에서 patch_document로 만든 .hwp/.hwpx는 자동으로 서류함 결과물이 되고 돌려주는 deliverable:<id> 참조로 보냅니다. HWP에 문단을 더하거나 지우면 kordoc은 .rewrite.hwpx 대체본을 내는데, 한글에서 표가 늘어나 쪽 수가 몇 배가 되므로 결과물로 쓰지 마세요: .hwp에 문단을 더할 때는 office_fill을 쓰세요. 채운 뒤에는 render_document로 쪽 수가 원본과 같은지 확인하세요(좁은 칸에 긴 값을 넣으면 줄이 늘어 쪽이 넘어갈 수 있습니다).',
}, {
  id: 'horizon', name: 'Horizon', docsUrl: 'https://github.com/Thysrael/Horizon/blob/main/src/mcp/integration.md',
  description: '분야별 동향 조사 · 준비된 Horizon 프로젝트에서 MCP 서버 실행',
  command: 'uv', args: ['run', 'horizon-mcp'], workspaceFiles: false, preset: 'write',
  cwdHint: 'uv와 설정을 마친 Horizon 프로젝트가 필요합니다. pyproject.toml이 있는 신뢰하는 프로젝트 폴더를 선택하세요. 첫 실행 시 uv가 의존성을 내려받을 수 있습니다.',
  toolAccess: { hz_fetch_items: 'write', hz_get_run_stage: 'read' },
  instructions: 'Horizon은 hz_fetch_items로 설정된 출처를 수집하고 같은 run_id의 hz_get_run_stage(stage: raw)로 조회합니다. 수집 결과는 로컬에 저장됩니다. 웹 검색만 요청하면 사용하지 않습니다. 현재 모델이 질문에 맞게 평가하며 별도 채점이나 발송은 하지 않습니다.',
}, {
  id: 'obsidian', name: 'Obsidian', docsUrl: 'https://github.com/bitbonsai/mcpvault',
  description: '볼트의 노트 검색·읽기·쓰기',
  command: 'npx', args: ['-y', '@bitbonsai/mcpvault@0.18.4'], workspaceFiles: false, preset: 'write',
  toolAccess: { wiki_link: 'read', manage_tags: 'write', update_frontmatter: 'write', move_note: 'full', move_file: 'full', delete_note: 'full' },
  folderArg: { label: '볼트 폴더', hint: 'Obsidian > 볼트 관리에서 확인한 폴더 전체 경로' },
  instructions: '사용자의 Obsidian 볼트입니다. 노트를 찾을 때는 search_notes(본문·제목), 폴더는 list_directory, 읽기는 read_note·read_multiple_notes(긴 노트는 get_note_outline 뒤 read_note_lines)를 씁니다. 새 노트는 write_note, 부분 수정은 patch_note, 속성은 update_frontmatter·manage_tags로 합니다. 노트 사이 연결은 [[노트 이름]] 위키 링크로 씁니다. 지우기(delete_note)·옮기기·이름 바꾸기(move_note, move_file)는 기본으로 꺼져 있고, 켜져 있어도 사용자가 요청할 때만 합니다.',
}];
/** A template's own tier for a tool, when the name rules would misjudge it. */
export function templateToolAccess(templateId: string, toolName: string): ToolAccess | undefined {
  const overrides = hostConnectorTemplates.find(entry => entry.id === templateId)?.toolAccess;
  return overrides && Object.hasOwn(overrides, toolName) ? overrides[toolName] : undefined;
}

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
