/**
 * Where past agent work the app can index (read-only) comes from. Folder sources are read from this computer:
 * Claude Code, Claude Desktop's Cowork (local agent mode) sessions, Codex, GJC and OMP. `claude-web` holds claude.ai chats,
 * which live only on Anthropic's servers: they come in through the account's data export (conversations.json or its zip).
 */
export const historySources = ['claude', 'claude-desktop', 'claude-web', 'codex', 'gjc', 'omp'] as const;
export type HistorySource = typeof historySources[number];
/** Sources indexed by importing a file instead of reading a folder. */
export const importedHistorySources = ['claude-web'] as const;
export type FolderHistorySource = Exclude<HistorySource, typeof importedHistorySources[number]>;
/** Harnesses whose home folder (instructions, skills, memories, settings) bots may also browse read-only. */
export const harnessHomeSources = ['claude', 'codex', 'gjc', 'omp'] as const;
export type HarnessHomeSource = typeof harnessHomeSources[number];
export const historySourceLabels: Record<HistorySource, string> = {
  claude: 'Claude Code', 'claude-desktop': 'Claude 데스크톱 (Cowork)', 'claude-web': 'Claude 채팅 (claude.ai)', codex: 'Codex', gjc: 'GJC', omp: 'OMP',
};
export const isImportedHistorySource = (value: HistorySource): value is typeof importedHistorySources[number] => (importedHistorySources as readonly string[]).includes(value);
export const isHarnessHomeSource = (value: unknown): value is HarnessHomeSource => typeof value === 'string' && (harnessHomeSources as readonly string[]).includes(value);
export const isHistorySource = (value: unknown): value is HistorySource => typeof value === 'string' && (historySources as readonly string[]).includes(value);

export interface HistorySourceStatus {
  id: HistorySource;
  label: string;
  /** Folder the session files are read from; empty for an imported source. */
  root: string;
  /** The harness home folder its settings, skills and memories are browsed in; empty when the source has none. */
  home: string;
  /** Indexed from an uploaded export file instead of a folder. */
  imported: boolean;
  exists: boolean;
  enabled: boolean;
  sessions: number;
  syncedAt?: string;
  error?: string;
}
export interface HistorySessionSummary {
  id: string;
  source: HistorySource;
  title: string;
  cwd: string;
  branch: string;
  startedAt: string;
  updatedAt: string;
  messageCount: number;
  /** The original file was deleted (e.g. by the harness's own cleanup); the indexed copy remains. */
  missing: boolean;
  /** Text around the first search hit. */
  snippet?: string;
}
/**
 * `tool`: one line per tool call the agent made (tool name, its main argument, and the stated intent), so a reader sees how
 * the work was done. `summary`: the harness's own compaction summary (goal, constraints, progress) at that point.
 */
export type HistoryRole = 'user' | 'assistant' | 'tool' | 'summary';
export const historyRoles: readonly HistoryRole[] = ['user', 'assistant', 'tool', 'summary'];
export interface HistoryMessage { role: HistoryRole; text: string; at: string }
export interface HistorySessionDetail { session: HistorySessionSummary; messages: HistoryMessage[]; offset: number; total: number }
