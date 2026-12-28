import type { DatabaseSync } from 'node:sqlite';
import type { FeatureContext, LocalTool } from './feature-context.js';
import { isMailTurn, mailTurnBlocks } from './mail-turn.js';
import { toolGroupIds, type ToolGroupId } from '../shared/product.js';

/**
 * The one map from built-in tool names to the feature groups a bot can switch off ("이 봇이 쓰는 기능").
 * Every disabled group's tools are hidden from the bot's tool list and refused on call. MCP connector tools are not
 * grouped here: they keep the per-bot connector switches in connectors.ts.
 */
export const toolGroupDefinitions: Record<ToolGroupId, { label: string; description: string }> = {
  core: { label: '기본 기능', description: '작업 파일, 웹 검색, 요청 목표 점검, 기억, 자동화, 스킬, 참고 자료, 연결 관리, 다른 봇과 협업 — 항상 켜져 있습니다.' },
  documents: { label: '한글·오피스 문서', description: '한글(HWP·HWPX) 보고서를 만들고, 받은 한글·PowerPoint·Excel 양식을 확인하고 채웁니다.' },
  browser: { label: '봇 전용 브라우저', description: '이 봇의 브라우저로 웹페이지를 열고 클릭·입력합니다.' },
  host: { label: '이 컴퓨터 명령·파일 전달', description: '이 컴퓨터에서 명령 실행 · 연결된 폴더 목록·읽기·쓰기 · 이 컴퓨터와 파일 주고받기 / 봇의 명령 실행 설정을 따름 · 묻는 것: 지우는 명령, 기존 파일 덮어쓰기, 자격 증명·키 파일 가져오기, 매번 묻기 설정' },
  google: { label: 'Google', description: 'Gmail 검색·읽기 · 초안·보내기' },
  imap: { label: '기타 메일', description: 'IMAP 메일함 메일 읽기 · 임시보관함에 초안 저장 (보내지 않음)' },
  dooray: { label: 'Dooray', description: '두레이 메일·업무·캘린더·메신저·위키' },
  logins: { label: '저장된 웹 로그인', description: '저장한 웹 로그인을 봇 브라우저에 입력 · 봇은 값을 보지 못함 (항상 승인)' },
  agent_history: { label: '지난 에이전트 대화', description: '이 컴퓨터의 Claude Code·Codex 등 지난 대화 검색 (읽기 전용) · 설정 → 일반 → 지난 대화 기록에서 켠 출처만' },
};

const exact: Record<string, ToolGroupId> = {
  recommendation_links: 'core',
  workspace_read: 'core', workspace_write: 'core', deliver: 'core', workspace_shell: 'core', web_search: 'core', deep_search: 'core', web_fetch: 'core', verify_sources: 'core',
  remember: 'core', forget_memory: 'core', list_memories: 'core', list_bots: 'core', send_to_bot: 'core',
  request_secret: 'core', list_secret_references: 'core', event_sources_list: 'core', requests_search: 'core', page_save: 'core', pages_list: 'core',
  host_command: 'host', host_transfer: 'host', folder_list: 'host', folder_read: 'host', folder_write: 'host',
  list_saved_logins: 'logins', login_fill: 'logins',
};
const prefixes: [string, ToolGroupId][] = [
  ['contribution_', 'core'],
  ['routines_', 'core'], ['skills_', 'core'], ['reference_', 'core'], ['connectors_', 'core'], ['hwp_', 'documents'], ['goal_', 'core'], ['office_', 'documents'],
  ['browser_', 'browser'],
  ['gmail_', 'google'], ['imap_', 'imap'],
  ['dooray_', 'dooray'], ['agent_history_', 'agent_history'],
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
    visibility(context: FeatureContext, sessionId: string, turnId?: string) {
      const off = disabled(sessionId);
      const mail = turnId !== undefined && isMailTurn(context, turnId);
      return (tool: LocalTool) => this.allows(sessionId, tool.name, off)
        && !(mail && mailTurnBlocks(tool)) && tool.available?.(sessionId) !== false;
    },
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
