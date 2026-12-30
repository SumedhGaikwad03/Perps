
// ENV getter and the timeout and limits and timeouts 
import {
  DEFAULT_REDIS_URL,
  getJwtSecret,
  getRedisUrl,
  getRequiredEnv,
} from "common/env";
import { redisStreams } from "common/redis";

export { DEFAULT_REDIS_URL, getJwtSecret, getRedisUrl };

export const DEFAULT_PORT = 3000;
export const LOOPBACK_TIMEOUT_MS = 10_000;
export const SHUTDOWN_DRAIN_TIMEOUT_MS = LOOPBACK_TIMEOUT_MS + 1_000;
export const MAX_PENDING_LOOPBACK = 500;
export const JSON_BODY_LIMIT = "32kb";
export const TRUST_PROXY_MODE = "loopback";
export const ENGINE_STREAM_KEY = redisStreams.engine;
export const TRADE_HISTORY_LIMIT = 50;
export const CANDLE_CACHE_TTL_SEC = 15;
export const CANDLE_CACHE_MAX_LIMIT = 500;
export const MIN_CANDLE_LOOKBACK_SEC = 72 * 60 * 60;

const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export const CORS_ALLOWED_METHODS = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "OPTIONS",
];

export const CORS_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "token",
  "x-admin-token",
  "admin_secret",
];

export const CORS_EXPOSED_HEADERS = [
  "Retry-After",
  "RateLimit-Limit",
  "RateLimit-Remaining",
  "RateLimit-Reset",
];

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

export function isCorsOriginAllowed(
  origin: string | undefined,
  allowedOrigins: ReadonlyArray<string> = getCorsOrigins(),
  isProduction: boolean = process.env.NODE_ENV === "production",
): boolean {
  if (!origin) return true;
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(origin);
  }
  if (isProduction) {
    return false;
  }
  // Allow localhost dev clients in non-prod when CORS_ORIGIN is unset instead of reflecting any origin.
  return LOCAL_DEV_ORIGIN_RE.test(origin);
}

export function getCorsOptions() {
  const allowedOrigins = getCorsOrigins();
  const isProduction = process.env.NODE_ENV === "production";

  return {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      callback(null, isCorsOriginAllowed(origin, allowedOrigins, isProduction));
    },
    credentials: true,
    methods: CORS_ALLOWED_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
  };
}

export function getAdminSecret(): string {
  return getRequiredEnv("ADMIN_SECRET");
}
