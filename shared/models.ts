// Model identifiers are SDK inputs, not an account-entitlement allowlist.
export function isModelInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 150 && !/[\x00-\x1f]/.test(value);
}

/** Reasoning effort each SDK takes: Claude Agent SDK `effort`, Codex SDK `modelReasoningEffort`. */
export const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
} as const;
export type Effort = (typeof EFFORTS)[keyof typeof EFFORTS][number];
export function isEffort(provider: 'claude' | 'codex', value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORTS[provider] as readonly string[]).includes(value);
}
export const EFFORT_LABELS: Record<Effort, string> = { minimal: '최소', low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라' };
