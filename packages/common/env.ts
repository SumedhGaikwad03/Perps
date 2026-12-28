// Shared server-side environment helpers. Import via "common/env" (never into browser bundles).

export const DEFAULT_REDIS_URL = "redis://localhost:6379";

export function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} environment variable is required`);
  }
  return value;
}

// Checked lazily so unit tests can import services before setting JWT_SECRET.
export function getJwtSecret(): string {
  return getRequiredEnv("JWT_SECRET");
}

export function getRedisUrl(): string {
  return process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;
}
