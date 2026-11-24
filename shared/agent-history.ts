/** Local agent harnesses whose past sessions the app can index (read-only) from this computer. */
export const historySources = ['claude', 'codex', 'gjc', 'omp'] as const;
export type HistorySource = typeof historySources[number];
export const historySourceLabels: Record<HistorySource, string> = { claude: 'Claude Code', codex: 'Codex', gjc: 'GJC', omp: 'OMP' };
export const isHistorySource = (value: unknown): value is HistorySource => typeof value === 'string' && (historySources as readonly string[]).includes(value);

export interface HistorySourceStatus {
  id: HistorySource;
  label: string;
  /** Folder the session files are read from. */
  root: string;
  /** The harness home folder its settings, skills and memories are browsed in. */
  home: string;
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
