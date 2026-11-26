import type { DatabaseSync } from 'node:sqlite';
import { toolGroupIds, type ToolGroupId } from '../shared/product.js';

/**
 * The one map from built-in tool names to the feature groups a bot can switch off ("이 봇이 쓰는 기능").
 * Every disabled group's tools are hidden from the bot's tool list and refused on call. MCP connector tools are not
 * grouped here: they keep the per-bot connector switches in connectors.ts.
 */
export const toolGroupDefinitions: Record<ToolGroupId, { label: string; description: string }> = {
  core: { label: '기본 기능', description: '작업 파일, 웹 검색, 요청 목표 점검, 메모리, 루틴, 스킬, 참고 자료, 연결 관리, 다른 봇과 협업 — 항상 켜져 있습니다.' },
  documents: { label: '한글·오피스 문서', description: '한글(HWP·HWPX) 보고서를 만들고, 받은 한글·PowerPoint·Excel 양식을 확인하고 채웁니다.' },
  browser: { label: '봇 전용 브라우저', description: '이 봇의 브라우저로 웹페이지를 열고 클릭·입력합니다.' },
  mac_apps: { label: 'Mac 앱 조작', description: '이 Mac의 앱 화면을 보고 클릭·입력합니다.' },
  host: { label: 'Mac 명령·파일 전달', description: '이 Mac에서 명령을 실행하거나 파일을 작업 폴더와 주고받습니다.' },
  google: { label: 'Google', description: 'Gmail, Google 캘린더, Google 드라이브를 읽고 씁니다.' },
  dooray: { label: 'Dooray', description: 'Dooray 업무, 캘린더, 메신저, 위키를 씁니다.' },
  mail: { label: '메일함', description: '연결한 메일함의 메일을 읽고 보냅니다.' },
  naver_booking: { label: '네이버 예약', description: '네이버 예약을 찾고 예약·취소하며 빈자리를 지켜봅니다.' },
  daangn: { label: '당근', description: '당근 매물을 찾고 채팅을 읽고 보냅니다.' },
  payments: { label: '결제 카드', description: '저장한 결제 카드 목록을 보고 결제 화면에 카드 정보를 채웁니다.' },
  logins: { label: '저장된 웹 로그인', description: '비밀 저장소에 저장한 사이트 아이디·비밀번호를 봇 브라우저의 로그인 화면에 직접 입력합니다. 봇은 값을 보지 못합니다.' },
  onepassword: { label: '1Password', description: '허락한 1Password 보관함의 로그인 정보를 씁니다.' },
  agent_history: { label: '지난 에이전트 대화', description: '이 컴퓨터의 Claude Code·Claude 데스크톱(Cowork)·Codex·GJC·OMP 지난 세션(작업 단계·진행 요약 포함), 가져온 claude.ai 대화·프로젝트와 홈 폴더의 지침·규칙·스킬·메모리·설정을 읽기 전용으로 봅니다. 설정 > 지난 대화 기록에서 켠 출처만 씁니다.' },
};

const exact: Record<string, ToolGroupId> = {
  workspace_read: 'core', workspace_write: 'core', deliver: 'core', workspace_shell: 'core', web_search: 'core', deep_search: 'core', web_fetch: 'core', verify_sources: 'core',
  remember: 'core', forget_memory: 'core', list_memories: 'core', list_bots: 'core', send_to_bot: 'core',
  request_secret: 'core', list_secret_references: 'core', event_sources_list: 'core', requests_search: 'core',
  host_command: 'host', host_transfer: 'host',
  calendar_free_time: 'naver_booking',
  list_payment_cards: 'payments', fill_payment_card: 'payments',
  list_saved_logins: 'logins', login_fill: 'logins',
};
const prefixes: [string, ToolGroupId][] = [
  ['routines_', 'core'], ['skills_', 'core'], ['reference_', 'core'], ['connectors_', 'core'], ['hwp_', 'documents'], ['goal_', 'core'], ['office_', 'documents'],
  ['browser_', 'browser'], ['computer_', 'mac_apps'],
  ['gmail_', 'google'], ['gcal_', 'google'], ['gdrive_', 'google'],
  ['dooray_', 'dooray'], ['mail_', 'mail'], ['naver_booking_', 'naver_booking'], ['daangn_', 'daangn'], ['onepassword_', 'onepassword'], ['agent_history_', 'agent_history'],
];
/** Names connectors.ts registers for MCP connector tools: `mcp_<account>_<tool hash>`. */
export const isConnectorTool = (name: string): boolean => /^mcp_[A-Za-z0-9]+_[0-9a-f]{16}$/.test(name);

/** The group of a built-in tool; undefined for connector tools and for built-ins missing from the map (treated as core). */
export function classifyTool(name: string): ToolGroupId | undefined {
  if (isConnectorTool(name)) return undefined;
  return Object.hasOwn(exact, name) ? exact[name] : prefixes.find(([prefix]) => name.startsWith(prefix))?.[1];
}
export const isToolGroupId = (value: unknown): value is ToolGroupId => typeof value === 'string' && (toolGroupIds as readonly string[]).includes(value);

/** Per-bot disabled groups. No row means on, so existing and new bots (and future groups) start with everything enabled. */
export function toolGroupSettings(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS product_disabled_tool_groups(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL, PRIMARY KEY(session_id, group_id))`);
  const select = db.prepare('SELECT group_id FROM product_disabled_tool_groups WHERE session_id=?');
  const one = db.prepare('SELECT 1 AS found FROM product_disabled_tool_groups WHERE session_id=? AND group_id=?');
  const disabled = (sessionId: string): Set<ToolGroupId> => new Set(select.all(sessionId).map(row => String(row.group_id)).filter(isToolGroupId));
  return {
    disabled,
    /** Connector tools (and unmapped built-ins) count as core here; connector tools keep their own per-bot switches. */
    allows(sessionId: string, name: string, off?: Set<ToolGroupId>): boolean {
      const group = classifyTool(name) ?? 'core';
      if (group === 'core') return true;
      return off ? !off.has(group) : !one.get(sessionId, group);
    },
    /** Replaces the enabled set; `core` is always on and never stored. */
    setEnabled(sessionId: string, enabled: readonly ToolGroupId[]): void {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM product_disabled_tool_groups WHERE session_id=?').run(sessionId);
        const insert = db.prepare('INSERT INTO product_disabled_tool_groups(session_id, group_id) VALUES (?, ?)');
        for (const id of toolGroupIds) if (id !== 'core' && !enabled.includes(id)) insert.run(sessionId, id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
