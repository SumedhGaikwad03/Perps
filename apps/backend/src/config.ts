const parsedPort = Number(process.env.PORT);
export const PORT =
  Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

export const LOOPBACK_TIMEOUT_MS = 10_000;
export const SHUTDOWN_DRAIN_TIMEOUT_MS = LOOPBACK_TIMEOUT_MS + 1_000;
export const ENGINE_STREAM_KEY = "engine";
export const TRADE_HISTORY_LIMIT = 50;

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

export function getRedisUrl(): string | undefined {
  return process.env.REDIS_URL || undefined;
}
