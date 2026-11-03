// Model identifiers are SDK inputs, not an account-entitlement allowlist.
export function isModelInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 150 && !/[\x00-\x1f]/.test(value);
}
