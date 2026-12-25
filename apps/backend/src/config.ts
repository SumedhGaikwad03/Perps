export const DEFAULT_PORT = 3000;
export const DEFAULT_REDIS_URL = "redis://localhost:6379";

export const LOOPBACK_TIMEOUT_MS = 10_000;
export const SHUTDOWN_DRAIN_TIMEOUT_MS = LOOPBACK_TIMEOUT_MS + 1_000;
export const MAX_PENDING_LOOPBACK = 500;
export const JSON_BODY_LIMIT = "32kb";
export const ENGINE_STREAM_KEY = "engine";
export const TRADE_HISTORY_LIMIT = 50;

export function getPort(): number {
  const rawPort = process.env.PORT?.trim();
  if (!rawPort) return DEFAULT_PORT;

  const parsedPort = Number(rawPort);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(`Invalid PORT environment variable: ${rawPort}`);
  }
  return parsedPort;
}

export function getCorsOrigins(): string[] {
  return process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    : [];
}

// fail fast on startup if auth secrets are missing instead of breaking mid-request
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET environment variable is required");
  }
  return secret;
}

export function getAdminSecret(): string {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) {
    throw new Error("ADMIN_SECRET environment variable is required");
  }
  return secret;
}

export function getRedisUrl(): string {
  return process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;
}
