// Shared safe error formatter so services inspect unknown catches uniformly.
export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
